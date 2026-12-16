"""按固定能力装配本进程适配器，配置失败不改变旧槽位，不做跨槽重试。"""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from enum import StrEnum

from pydantic import SecretStr

from shida_core.providers.doubao_asr import AsrConfig
from shida_core.providers.openai_llm import LlmConfig, OpenAiCompatibleStreamAdapter
from shida_core.rag.embeddings import EmbeddingAdapter
from shida_core.rag.index import VectorIndex


class Capability(StrEnum):
    """仅翻译允许从回答槽派生，外部输入不能指定任意属性。"""

    CHAT = "chat"
    TRANSLATE = "translate"
    VISION = "vision"
    EMBEDDING = "embedding"
    ASR = "asr"


class ProviderRegistry:
    """按服务实例隔离，回答不等待翻译；翻译全局串行且新请求让位于回答。"""

    def __init__(self, index: VectorIndex) -> None:
        self.index = index
        self.asr = AsrConfig(api_key=SecretStr(""))
        self._models = {
            Capability.CHAT: OpenAiCompatibleStreamAdapter(),
            Capability.VISION: OpenAiCompatibleStreamAdapter(),
        }
        self._translation = asyncio.Semaphore(1)
        self._answers = 0
        self._idle = asyncio.Event()
        self._idle.set()

    @property
    def embedding(self) -> EmbeddingAdapter:
        """每次使用当前索引适配器，不缓存旧代凭据。"""
        return self.index.adapter

    def configure(self, capability: Capability, config: LlmConfig) -> None:
        """仅允许配置回答和视觉；视觉没有推理调用入口。"""
        if capability not in self._models:
            raise ValueError("该能力不接受独立模型配置")
        self._models[capability] = self._models[capability].configured(config)

    def model(self, capability: Capability) -> OpenAiCompatibleStreamAdapter:
        """翻译捕获当前端点和密钥快照，但不继承回答的时钟。"""
        if capability == Capability.TRANSLATE:
            return self._models[Capability.CHAT].for_translation()
        return self._models[capability]

    @asynccontextmanager
    async def answering(self) -> AsyncIterator[None]:
        """并行回答互不排队，最后一个结束或取消时放行新翻译。"""
        self._answers += 1
        self._idle.clear()
        try:
            yield
        finally:
            self._answers -= 1
            if not self._answers:
                self._idle.set()

    @asynccontextmanager
    async def translating(self) -> AsyncIterator[None]:
        """同一轮调度优先启动回答；已发出的翻译不抢占也不自动重发。"""
        async with self._translation:
            await asyncio.sleep(0)
            while self._answers:
                await self._idle.wait()
            yield
