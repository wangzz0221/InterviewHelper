"""验证真实全文负载下的调度、代次回收、连接生命周期和安装包来源。"""

import asyncio
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from statistics import median
from time import perf_counter
from zipfile import ZipFile

import httpx
import pytest
from fastapi.testclient import TestClient

from shida_core.rag import fts
from shida_core.rag.embeddings import EmbeddingAdapter, EmbeddingConfig, Fingerprint
from shida_core.rag.parsers import ImportDocument


class _Local(EmbeddingAdapter):
    """固定单位向量，隔离本地模型安装差异。"""

    fingerprint = Fingerprint("local", "synthetic", "perf", 512)

    async def embed(self, text: str, *, query: bool = False) -> list[float]:
        """建库与检索使用同一维度。"""
        return [1.0] + [0.0] * 511


def test_runtime(client: TestClient) -> None:
    """在全文查询开始时排队 HTTP 请求，将事件循环阻塞计入延迟。"""
    library = client.app.state.core.library
    query = "Redis 缓存一致性高并发问题怎么解决"

    async def exercise() -> None:
        library.index.adapter = _Local()
        doc = await library.ingest(ImportDocument(text="占位"))
        with library.store.transaction() as db:
            key = db.execute("SELECT chunk_id FROM chunks").fetchone()[0]
            db.execute("DELETE FROM chunks_fts WHERE chunk_id=?", (key,))
            db.execute("DELETE FROM outline_fts WHERE chunk_id=?", (key,))
            db.execute("DELETE FROM chunks WHERE chunk_id=?", (key,))
            db.executemany(
                "INSERT INTO chunks VALUES(?,?,?,'',NULL,?,0,?,?)",
                ((str(i), doc.version_id, i, query, len(query), str(i)) for i in range(5000)),
            )
            terms = fts.search_tokens(query)
            db.executemany("INSERT INTO chunks_fts VALUES(?,?)",
                           ((str(i), terms) for i in range(5000)))
        library.index.rebuild_index()
        await library.index.job
        assert library.index.status().indexed_chunk_count == 5000
        samples = []
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=client.app),
            base_url="http://testserver", headers=client.headers,
        ) as conn:
            async def probe(start: float) -> None:
                response = await conn.get("/v1/runtime")
                samples.append((perf_counter() - start) * 1000)
                assert response.status_code == 200

            def trace(sql: str) -> None:
                if sql.startswith("SELECT c.chunk_id,-bm25(chunks_fts)"):
                    pending.append(asyncio.create_task(probe(perf_counter())))

            for _ in range(20):
                pending: list[asyncio.Task[None]] = []
                db.set_trace_callback(trace)
                try:
                    hits = await library.retriever.search(query, [doc.version_id])
                finally:
                    db.set_trace_callback(None)
                assert hits and hits[0].channel == "hybrid"
                assert len(pending) == 1
                await pending[0]
        middle, p95 = median(samples), sorted(samples)[18]
        print(f"HARD-04 中位数 {middle:.3f} ms，P95 {p95:.3f} ms")
        assert middle <= 50 and p95 <= 50

    client.portal.call(exercise)


def test_generations(client: TestClient) -> None:
    """在首批提交后取消，上一代仍可用，旧代仅留状态。"""
    library = client.app.state.core.library

    async def exercise() -> None:
        index = library.index
        index.adapter = _Local()
        doc = await library.ingest(ImportDocument(text="缓存"))
        with library.store.transaction() as db:
            db.executemany(
                "INSERT INTO chunks VALUES(?,?,?,'',NULL,'缓存',0,2,?)",
                ((str(i), doc.version_id, i, str(i)) for i in range(1, 70)),
            )
            db.executemany("INSERT INTO chunk_context VALUES(?,?,'问题','缓存')",
                           ((str(i), str(i)) for i in range(1, 70)))
        old = index.rebuild_index()
        await index.job
        ready = index.rebuild_index()
        await index.job
        cancelled = index.rebuild_index()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert db.execute("SELECT count(*) FROM question_vectors WHERE generation_id=?",
                          (cancelled,)).fetchone()[0] > 0
        index.cancel_rebuild()
        await index.job
        assert index.active() == ready
        assert dict(db.execute("SELECT generation_id,status FROM index_generations")) == {
            old: "superseded", ready: "ready", cancelled: "cancelled",
        }
        for sql in ("SELECT DISTINCT generation_id FROM index_members",
                    "SELECT DISTINCT generation_id FROM question_vectors"):
            assert [row[0] for row in db.execute(sql)] == [ready]
        assert not await library.retriever.search("缓存", [])
        library.revoke(doc.document_id)
        assert not await library.retriever.search("缓存", [doc.version_id])

    client.portal.call(exercise)


def test_pool(client: TestClient) -> None:
    """验证复用、同步替换、异步替换和退出回收。"""
    index = client.app.state.core.library.index
    config = EmbeddingConfig(mode="cloud", base_url="https://example.invalid",
                             model="test", api_key="temporary")

    def reply(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"data": [{"embedding": [1, 0]}]})

    async def exercise() -> None:
        index.configure(config)
        for step in range(3):
            cloud = index.cloud
            assert cloud and cloud._client is None
            cloud.transport = httpx.MockTransport(reply)
            await cloud.embed_batch(["甲"])
            pool = cloud._client
            await cloud.embed_batch(["乙"])
            assert pool is cloud._client and not pool.is_closed
            if step == 0:
                index.configure(config)
                with pytest.raises(RuntimeError):
                    await cloud.embed_batch(["丙"])
                await index.aclose()
                index.configure(config)
            elif step == 1:
                await index.configure_async(config)
            else:
                await cloud.aclose()
            assert pool.is_closed

    client.portal.call(exercise)


def test_staging(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """在模拟编译器内核对实际输入字节及临时目录生命周期。"""
    spec = spec_from_file_location("installer", Path(__file__).parents[3] / "packaging/windows/build.py")
    assert spec and spec.loader
    build = module_from_spec(spec)
    spec.loader.exec_module(build)
    build.SOURCE = tmp_path / "app.zip"
    build.OUTPUT = tmp_path / "setup.exe"
    build.TEMP = tmp_path / ".smoke"
    (tmp_path / "app").mkdir()
    (tmp_path / "app/main.exe").write_bytes(b"external")

    def compile_stub(args: list[str], check: bool) -> None:
        lines = (build.TEMP / "install-files.nsh").read_text(encoding="utf-8-sig").splitlines()
        source = Path(next(line for line in lines if line.startswith("File ")).split('"')[1])
        assert source.is_relative_to(build.TEMP) and source.read_bytes() == b"verified"
        build.OUTPUT.write_bytes(b"setup")

    monkeypatch.setattr(build.subprocess, "run", compile_stub)
    for bad in ("", "../evil", "/absolute", "app/$x", "app/*", "app/?", 'app/"', "app/../x"):
        with ZipFile(build.SOURCE, "w") as archive:
            archive.writestr("app/main.exe", b"verified")
            if bad:
                archive.writestr(bad, b"x")
        build.SOURCE.with_suffix(".zip.sha256").write_text(build.digest(build.SOURCE))
        if bad:
            with pytest.raises(ValueError):
                build.build("compiler")
        else:
            build.build("compiler")
            assert build.OUTPUT.exists()
        assert not list(build.TEMP.glob("staging-*"))
