"""独立的 Chat Completions 流客户端；不共享语音、向量密钥，不做重试或改投。"""

import asyncio
import codecs
import json
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing
from dataclasses import dataclass

import httpx
from pydantic import Field

from shida_core.providers.secrets import ApiKey, mask_secret

from shida_core import models as m

NOT_CONFIGURED = "未配置回答生成服务（如 DeepSeek），请前往设置配置 API 密钥"
_PRESETS = {
    "deepseek": ("https://api.deepseek.com/v1", "deepseek-chat"),
    "qwen": ("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"),
    "custom": ("", ""),
}
Messages = list[dict[str, str]] | list[dict[str, object]]
# 固定合成像素，探测绝不读取桌面或历史截图。
PROBE_PNG = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk"
    "+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


class LlmConfig(m.WireModel):
    """只供受认证的管理请求使用。序列化时连脱敏前的密钥字段也排除。"""

    preset: m.LlmPreset = "deepseek"
    base_url: str | None = None
    model: str | None = None
    translation_model: m.Identifier | None = None
    api_key: ApiKey | None = Field(default=None, exclude=True, repr=False)


@dataclass(frozen=True)
class Timeouts:
    """三只时钟互相独立；测试可以缩短时间，不在管理接口暴露超时开关。"""

    first: float = 12.0
    idle: float = 15.0
    total: float = 60.0


class GenerationError(Exception):
    """只携带可公开的固定文案与终态，禁止透传供应商响应或网络异常。"""

    def __init__(
        self, message: str, status: m.TerminalStatus = m.TerminalStatus.FAILED
    ) -> None:
        """生成失败默认不可自动重试，超时和截断由调用点明确指定。"""
        super().__init__(message)
        self.status = status


def _http_error(code: int) -> GenerationError:
    """区分配置、额度和服务异常，不读取可能回显请求内容的错误正文。"""
    if code in (401, 403):
        return GenerationError("回答服务鉴权失败，请检查 API 密钥和权限")
    if code == 429:
        return GenerationError("回答服务限流或额度不足，请稍后手动重试")
    if code >= 500:
        return GenerationError("回答服务暂时不可用，请稍后手动重试")
    return GenerationError(f"回答服务请求失败（HTTP {code}）")


async def _lines(response: httpx.Response) -> AsyncIterator[str]:
    """先增量解码再切行，保留跨包的半个汉字、半行 JSON 和 CRLF。"""
    decoder = codecs.getincrementaldecoder("utf-8")()
    pending = ""
    async for chunk in response.aiter_bytes():
        parts = (pending + decoder.decode(chunk)).split("\n")
        pending = parts.pop()
        for line in parts:
            yield line.rstrip("\r")
    pending += decoder.decode(b"", final=True)
    if pending:
        yield pending.rstrip("\r")


def _frame(line: str) -> tuple[str, str | None]:
    """只消费第一路可见正文；心跳、角色、推理过程与用量不算首字。"""
    if not line.startswith("data:"):
        return "", None
    data = line[5:].strip()
    if data == "[DONE]":
        return "", "stop"
    if not data:
        return "", None
    frame = json.loads(data)
    if not isinstance(frame, dict) or "error" in frame:
        raise GenerationError("回答服务返回错误事件")
    choices = frame.get("choices")
    if choices == []:
        return "", None
    if not isinstance(choices, list) or not isinstance(choices[0], dict):
        raise GenerationError("回答服务流格式无效")
    choice = choices[0]
    delta = choice.get("delta") or {}
    content = delta.get("content") if isinstance(delta, dict) else None
    if content is not None and not isinstance(content, str):
        raise GenerationError("回答服务正文格式无效")
    return content or "", choice.get("finish_reason")


class OpenAiCompatibleStreamAdapter:
    """一次请求绑定一份配置。任何失败均交由用户决定是否重新计费。"""

    def __init__(
        self,
        config: LlmConfig | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        timeouts: Timeouts = Timeouts(),
    ) -> None:
        """先在内存中验证预设和地址；测试只替换传输层，不跳过真实协议处理。"""
        self.transport = transport
        self.timeouts = timeouts
        config = config or LlmConfig()
        base, default_model = _PRESETS[config.preset]
        self.model = (config.model or default_model).strip()
        self.translation_model = config.translation_model
        self.preset = config.preset
        self._key = config.api_key
        key = self._key.get_secret_value() if self._key else ""
        try:
            url = httpx.URL(config.base_url or base)
            if (
                url.scheme != "https"
                or not url.host
                or url.userinfo
                or url.query
                or url.fragment
                or not self.model
                or (
                    key
                    and (
                        not key.isascii()
                        or not key.isprintable()
                        or " " in key
                        or len(key) > 4096
                    )
                )
            ):
                raise ValueError
        except (ValueError, httpx.InvalidURL):
            raise m.CommandError(
                m.ErrorCode.INVALID_ARGUMENT,
                "请检查 HTTPS 地址、模型和密钥",
                400,
            ) from None
        self.base_url = str(url).rstrip("/")
        self._validate_public_fields()

    def _validate_public_fields(self) -> None:
        """禁止误把凭据粘到可展示的模型名或请求路径，含沿用旧密钥的同址修改。"""
        if self._key:
            secret = self._key.get_secret_value()
            fields = (self.base_url, self.model, self.translation_model or "")
            if any(
                secret == value or (len(secret) >= 6 and secret in value)
                for value in fields
            ):
                raise m.CommandError(
                    m.ErrorCode.INVALID_ARGUMENT,
                    "服务地址或模型名包含凭据",
                    400,
                )

    def status(self) -> m.LlmProviderStatus:
        """只返回固定掩码，短密钥也不会泄漏前后缀。"""
        return m.LlmProviderStatus(
            configured=bool(self._key),
            preset=self.preset,
            base_url=self.base_url,
            model=self.model,
            translation_model=self.translation_model,
            masked_key=mask_secret(self._key.get_secret_value() if self._key else ""),
        )

    def configured(self, config: LlmConfig) -> "OpenAiCompatibleStreamAdapter":
        """原子替换整个客户端；地址变更不允许沿用旧密钥，空串表示清除。"""
        candidate = OpenAiCompatibleStreamAdapter(
            config, transport=self.transport, timeouts=self.timeouts
        )
        if config.api_key is None:
            if candidate.base_url != self.base_url:
                raise m.CommandError(
                    m.ErrorCode.INVALID_ARGUMENT,
                    "更换回答服务地址须重新输入密钥",
                    400,
                )
            candidate._key = self._key
            candidate._validate_public_fields()
        return candidate

    def for_translation(self) -> "OpenAiCompatibleStreamAdapter":
        """只从当前回答端点派生独立客户端，不经过可展示的脱敏状态。"""
        return OpenAiCompatibleStreamAdapter(
            LlmConfig(
                preset=self.preset, base_url=self.base_url,
                model=self.translation_model or self.model, api_key=self._key,
            ),
            transport=self.transport,
            timeouts=Timeouts(first=8, total=20),
        )

    async def _request(
        self, messages: Messages, model: str, max_tokens: int | None
    ) -> AsyncGenerator[str, None]:
        """不使用环境代理、重定向或自动重试，认证信息仅进入指定 HTTPS 请求头。"""
        if not self._key:
            raise GenerationError(NOT_CONFIGURED)
        body = {"model": model, "messages": messages, "stream": True}
        if max_tokens is not None:
            body["max_tokens"] = max_tokens
        async with (
            httpx.AsyncClient(
                transport=self.transport,
                trust_env=False,
                follow_redirects=False,
                timeout=None,
            ) as client,
            client.stream(
                "POST",
                self.base_url + "/chat/completions",
                json=body,
                headers={
                    "Authorization": "Bearer " + self._key.get_secret_value(),
                    "Accept": "text/event-stream",
                },
            ) as response,
        ):
            if not response.is_success:
                raise _http_error(response.status_code)
            async for line in _lines(response):
                yield line

    async def stream(
        self,
        messages: Messages,
        *,
        model: str | None = None,
        max_tokens: int | None = None,
    ) -> AsyncGenerator[str, None]:
        """逐段交付正文，异常终态通过 GenerationError 返回，不撤回已交付片段。"""
        loop = asyncio.get_running_loop()
        start = loop.time()
        total = start + self.timeouts.total
        deadline = start + self.timeouts.first
        visible = False
        try:
            async with aclosing(
                self._request(messages, model or self.model, max_tokens)
            ) as lines:
                while True:
                    # 绝对截止时间覆盖建连、响应头和所有非正文心跳，不能按 TCP 包续时。
                    until = min(deadline, total)
                    if loop.time() >= until:
                        raise TimeoutError
                    async with asyncio.timeout_at(until):
                        line = await anext(lines, None)
                    if loop.time() >= until:
                        raise TimeoutError
                    if line is None:
                        raise GenerationError("回答流中途断开，未收到结束标记")
                    text, reason = _frame(line)
                    if text:
                        if text.strip():
                            visible = True
                            deadline = loop.time() + self.timeouts.idle
                        yield text
                    if reason is None:
                        continue
                    if not visible:
                        raise GenerationError("回答服务未返回有效正文")
                    if reason == "length":
                        raise GenerationError(
                            "回答达到长度上限，已截断",
                            m.TerminalStatus.TRUNCATED,
                        )
                    if reason != "stop":
                        raise GenerationError("回答服务异常终止生成")
                    return
        except (TimeoutError, httpx.TimeoutException):
            phase = (
                "总时长"
                if total <= deadline
                else ("正文停顿" if visible else "首字等待")
            )
            raise GenerationError(
                "回答" + phase + "超时", m.TerminalStatus.TIMEOUT
            ) from None
        except (httpx.HTTPError, OSError):
            raise GenerationError("回答流连接失败或中途断开") from None
        except (ValueError, UnicodeError, RecursionError):
            raise GenerationError("回答流 UTF-8 或 JSON 格式无效") from None

    def stream_multimodal(self, messages: Messages) -> AsyncGenerator[str, None]:
        """图文共用一次请求与严格的流校验，时钟由独立视觉槽注入。"""
        return self.stream(messages)

    async def probe_vision(self) -> None:
        """必须实际请求图文输入，纯文字探测不能证明端点接受图片。"""
        await self.complete([{"role": "user", "content": [
            {"type": "text", "text": "收到图片请只回复 OK"},
            {"type": "image_url", "image_url": {
                "url": "data:image/png;base64," + PROBE_PNG,
            }},
        ]}], max_tokens=16)

    async def complete(
        self,
        messages: Messages,
        *,
        model: str | None = None,
        max_tokens: int | None = None,
    ) -> str:
        """翻译、分析和探测只接受完整成功的结果，不保存中间片段。"""
        return "".join(
            [
                text
                async for text in self.stream(
                    messages, model=model, max_tokens=max_tokens
                )
            ]
        ).strip()

    async def probe(self) -> None:
        """仅发固定短句，不附会话、偏好、JD 或用户资料。"""
        await self.complete(
            [{"role": "user", "content": "只回复 OK"}], max_tokens=16
        )
