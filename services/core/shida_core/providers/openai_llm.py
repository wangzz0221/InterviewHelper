"""独立的 Chat Completions 流客户端；不共享语音、向量密钥，不做重试或改投。"""

import asyncio
import codecs
import json
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass

import httpx
from pydantic import Field

from shida_core.providers.secrets import ApiKey, mask_secret

from shida_core import models as m

NOT_CONFIGURED = "未配置回答生成服务（如 DeepSeek），请前往设置配置 API 密钥"
_PRESETS = {
    "deepseek": ("https://api.deepseek.com/v1", "deepseek-chat", "deepseek-flash"),
    "qwen": ("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-flash", "qwen3-vl-flash"),
    "kimi": ("https://api.moonshot.cn/v1", "moonshot-v1-8k", "moonshot-v1-8k-vision-preview"),
    "glm": ("https://open.bigmodel.cn/api/paas/v4", "glm-4-flash", "glm-4v-flash"),
    "openai": ("https://api.openai.com/v1", "gpt-4o-mini", "gpt-4o-mini"),
    "custom": ("", "", ""),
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
    custom_name: m.ServiceName | None = None
    base_url: str | None = None
    model: str | None = None
    translation_model: m.Identifier | None = None
    thinking_mode: m.ThinkingMode = "off"
    api_key: ApiKey | None = Field(default=None, exclude=True, repr=False)

    def for_vision(self) -> "LlmConfig":
        """视觉槽只在未指定模型时使用视觉预设，显式配置保持原样。"""
        if self.model:
            return self
        return self.model_copy(update={"model": _PRESETS[self.preset][2]})


@dataclass(frozen=True)
class Timeouts:
    """三只时钟互相独立；测试可以缩短时间，不在管理接口暴露超时开关。"""

    first: float = 12.0
    idle: float = 15.0
    total: float = 60.0


# 仅用于带图片的解题请求。视觉探测、文字追问和普通回答继续沿用各自的预算。
SCREENSHOT_TIMEOUTS = Timeouts(first=60, idle=20, total=120)


@dataclass
class _ImageProgress:
    """请求内的阶段标记，不保存供应商正文、推理内容或图片。"""

    headers: bool = False
    reasoning: bool = False

    def timeout_message(self, error: Exception) -> str:
        """仅在首字之前区分阶段，响应头尚未抵达时不推断供应商状态。"""
        if isinstance(error, httpx.ConnectTimeout):
            return "连接视觉服务超时，请检查网络和服务地址"
        if isinstance(error, httpx.WriteTimeout):
            return "截图上传超时，请检查网络或缩小选区"
        if not self.headers:
            return "等待视觉服务响应超时，尚未收到响应头"
        if self.reasoning:
            return "视觉模型已返回推理片段，但等待正文超时"
        return "视觉服务已响应，但等待正文超时"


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


def _frame(line: str, progress: _ImageProgress | None = None) -> tuple[str, str | None]:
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
    if progress is not None and isinstance(delta, dict):
        # 推理字段只用于诊断，不计入首字、不重置截止时间。
        if delta.get("reasoning_content") or delta.get("reasoning"):
            progress.reasoning = True
    content = delta.get("content") if isinstance(delta, dict) else None
    if content is not None and not isinstance(content, str):
        raise GenerationError("回答服务正文格式无效")
    return content or "", choice.get("finish_reason")


async def _finish_response(lines: AsyncGenerator[str, None], deadline: float) -> None:
    """只读完结束标记后的少量尾行，让 HTTP/1.1 连接有机会归还连接池。"""
    loop = asyncio.get_running_loop()
    limit = min(deadline, loop.time() + 0.025)
    try:
        # 兼容服务可能继续推心跳或根本不关闭。尾部不再解析为正文，超限即弃连接。
        async with asyncio.timeout_at(limit):
            for _ in range(8):
                if loop.time() >= limit or await anext(lines, None) is None:
                    break
    except (TimeoutError, httpx.HTTPError, OSError, UnicodeError):
        # 已收到成功终态，尾部损坏只影响连接复用。外部取消仍正常向上传播。
        pass


class _ConnectionPool:
    """同一配置的回答和翻译共享连接，换配置时让已经发出的流自然结束。"""

    def __init__(self, keepalive_expiry: float | None) -> None:
        self.keepalive_expiry = keepalive_expiry
        self.client: httpx.AsyncClient | None = None
        self.active = 0
        self.retired = False

    @asynccontextmanager
    async def acquire(
        self, transport: httpx.AsyncBaseTransport | None,
    ) -> AsyncIterator[httpx.AsyncClient]:
        """同一事件循环内延迟建池，未配置或仅查询状态的槽位不分配网络资源。"""
        if self.retired:
            raise GenerationError("模型配置已更新，请重试")
        if self.client is None:
            # 未指定空闲时间的普通问答和翻译继续使用 httpx 默认连接池参数。
            options = {} if self.keepalive_expiry is None else {
                "limits": httpx.Limits(
                    max_connections=100, max_keepalive_connections=20,
                    keepalive_expiry=self.keepalive_expiry,
                ),
            }
            self.client = httpx.AsyncClient(
                transport=transport, trust_env=False, follow_redirects=False, timeout=None,
                **options,
            )
        self.active += 1
        try:
            yield self.client
        finally:
            self.active -= 1
            if self.retired and not self.active:
                await self.aclose()

    async def aclose(self) -> None:
        """禁止旧配置排队中的请求继续出站，最后一条在途请求归还时回收。"""
        self.retired = True
        if not self.active and self.client is not None:
            client, self.client = self.client, None
            await client.aclose()


def thinking_options(model: str, mode: m.ThinkingMode) -> dict[str, object]:
    """按本次实际型号选择协议。未知模型和固定思考型号不附加不兼容字段。"""
    name = model.lower().split("/")[-1]
    enabled = mode != "off"
    if name.startswith(("deepseek-flash", "deepseek-v4-", "deepseek-v4.")):
        return ({"thinking": {"type": "enabled"}, "reasoning_effort": mode}
                if enabled else {"thinking": {"type": "disabled"}})
    if name.endswith(("-thinking", "-instruct")):
        return {}
    if name.startswith(("qwen-flash", "qwen-plus", "qwen3-vl-flash", "qwen3-vl-plus",
                        "qwen3.5-", "qwen3.6-", "qwen3.7-", "qwen3.8-")):
        # 百炼用思考 Token 上限表达预算，关闭时不能同时携带预算。
        budgets = {"low": 1024, "high": 4096, "max": 8192}
        return ({"enable_thinking": True, "thinking_budget": budgets[mode]}
                if enabled else {"enable_thinking": False})
    return {}


class OpenAiCompatibleStreamAdapter:
    """一次请求绑定一份配置。任何失败均交由用户决定是否重新计费。"""

    def __init__(
        self,
        config: LlmConfig | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        timeouts: Timeouts = Timeouts(),
        keepalive_expiry: float | None = None,
    ) -> None:
        """先在内存中验证预设和地址；测试只替换传输层，不跳过真实协议处理。"""
        self.transport = transport
        self._pool = _ConnectionPool(keepalive_expiry)
        self.timeouts = timeouts
        config = config or LlmConfig()
        base, default_model, _ = _PRESETS[config.preset]
        self.custom_name = config.custom_name
        if self.custom_name is not None and not self.custom_name.strip():
            raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, "服务名称不能为空白", 400)
        self.model = (config.model or default_model).strip()
        self.translation_model = config.translation_model
        self.thinking_mode = config.thinking_mode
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
            if secret in (self.custom_name or "") or any(
                secret == value or (len(secret) >= 6 and secret in value)
                for value in fields
            ):
                raise m.CommandError(
                    m.ErrorCode.INVALID_ARGUMENT,
                    "服务名称、地址或模型名包含凭据",
                    400,
                )

    def status(self) -> m.LlmProviderStatus:
        """只返回固定掩码，短密钥也不会泄漏前后缀。"""
        return m.LlmProviderStatus(
            configured=bool(self._key),
            preset=self.preset,
            custom_name=self.custom_name,
            base_url=self.base_url,
            model=self.model,
            translation_model=self.translation_model,
            thinking_mode=self.thinking_mode,
            masked_key=mask_secret(self._key.get_secret_value() if self._key else ""),
        )

    def configured(self, config: LlmConfig) -> "OpenAiCompatibleStreamAdapter":
        """原子替换整个客户端；地址变更不允许沿用旧密钥，空串表示清除。"""
        candidate = OpenAiCompatibleStreamAdapter(
            config, transport=self.transport, timeouts=self.timeouts,
            keepalive_expiry=self._pool.keepalive_expiry,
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
        """沿用回答连接池和凭据，翻译模型和超时独立。"""
        translation = OpenAiCompatibleStreamAdapter(
            LlmConfig(
                preset=self.preset, base_url=self.base_url,
                model=self.translation_model or self.model, api_key=self._key,
                thinking_mode=self.thinking_mode,
            ),
            transport=self.transport,
            timeouts=Timeouts(first=8, total=20),
        )
        translation._pool = self._pool
        return translation

    async def aclose(self) -> None:
        """配置所有者在槽位替换或服务关闭时释放共享连接。"""
        await self._pool.aclose()

    async def _request(
        self, messages: Messages, model: str, max_tokens: int | None,
        progress: _ImageProgress | None = None,
    ) -> AsyncGenerator[str, None]:
        """不使用环境代理、重定向或自动重试，认证信息仅进入指定 HTTPS 请求头。"""
        if not self._key:
            raise GenerationError(NOT_CONFIGURED)
        body = {"model": model, "messages": messages, "stream": True}
        body.update(thinking_options(model, self.thinking_mode))
        if max_tokens is not None:
            body["max_tokens"] = max_tokens
        async with (
            self._pool.acquire(self.transport) as client,
            client.stream(
                "POST",
                self.base_url + "/chat/completions",
                json=body,
                timeout=httpx.Timeout(None, connect=10, write=20) if progress else None,
                headers={
                    "Authorization": "Bearer " + self._key.get_secret_value(),
                    "Accept": "text/event-stream",
                },
            ) as response,
        ):
            if not response.is_success:
                raise _http_error(response.status_code)
            if progress is not None:
                progress.headers = True
            async for line in _lines(response):
                yield line

    async def stream(
        self,
        messages: Messages,
        *,
        model: str | None = None,
        max_tokens: int | None = None,
        timeouts: Timeouts | None = None,
        screenshot: bool = False,
    ) -> AsyncGenerator[str, None]:
        """逐段交付正文，异常终态通过 GenerationError 返回，不撤回已交付片段。"""
        loop = asyncio.get_running_loop()
        start = loop.time()
        # 离线准备阶段的长任务可单独调整首字预算，不改变实时回答和探测的超时行为。
        budget = timeouts or self.timeouts
        progress = _ImageProgress() if screenshot else None
        total = start + budget.total
        deadline = start + budget.first
        visible = False
        try:
            async with aclosing(
                self._request(messages, model or self.model, max_tokens, progress)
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
                    text, reason = _frame(line, progress)
                    if text:
                        if text.strip():
                            visible = True
                            deadline = loop.time() + budget.idle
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
                    if self._pool.keepalive_expiry is not None:
                        await _finish_response(lines, total)
                    return
        except (TimeoutError, httpx.TimeoutException) as error:
            if progress is not None and not visible and deadline < total:
                raise GenerationError(
                    progress.timeout_message(error), m.TerminalStatus.TIMEOUT
                ) from None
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
        """图文请求单独计时，首字一到立即交付，不等待预算耗尽。"""
        return self.stream(messages, timeouts=SCREENSHOT_TIMEOUTS, screenshot=True)

    async def list_models(self) -> list[str]:
        """仅按用户要求列出当前账号的模型标识，不透传错误正文或其他账号信息。"""
        if not self._key:
            return []
        secret = self._key.get_secret_value()
        body = bytearray()
        try:
            # 复用禁用重定向的连接池，不接受压缩包或无限响应。列表不可用仍可手填。
            async with (
                asyncio.timeout(10),
                self._pool.acquire(self.transport) as client,
                client.stream(
                    "GET", self.base_url + "/models",
                    headers={"Authorization": "Bearer " + secret, "Accept-Encoding": "identity"},
                ) as response,
            ):
                if not response.is_success or response.headers.get("content-encoding", "identity") != "identity":
                    return []
                async for part in response.aiter_bytes():
                    if len(body) + len(part) > 1024 * 1024:
                        return []
                    body.extend(part)
            payload = json.loads(body)
        except (TimeoutError, httpx.HTTPError, ValueError, RecursionError, GenerationError):
            return []
        rows = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            return []
        choices: dict[str, None] = {}
        for row in rows:
            name = row.get("id") if isinstance(row, dict) else None
            if (isinstance(name, str) and 0 < len(name) <= 128 and name.isprintable()
                    and not any(char.isspace() for char in name)
                    and secret not in name and "•" not in name and "****" not in name):
                choices[name] = None
                if len(choices) == 500:
                    break
        return list(choices)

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
        timeouts: Timeouts | None = None,
    ) -> str:
        """翻译、分析和探测只接受完整成功的结果，不保存中间片段。"""
        return "".join(
            [
                text
                async for text in self.stream(
                    messages, model=model, max_tokens=max_tokens, timeouts=timeouts
                )
            ]
        ).strip()

    async def probe(self) -> None:
        """仅发固定短句，不附会话、偏好、JD 或用户资料。"""
        await self.complete(
            [{"role": "user", "content": "只回复 OK"}], max_tokens=16
        )
