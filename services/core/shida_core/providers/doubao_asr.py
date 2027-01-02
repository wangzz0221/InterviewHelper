"""豆包 Realtime ASR 2.0 JSON 协议；每个实例只负责一条连接。"""

import asyncio
import base64
import json
import logging
from abc import ABC, abstractmethod
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from urllib.parse import urlsplit
from uuid import uuid4

from pydantic import Field, model_validator
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import InvalidStatus

from shida_core import models as m
from shida_core.providers.secrets import ApiKey, mask_secret
from shida_core.audio.pipeline import FRAME_BYTES, RATE

ENDPOINT = "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime"
MODEL = "seed-asr-realtime-2.0"
DEFAULT_SILENCE_DURATION_MS = 800
_PREFIX = "conversation.item.input_audio_transcription."
# websockets 的调试日志会打印握手头；专用日志器不向根日志器传播。
_LOG = logging.getLogger("shida.asr.transport")
_LOG.propagate = False
_LOG.disabled = True


class AsrConfig(m.WireModel):
    """仅用于内存注入，不作为响应或持久命令的一部分。"""

    api_key: ApiKey = Field(repr=False, exclude=True)
    endpoint: str = ENDPOINT
    model: m.Identifier = MODEL
    silence_duration_ms: int = Field(
        default=DEFAULT_SILENCE_DURATION_MS, ge=200, le=3000
    )

    @model_validator(mode="after")
    def validate_transport(self) -> "AsrConfig":
        """测试只允许回环明文连接，禁止用户信息、查询串和头注入。"""
        url = urlsplit(self.endpoint)
        local = url.scheme == "ws" and url.hostname in (
            "127.0.0.1",
            "::1",
            "localhost",
        )
        key = self.api_key.get_secret_value()
        if (
            not (local or url.scheme == "wss")
            or not url.hostname
            or url.port == 0
            or url.username is not None
            or "?" in self.endpoint
            or "#" in self.endpoint
            or not self.endpoint.isascii()
            or not self.endpoint.isprintable()
            or " " in self.endpoint
            or not key.isascii()
            or not key.isprintable()
            or " " in key
            or len(key) > 4096
            or (key and (key in self.endpoint or key in self.model))
        ):
            raise ValueError("语音配置无效")
        return self

    def status(self) -> m.AsrProviderStatus:
        """短密钥全部隐藏；空串明确表示清除。"""
        key = self.api_key.get_secret_value()
        return m.AsrProviderStatus(
            configured=bool(key),
            masked_key=mask_secret(key),
            endpoint=self.endpoint,
            model=self.model,
            silence_duration_ms=self.silence_duration_ms,
        )


@dataclass(frozen=True)
class Recognition:
    """识别时间是本连接输入音频的相对位置，不能直接当作场次时间。"""

    item_id: str
    text: str
    final: bool
    start_ms: int | None
    end_ms: int | None


class AsrError(Exception):
    """仅携带预定义类别，禁止向外传播服务端原始错误信息。"""

    def __init__(self, code: str) -> None:
        self.category = "protocol"
        code = code.lower()
        if any(
            tag in code
            for tag in ("401", "403", "auth", "api_key", "forbidden")
        ):
            self.category = "auth"
        elif any(
            tag in code
            for tag in (
                "429",
                "quota",
                "limit",
                "concurr",
                "throttl",
                "exhausted",
            )
        ):
            self.category = "quota"
        elif code.startswith("5") or "server_error" in code:
            self.category = "network"
        super().__init__(
            {
                "auth": "语音识别鉴权失败，请检查密钥",
                "quota": "语音识别配额或并发数受限",
                "network": "语音识别连接中断",
                "protocol": "语音识别协议或配置错误",
            }[self.category]
        )


class AsrAdapter(ABC):
    """隔离线上编码，未来二进制协议可以复用相同的双轨调度器。"""

    @abstractmethod
    async def open(self) -> None:
        """服务端明确确认会话可用后返回。"""

    @abstractmethod
    async def append(self, pcm: bytes) -> None:
        """只上传一个实时音频帧。"""

    @abstractmethod
    async def receive(self, emit: Callable[[Recognition], None]) -> None:
        """持续消费识别结果，正常收尾确认后返回。"""

    @abstractmethod
    async def finish(self) -> None:
        """通知输入结束，不提前关闭接收通道。"""

    @abstractmethod
    def abort(self) -> None:
        """紧停不得等待服务端响应。"""


class _DirectConnect(connect):
    """即使服务端返回重定向也不把鉴权头转交给其他地址。"""

    def process_redirect(self, exc: Exception) -> Exception:
        return exc


class DoubaoRealtimeAsrAdapter(AsrAdapter):
    """建连、确认、双向流以及尾句确认严格按协议推进。"""

    def __init__(self, config: AsrConfig, keywords: Sequence[str] = ()) -> None:
        self._keywords = list(keywords)
        self.keywords_degraded = False
        self._config = config
        self._socket: ClientConnection | None = None
        self._ready = False
        self._closing = False

    async def _send(self, kind: str, **fields: object) -> None:
        assert self._socket is not None
        await self._socket.send(
            json.dumps(
                {
                    "type": kind,
                    "event_id": uuid4().hex,
                    **fields,
                }
            )
        )

    async def _read(self) -> dict:
        assert self._socket is not None
        data = json.loads(await self._socket.recv())
        if not isinstance(data, dict):
            raise AsrError("protocol")
        if data.get("type") in ("error", "session.failed", _PREFIX + "failed"):
            error = data.get("error") or {}
            if not isinstance(error, dict):
                raise AsrError("protocol")
            raise AsrError(str(error.get("code") or error.get("type")))
        return data

    async def open(self) -> None:
        """仅创建阶段的协议拒绝允许一次无词重连，不重试鉴权或配额错误。"""
        try:
            await self._create()
        except AsrError as exc:
            if not self._keywords or exc.category != "protocol" or self._socket is None:
                raise
            self._keywords.clear()
            self.keywords_degraded = True
            await self.close()
            await self._create()

    async def _create(self) -> None:
        """每次握手和创建确认共用一个超时预算。"""
        try:
            async with asyncio.timeout(10):
                self._socket = await _DirectConnect(
                    self._config.endpoint,
                    proxy=None,
                    logger=_LOG,
                    additional_headers={
                        "X-Api-Key": self._config.api_key.get_secret_value(),
                    },
                    close_timeout=0.5,
                    max_queue=8,
                )
                # 两路音轨及重连均显式指定断句阈值，不在本地截断静音帧。
                turn_detection = {
                    "type": "server_vad",
                    "silence_duration_ms": self._config.silence_duration_ms,
                }
                await self._send(
                    "session.create",
                    session={
                        "type": "transcription",
                        "audio": {
                            "input": {
                                "format": {"type": "pcm", "rate": RATE},
                                "transcription": {
                                    "model": self._config.model,
                                    **({"keywords": self._keywords} if self._keywords else {}),
                                },
                                "turn_detection": turn_detection,
                            }
                        },
                    },
                )
                if (await self._read()).get("type") != "session.created":
                    raise AsrError("protocol")
                self._ready = True
        except InvalidStatus as exc:
            raise AsrError(str(exc.response.status_code)) from None

    async def append(self, pcm: bytes) -> None:
        if not self._ready or self._closing or len(pcm) != FRAME_BYTES:
            raise AsrError("protocol")
        await self._send(
            "input_audio_buffer.append",
            audio=base64.b64encode(pcm).decode("ascii"),
        )

    async def receive(self, emit: Callable[[Recognition], None]) -> None:
        """按句关联 VAD 边界；done 只表示条目就绪，不能据此定稿。"""
        boundaries: dict[str, dict] = {}
        while True:
            data = await self._read()
            kind = data.get("type")
            if kind == "session.closed":
                if not self._closing:
                    raise AsrError("server_error")
                assert self._socket is not None
                await self._socket.close()
                return
            item = data.get("item_id")
            if not isinstance(item, str) or not item:
                continue
            if kind in (
                "input_audio_buffer.speech_started",
                "input_audio_buffer.speech_stopped",
            ):
                if item not in boundaries and len(boundaries) >= 256:
                    boundaries.pop(next(iter(boundaries)))
                bounds = boundaries.setdefault(item, {})
                for field in ("audio_start_ms", "audio_end_ms"):
                    if field in data:
                        bounds[field] = data[field]
                continue
            if kind not in (_PREFIX + "partial", _PREFIX + "completed"):
                continue
            final = kind == _PREFIX + "completed"
            text = data.get("transcript" if final else "partial_transcript")
            if not isinstance(text, str):
                continue
            bounds = (
                boundaries.pop(item, {}) if final else boundaries.get(item, {})
            )
            emit(
                Recognition(
                    item,
                    text,
                    final,
                    bounds.get("audio_start_ms", data.get("start_ms")),
                    bounds.get("audio_end_ms", data.get("end_ms")),
                )
            )

    async def finish(self) -> None:
        if self._ready and not self._closing:
            self._closing = True
            await self._send("session.close")

    async def close(self) -> None:
        """探测连接没有接收循环，发送 session.close 后主动关闭底层连接。"""
        if self._socket is not None:
            await self._socket.close()

    def abort(self) -> None:
        self._ready = False
        if self._socket is not None:
            self._socket.transport.abort()
