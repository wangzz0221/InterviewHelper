"""同维度跨模型隔离、真降级、逐块授权和取消。测试适配器只存在于本文件。"""

import asyncio
import base64
import json
from pathlib import Path

import httpx
import pytest

from shida_core import models as m
from shida_core.rag.embeddings import (
    EmbeddingAdapter,
    EmbeddingConfig,
    Fingerprint,
    LocalOnnxBgeEmbedding,
)
from shida_core.rag.library import Library
from shida_core.rag.parsers import ImportDocument
from shida_core.storage.db import SQLiteWriter


def write_tiny_onnx(tmp_path: Path) -> None:
    """真实 CPU 推理：微型 ONNX Gather 查表，CLS 行为 [3,4]，其余行与之不同。"""
    from tokenizers import Tokenizer
    from tokenizers.models import WordLevel

    # IR 8 / opset 13，输入 input_ids[1,n]，输出 hidden[1,n,2]。
    # 固定小图无需训练、联网、额外安装 onnx 编译器，也不会作为产品模型分发。
    graph = base64.b64decode(
        "CAg6oAEKJAoHd2VpZ2h0cwoJaW5wdXRfaWRzEgZoaWRkZW4iBkdhdGhlchIIdGlueS1jbHMq"
        "MQgECAIQAUIHd2VpZ2h0c0ogAAAAAAAAgD8AAEBAAACAQAAAgD8AAAAAAAAAAAAAgD9aHAoJ"
        "aW5wdXRfaWRzEg8KDQgHEgkKAggBCgMSAW5iHQoGaGlkZGVuEhMKEQgBEg0KAggBCgMSAW4KAggCQgIQDQ=="
    )
    (tmp_path / "model.onnx").write_bytes(graph)
    tokenizer = Tokenizer(
        WordLevel(
            {"[UNK]": 0, "[CLS]": 1, "[SEP]": 2, "test": 3}, unk_token="[UNK]"
        )
    )
    tokenizer.save(str(tmp_path / "tokenizer.json"))


def test_real_onnx_cls_and_l2(tmp_path: Path) -> None:
    """验证实际 ONNX CPU 推理得到预期单位向量。"""
    write_tiny_onnx(tmp_path)
    model = LocalOnnxBgeEmbedding(str(tmp_path))
    assert model.ready and model.fingerprint.dimension == 2
    assert asyncio.run(model.embed("test", query=True)) == pytest.approx(
        [0.6, 0.8]
    )
    assert asyncio.run(model.embed("test")) == pytest.approx([0.6, 0.8])


class DeterministicTestEmbedding(EmbeddingAdapter):
    """仅测试显式注入，用两个正交概念验证融合与负余弦归零。"""

    def __init__(self, model: str = "A") -> None:
        self.fingerprint = Fingerprint("local", "test", model, 2)
        self.entered = asyncio.Event()
        self.pause = asyncio.Event()
        self.pause.set()

    async def embed(self, text: str, *, query: bool = False) -> list[float]:
        """可暂停文档建库，查询不受阻。"""
        if not query:
            self.entered.set()
            await self.pause.wait()
        if "无关" in text:
            return [-1.0, 0.0]
        return [1.0, 0.0] if "缓存" in text or "Redis" in text else [0.0, 1.0]


@pytest.mark.parametrize("broken", [False, True])
def test_rag04_rag05_missing_or_invalid_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, broken: bool
) -> None:
    """没有可用模型时真实执行 FTS，不得创建向量或尝试云端请求。"""
    calls = []

    async def forbidden(*args: object, **kwargs: object) -> None:
        calls.append(1)
        raise AssertionError("不得请求外部服务")

    monkeypatch.setattr(httpx.AsyncClient, "post", forbidden)
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    path = tmp_path / "Shida" / "models" / "bge-small-zh-v1.5"
    if broken:
        path.mkdir(parents=True)
        (path / "model.onnx").write_bytes(b"bad")
        (path / "tokenizer.json").write_bytes(b"bad")

    async def exercise() -> None:
        store = SQLiteWriter(tmp_path, "local")
        try:
            lib = Library(store, tmp_path)
            assert isinstance(lib.index.local, LocalOnnxBgeEmbedding)
            status = lib.index.status()
            assert (
                not status.local_model_ready
                and status.active_retrieval_mode == "fts_only"
            )
            assert status.local_model_dir == str(path)
            doc = await lib.ingest(ImportDocument(text="大模型检索"))
            with pytest.raises(m.CommandError):
                lib.index.rebuild_index()
            assert (await lib.retriever.search("检索", [doc.version_id]))[
                0
            ].channel == "fts"
            assert (
                store.db.execute(
                    "SELECT count(*) FROM index_members"
                ).fetchone()[0]
                == 0
            )
            assert not calls
        finally:
            store.db.close()

    asyncio.run(exercise())


def test_failed_generation_never_replaces_ready(tmp_path: Path) -> None:
    """同模型途中返回不同维度或供应商超时，失败代不可见，查询仍能走全文。"""

    async def exercise() -> None:
        store = SQLiteWriter(tmp_path, "failure")
        library = Library(store, tmp_path)
        index = library.index
        config = EmbeddingConfig(
            mode="cloud", base_url="https://embedding.invalid/v1",
            model="fixed", api_key="temporary",
        )
        index.configure(config)
        dimension = 2

        async def reply(request: httpx.Request) -> httpx.Response:
            """模拟供应商在同一模型名下变更输出维度。"""
            if not dimension:
                raise httpx.ReadTimeout("超时")
            return httpx.Response(
                200, json={"data": [{"embedding": [1.0] * dimension}]}
            )

        try:
            index.cloud.transport = httpx.MockTransport(reply)
            doc = await library.ingest(
                ImportDocument(text="缓存查询", cloud_consent=True)
            )
            previous = index.rebuild_index(library.preview_rebuild()["previewId"])
            await index.job
            for dimension in (3, 0):
                failed = index.rebuild_index(
                    library.preview_rebuild(force=True)["previewId"], force=True
                )
                await index.job
                assert index.active() == previous
                assert store.db.execute(
                    "SELECT status FROM index_generations WHERE generation_id=?",
                    (failed,),
                ).fetchone()[0] == "failed"
                hits = await library.retriever.search("缓存", [doc.version_id])
                assert hits[0].channel == "fts"
        finally:
            store.db.close()

    asyncio.run(exercise())


def test_rag04_isolated_atomic_generation(tmp_path: Path) -> None:
    """切换同维不同模型时旧向量不可用；同空间重建期间旧代仍可查询。"""

    async def exercise() -> None:
        store = SQLiteWriter(tmp_path, "local")
        local = DeterministicTestEmbedding()
        lib = Library(store, tmp_path, local)
        index = lib.index
        try:
            ids = [
                (await lib.ingest(ImportDocument(text=t))).version_id
                for t in ("缓存优化", "Redis", "无关", "别的内容")
            ]
            first = index.rebuild_index()
            await index.job
            assert (
                index.active() == first
                and index.status().indexed_chunk_count == 4
            )
            hits = await lib.retriever.search("缓存", ids)
            assert [(h.snippet, h.channel) for h in hits] == [
                ("缓存优化", "hybrid"),
                ("Redis", "vector"),
            ]
            assert hits[0].score == pytest.approx(
                0.42 + 0.26 + 0.20 + 2 / 61, abs=0.001
            )
            assert not await lib.retriever.search("缓存", ids[2:])
            local.entered.clear()
            local.pause.clear()
            index.rebuild_index(force=True)
            await asyncio.wait_for(local.entered.wait(), 2)
            assert index.active() == first
            assert (await lib.retriever.search("缓存", ids))[
                0
            ].channel == "hybrid"
            index.cancel_rebuild()
            await asyncio.gather(index.job, return_exceptions=True)
            assert index.active() == first
            next_model = DeterministicTestEmbedding("B")
            index.adapter = next_model
            next_model.pause.clear()
            second = index.rebuild_index()
            await asyncio.wait_for(next_model.entered.wait(), 2)
            assert (
                not index.active()
                and index.status().active_retrieval_mode == "fts_only"
            )
            assert (await lib.retriever.search("缓存", ids))[0].channel == "fts"
            next_model.pause.set()
            await index.job
            assert index.active() == second and second != first
            assert index.status().active_retrieval_mode == "local_hybrid"
        finally:
            store.db.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("action", ["cancel", "consent", "revoke", "delete"])
def test_rag06_cloud_gate_and_midflight_stop(
    tmp_path: Path, action: str
) -> None:
    """在真实 httpx 请求边界挂起首块，撤权后不得再发送余下块，旧代不得被覆盖。"""

    async def exercise() -> None:
        store = SQLiteWriter(tmp_path, "cloud")
        lib = Library(store, tmp_path, DeterministicTestEmbedding())
        index = lib.index
        sent = []
        started = asyncio.Event()
        paused = False

        async def mock(request: httpx.Request) -> httpx.Response:
            """只记录送进传输层的请求，不接受真实网络。"""
            assert str(request.url) == "https://embedding.invalid/v1/embeddings"
            assert request.headers["authorization"] == "Bearer test-only"
            data = json.loads(request.content)
            assert data["model"] == "test-cloud"
            sent.extend(data["input"])
            if paused:
                started.set()
                await asyncio.Event().wait()
            return httpx.Response(
                200, json={"data": [{"embedding": [0.0, 1.0]} for _ in data["input"]]}
            )

        try:
            private = await lib.ingest(
                ImportDocument(text="本机隐私", title="保密")
            )
            public = await lib.ingest(
                ImportDocument(text="授权向量" * 3200, cloud_consent=True)
            )
            local_id = index.rebuild_index()
            await index.job
            index.configure(
                EmbeddingConfig(
                    mode="cloud",
                    base_url="https://embedding.invalid/v1",
                    model="test-cloud",
                    api_key="test-only",
                )
            )
            index.cloud.transport = httpx.MockTransport(mock)
            assert index.active() is None
            with pytest.raises(m.CommandError):
                index.rebuild_index()
            preview = lib.preview_rebuild()
            assert (
                preview["estimatedChars"]
                == sum(
                    len(c["text"])
                    for c in lib.detail(public.document_id)["chunks"]
                )
                >= public.char_count
            )
            assert preview["localOnlyDocuments"] == [
                lib.get(private.document_id).wire()
            ]
            assert len(preview["authorizedDocuments"]) == 1 and not sent
            with pytest.raises(m.CommandError):
                index.rebuild_index("unrelated")
            extra = await lib.ingest(
                ImportDocument(text="预览后追加", cloud_consent=True)
            )
            cloud_id = index.rebuild_index(preview["previewId"])
            await index.job
            assert cloud_id != local_id and index.active() == cloud_id
            assert index.status().active_retrieval_mode == "cloud_hybrid"
            assert len(sent) == public.chunk_count > 1 and all(
                "授权" in t for t in sent
            )
            with pytest.raises(m.CommandError):
                index.rebuild_index(preview["previewId"])
            assert (await lib.retriever.search("隐私", [private.version_id]))[
                0
            ].channel == "fts"
            assert (await lib.retriever.search("追加", [extra.version_id]))[
                0
            ].channel == "fts"
            assert len(sent) == public.chunk_count
            hits = await lib.retriever.search("向量", [public.version_id])
            assert hits[0].channel == "hybrid" and sent[-1] == "向量"
            assert all("隐私" not in text for text in sent)
            lib.consent(extra.document_id, False)
            stale = lib.preview_rebuild()
            lib.consent(extra.document_id, True)
            with pytest.raises(m.CommandError):
                index.rebuild_index(stale["previewId"])
            lib.consent(extra.document_id, False)
            sent.clear()
            paused = True
            building = index.rebuild_index(
                lib.preview_rebuild(force=True)["previewId"], force=True
            )
            await asyncio.wait_for(started.wait(), 2)
            assert index.active() == cloud_id
            if action == "cancel":
                index.cancel_rebuild()
            elif action == "consent":
                lib.consent(public.document_id, False)
            else:
                lib.revoke(public.document_id, delete=action == "delete")
            await asyncio.wait_for(
                asyncio.gather(index.job, return_exceptions=True), 2
            )
            assert len(sent) == 16 < public.chunk_count and index.active() == cloud_id
            assert (
                store.db.execute(
                    "SELECT status FROM index_generations WHERE generation_id=?",
                    (building,),
                ).fetchone()[0]
                == "cancelled"
            )
            paused = False
            hits = await lib.retriever.search("向量", [public.version_id])
            if action == "cancel":
                assert hits[0].channel == "hybrid"
            elif action == "consent":
                assert hits[0].channel == "fts"
            else:
                assert not hits
            index.configure(EmbeddingConfig(mode="local"))
            assert index.active() == local_id
        finally:
            store.db.close()

    asyncio.run(exercise())
