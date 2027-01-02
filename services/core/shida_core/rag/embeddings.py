"""独立的向量适配器。生产环境没有随机或哈希向量兜底；模型不可用即退回全文。"""

import asyncio
import hashlib
import os
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from math import hypot, isfinite
from pathlib import Path
from typing import Literal

import httpx
from pydantic import Field

from shida_core.providers.secrets import ApiKey, mask_secret

from shida_core import models as m

PREFIX = "为这个句子生成表示以用于检索相关文章："


@dataclass(frozen=True)
class Fingerprint:
    """维度相同不代表语义空间相同，六个字段全部匹配才允许比较。"""

    mode: Literal["local", "cloud"]
    provider: str
    model: str
    dimension: int
    normalize: bool = True
    query_prefix: str = ""

    def key(self) -> tuple:
        """与数据库索引列顺序一致。"""
        return (
            self.mode,
            self.provider,
            self.model,
            self.dimension,
            self.normalize,
            self.query_prefix,
        )


class EmbeddingConfig(m.WireModel):
    """密钥仅存在于本次配置与向量客户端，绝不序列化进事件或回执。"""

    mode: Literal["local", "cloud"]
    local_model_dir: str | None = None
    base_url: str = ""
    model: str = ""
    api_key: ApiKey | None = Field(default=None, exclude=True)
    dimension: int = Field(default=0, ge=0, le=65536)


def normalize(values: list[float], dimension: int = 0) -> list[float]:
    """拒绝零向量、非有限值和维度漂移，避免损坏的一批覆盖上一代。"""
    if not 0 < len(values) <= 65536 or dimension not in (0, len(values)):
        raise ValueError("向量维度不符")
    length = hypot(*values)
    if not length or not isfinite(length):
        raise ValueError("向量无效")
    return [v / length for v in values]


class EmbeddingAdapter(ABC):
    """查询按单条编码；建库时由云端实现额外提供受限的批量编码。"""

    fingerprint: Fingerprint
    ready: bool = True

    @abstractmethod
    async def embed(self, text: str, *, query: bool = False) -> list[float]:
        """返回指定空间的向量；失败时由上层决定降级。"""


class LocalOnnxBgeEmbedding(EmbeddingAdapter):
    """使用本机 BGE、CPU 和真实 tokenizer，不下载模型或执行模型附带脚本。"""

    def __init__(self, directory: str | None = None) -> None:
        root = (
            Path(os.environ.get("LOCALAPPDATA") or Path.home())
            / "Shida"
            / "models"
        )
        if directory and directory.replace("/", "\\").startswith("\\\\"):
            # 本地模式拒绝 UNC 目录，避免“自检”访问远端共享。
            raise m.CommandError(
                m.ErrorCode.INVALID_ARGUMENT, "模型必须位于本机目录", 400
            )
        self.directory = (
            Path(directory) if directory else root / "bge-small-zh-v1.5"
        )
        self.ready = False
        self.message = "本地模型缺失或文件不完整，仅全文检索"
        self.fingerprint = Fingerprint(
            "local", "onnxruntime", "bge-small-zh-v1.5", 0, True, PREFIX
        )
        model = self.directory / "model.onnx"
        tokenizer = self.directory / "tokenizer.json"
        try:
            if not model.is_file() or not tokenizer.is_file():
                return
            import onnxruntime as ort
            from tokenizers import Tokenizer

            self.tokenizer = Tokenizer.from_file(str(tokenizer))
            self.tokenizer.no_truncation()
            self.tokenizer.no_padding()
            options = ort.SessionOptions()
            options.log_severity_level = 4
            options.intra_op_num_threads = 2
            # 传入字节而不是路径，禁止运行时按外部引用解析其它宿主文件。
            raw = model.read_bytes()
            self.session = ort.InferenceSession(
                raw, sess_options=options, providers=["CPUExecutionProvider"]
            )
            dimension = len(self._infer("检索自检"))
            digest = hashlib.sha256(raw)
            digest.update(tokenizer.read_bytes())
            revision = digest.hexdigest()
            self.fingerprint = Fingerprint(
                "local",
                "onnxruntime",
                "bge-small-zh-v1.5:" + revision,
                dimension,
                True,
                PREFIX,
            )
            self.message = "本地模型已通过 CPU 推理自检"
            self.ready = True
        # tokenizers 的反序列化会抛出无特定子类的 Exception，不能让损坏模型阻止启动。
        except Exception:  # noqa: BLE001
            self.message = "本地模型加载或推理失败，仅全文检索"

    def count(self, text: str) -> int:
        """包含特殊标记，避免分块长度被低估。"""
        return len(self.tokenizer.encode(text).ids)

    def _infer(self, text: str) -> list[float]:
        """读取最后隐藏层的 CLS；旧库大块分窗编码后取均值，绝不静默截尾。"""
        import numpy as np

        ids = self.tokenizer.encode(text, add_special_tokens=False).ids
        cls = self.tokenizer.token_to_id("[CLS]")
        sep = self.tokenizer.token_to_id("[SEP]")
        if not ids or cls is None or sep is None:
            raise ValueError("分词器与 BGE 不匹配")
        pooled = []
        for offset in range(0, len(ids), 478):
            x = np.array(
                [[cls, *ids[offset : offset + 478], sep]], dtype=np.int64
            )
            feeds = {
                "input_ids": x,
                "attention_mask": np.ones_like(x),
                "token_type_ids": np.zeros_like(x),
            }
            inputs = {
                item.name: feeds[item.name]
                for item in self.session.get_inputs()
            }
            hidden = self.session.run(None, inputs)[0]
            pooled.append(hidden[0, 0, :])
        return normalize(
            np.mean(pooled, axis=0).tolist(), self.fingerprint.dimension
        )

    async def embed(self, text: str, *, query: bool = False) -> list[float]:
        """推理移出事件循环，让取消与撤销不必等待整代计算结束。"""
        if not self.ready:
            raise ValueError("本地模型不可用")
        try:
            return await asyncio.to_thread(
                self._infer, (PREFIX if query else "") + text
            )
        except Exception as exc:
            self.ready = False
            self.message = "本地推理失败，仅全文检索"
            raise ValueError("本地推理失败") from exc


class CloudOpenAiEmbedding(EmbeddingAdapter):
    """每次配置独立提供 HTTPS 端点和新密钥，不继承 ASR 或生成服务凭据。"""

    def __init__(
        self,
        config: EmbeddingConfig,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        try:
            url = httpx.URL(config.base_url)
            if (
                url.scheme != "https"
                or not url.host
                or url.userinfo
                or url.query
                or url.fragment
                or not config.model.strip()
                or not config.api_key
                or not config.api_key.get_secret_value().strip()
                or not config.api_key.get_secret_value().isascii()
                or not config.api_key.get_secret_value().isprintable()
            ):
                raise ValueError
        except (ValueError, httpx.InvalidURL):
            raise m.CommandError(
                m.ErrorCode.INVALID_ARGUMENT,
                "请提供独立 HTTPS 地址、模型和密钥",
                400,
            ) from None
        # 防止凭据误粘到配置展示字段，避免状态响应、索引指纹及预览明文回显。
        key = config.api_key.get_secret_value()
        if any(value == key or (len(key) >= 6 and key in value)
               for value in (str(url), config.model)):
            raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, "向量配置无效", 400)
        self.endpoint = str(url).rstrip("/")
        self._key = config.api_key
        self.masked_key = mask_secret(self._key.get_secret_value())
        self.transport = transport
        self._client: httpx.AsyncClient | None = None
        self._active = 0
        self._retired = False
        self.fingerprint = Fingerprint(
            "cloud", self.endpoint, config.model, config.dimension
        )

    async def embed(self, text: str, *, query: bool = False) -> list[float]:
        """单条试搜与批量建库使用同一模型空间和响应校验。"""
        return (await self.embed_batch([text]))[0]

    def retire(self) -> None:
        """同步切换时禁止旧适配器继续出站。"""
        self._retired = True

    async def aclose(self) -> None:
        """在途请求归还后再关闭连接，重复关闭安全。"""
        self.retire()
        if not self._active and self._client is not None:
            client, self._client = self._client, None
            await client.aclose()

    @asynccontextmanager
    async def _acquire(self) -> AsyncIterator[httpx.AsyncClient]:
        """同一事件循环内首次使用时创建，计数更新前不让出控制权。"""
        if self._retired:
            raise RuntimeError("向量配置已关闭")
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=30, follow_redirects=False, trust_env=False, transport=self.transport
            )
        self._active += 1
        try:
            yield self._client
        finally:
            self._active -= 1
            if self._retired:
                await self.aclose()

    async def embed_batch(self, texts: list[str]) -> list[list[float]]:
        """限制一次外发规模；乱序响应按 index 复位，不允许错配证据。"""
        if not 1 <= len(texts) <= 16:
            raise ValueError("每批须为 1 至 16 块")
        async with self._acquire() as client:
            response = await client.post(
                self.endpoint + "/embeddings",
                headers={
                    "Authorization": "Bearer " + self._key.get_secret_value()
                },
                json={"model": self.fingerprint.model, "input": texts},
            )
            response.raise_for_status()
            try:
                data = response.json()["data"]
                if not isinstance(data, list) or len(data) != len(texts):
                    raise ValueError("返回数量不符")
                if any("index" in item for item in data):
                    data.sort(key=lambda item: item["index"])
                    if any(type(item["index"]) is not int or item["index"] != i
                           for i, item in enumerate(data)):
                        raise ValueError("响应序号不符")
                return [
                    normalize(item["embedding"], self.fingerprint.dimension)
                    for item in data
                ]
            except (KeyError, TypeError, IndexError, ValueError, OverflowError):
                raise ValueError("向量响应格式无效") from None
