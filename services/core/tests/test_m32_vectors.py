"""合成向量负载、事件循环响应和权限即时失效。"""

import asyncio
import math
import time

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from shida_core.rag.embeddings import EmbeddingAdapter, Fingerprint
from shida_core.rag.parsers import ImportDocument


class Synthetic(EmbeddingAdapter):
    """固定单位查询，避开网络与本机模型。"""

    fingerprint = Fingerprint("local", "synthetic", "test", 512)

    async def embed(self, text: str, *, query: bool = False) -> list[float]:
        return [1.0] + [0.0] * 511


def test_matrix(client: TestClient) -> None:
    """HARD-04/05：实际全链路查询，等待工作线程期间同一循环必须能服务 HTTP。"""
    library = client.app.state.core.library
    retriever = library.retriever
    rng = np.random.default_rng(42)
    values = rng.normal(size=(5000, 512)).astype(np.float32)
    values /= np.linalg.norm(values, axis=1, keepdims=True)
    vector = np.arange(512, dtype=np.float32)
    vector /= np.linalg.norm(vector)
    expected = sorted(
        ((str(i), math.fsum(float(x) * float(y) for x, y in zip(row, vector)))
         for i, row in enumerate(values)), key=lambda item: -item[1],
    )[:24]

    async def exercise() -> None:
        index = library.index
        index.adapter = Synthetic()
        doc = await library.ingest(ImportDocument(text="无词法重叠"))
        single = await library.ingest(ImportDocument(text="独立版本"))
        with library.store.transaction() as db:
            db.execute(
                "INSERT INTO index_generations VALUES('g',?,?,?,?,?,?,'ready','t')",
                index.adapter.fingerprint.key(),
            )
            db.executemany(
                "INSERT INTO chunks VALUES(?,?,?,'',NULL,'例',0,1,?)",
                ((str(i), single.version_id if str(i) == expected[0][0] else doc.version_id,
                  i + 1, str(i)) for i in range(5000)),
            )
            db.executemany(
                "INSERT INTO index_members VALUES('g',?,?)",
                ((str(i), row.tobytes()) for i, row in enumerate(values)),
            )
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=client.app),
            base_url="http://testserver", headers=client.headers,
        ) as conn:
            # 从提交冷查询起计时，包含主线程取成员和冷加载开销，不暂停计算线程。
            start = time.perf_counter()
            search = asyncio.create_task(retriever.search("query", [doc.version_id]))
            await asyncio.sleep(0)
            assert not search.done()
            response = await conn.get("/v1/runtime")
            elapsed = time.perf_counter() - start
            assert response.status_code == 200 and elapsed < 0.05
            assert await search
        matrix = retriever._cache[("g", "local")]
        assert matrix.values.shape == (5000, 512) and matrix.values.dtype == np.float32
        result = matrix.top({doc.version_id, single.version_id}, vector.tolist())
        assert [k for k, _ in result] == [k for k, _ in expected]
        assert [v for _, v in result] == pytest.approx([v for _, v in expected], abs=1e-5)
        filtered = matrix.top({single.version_id}, vector.tolist())
        assert len(filtered) == 1 and filtered[0][0] == expected[0][0]
        assert await retriever.search("query", [doc.version_id])
        assert retriever._cache[("g", "local")] is matrix
        library.revoke(doc.document_id)
        assert not retriever._cache
        assert not await retriever.search("query", [doc.version_id])

    client.portal.call(exercise)
