"""M4.4 以临时原件和模拟 HTTP 响应验证保真、权限和可回滚的结构变更。"""

import asyncio
import hashlib
import json
import sqlite3
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from conftest import send, snapshot
from m3_support import DONE, LLM, Chunks, frame, install, wait
from test_m3_library import DOCS, SEARCH, ingest
from test_m3_vectors import DeterministicTestEmbedding

from shida_core.prompts.layers import evidence_text
from shida_core.rag.chunker import chunk_view
from shida_core.rag.embeddings import EmbeddingConfig
from shida_core.rag.library import Library
from shida_core.rag.parsers import ImportDocument, Parsed
from shida_core.rag.structure import local_view
from shida_core.storage.db import SQLiteWriter
from shida_core.storage import db as schema


def _start(client: TestClient, doc: dict, ai: bool = True, key: str = "work") -> str:
    """只允许向实际展示过的模型槽提交本份资料。"""
    status = client.get(LLM).json()
    path = f"{DOCS}/{doc['documentId']}/structure"
    data = {"commandId": key, "versionId": doc["versionId"], "revision": doc["structureRevision"],
            "useAi": ai, "baseUrl": status["baseUrl"], "model": status["model"]}
    response = client.post(path, json=data)
    assert response.status_code == 200, response.text
    assert client.post(path, json=data).status_code == 200
    assert client.post(path, json={**data, "useAi": not ai}).status_code == 409
    return f"{path}/{key}"


def _ready(client: TestClient, path: str) -> dict:
    """不依赖线程调度轮次，等待处理或应用完成。"""
    def read() -> dict:
        state = client.post(path + "/status").json()
        return state if state["status"] not in ("working", "applying") else {}
    return wait(read)


def test_structure_and_scope(client: TestClient) -> None:
    """章节命中带真实正文，问答、空行、代码中的井号和表格分别保留。"""
    source = ("# Redis\r\n## 缓存\r\n问：缓存穿透怎么处理？\r\n答：布隆过滤器。\r\n\r\n"
              "问：缓存雪崩怎么处理？\r\n答：错开过期时间。\r\n"
              "### 实验\r\n| 版本 | Recall@5 |\r\n| --- | --- |\r\n| v2 | 89% |\r\n"
              "\x60\x60\x60python\r\n# 保持注释\r\n\x60\x60\x60\r\n")
    doc = ingest(client, source, docKind="qa")
    assert doc["questionCount"] == 2 and doc["pointCount"] == 4
    detail = client.get(DOCS + "/" + doc["documentId"]).json()
    assert detail["reading"]["source"] == source
    first, second, table, code = detail["chunks"]
    assert "布隆过滤器" in first["text"] and "雪崩" not in first["text"]
    assert "错开" in second["text"] and "穿透" not in second["text"]
    assert "89%" in table["text"] and "# 保持注释" in code["text"]
    assert table["titlePath"] == code["titlePath"] == "Redis / 缓存 / 实验"
    for chunk in detail["chunks"]:
        assert chunk["text"] == source[chunk["charStart"]:chunk["charEnd"]]
    search = {"query": "Recall@5", "documentVersionIds": [doc["versionId"]]}
    single = client.post(SEARCH, json={**search, "query": "缓存穿透怎么处理？"}).json()
    assert len(single) == 1 and "雪崩" not in single[0]["snippet"]
    both = client.post(SEARCH, json={**search, "query": "缓存穿透和缓存雪崩的区别"}).json()
    assert len(both) == 2
    assert "89%" in client.post(SEARCH, json=search).json()[0]["snippet"]
    assert client.post(SEARCH, json={**search, "query": "电脑电池损耗"}).json() == []
    assert client.post(SEARCH, json={**search, "documentVersionIds": []}).json() == []
    assert "89%" in client.post(SEARCH, json={**search, "query": "实验"}).json()[0]["snippet"]


def test_auto_kind_never_claims_experience(client: TestClient) -> None:
    """教程和项目示例的第一人称不应被分类为本人的履历事实。"""
    assert ingest(client, "项目经历\n我负责检索服务", docKind="auto")["docKind"] == "knowledge"
    assert ingest(client, "## 1.缓存原理\n答：示例", docKind="auto")["docKind"] == "qa"


def test_long_answer_keeps_parent_and_pages() -> None:
    """跨页问答沿用上一页的问题，页码与字符偏移仍可溯源。"""
    text = "## 存储\n问：如何设计缓存？\n" + "先设计容量。" * 110
    view = local_view(Parsed(b"", [(1, text), (2, "再设计淘汰策略。\n\n问：什么是锁？\n答：互斥。")]))
    rows = list(chunk_view(view, len))
    assert len(rows) >= 4
    assert len({row.point for row in rows[:-1]}) == 1
    assert "如何设计缓存" in rows[-2].title_path and rows[-2].page_number == 2
    assert rows[-1].point != rows[0].point
    assert all(len(c.text) <= 480 for c in rows)
    assert all(view.source[c.char_start:c.char_end] == c.text for c in rows)


def test_ai_preview_then_commit(client: TestClient) -> None:
    """整理只改变结构，应用前全文、原件与绑定不变。恢复本地结构不重复调用云服务。"""
    source = "缓存小记\r\n\r\n穿透处理\r\n布隆过滤器🪴 99.8%  \r\n"
    requests = install(client, lambda _: httpx.Response(
        200, stream=Chunks(frame("# 缓存小记\n\n> 穿透处理\n\n布隆过滤器🪴 99.8%"), DONE)))
    doc = ingest(client, source)
    path = DOCS + "/" + doc["documentId"]
    old = client.get(path).json()
    package = client.post("/v1/packages", json={"documentVersionIds": [doc["versionId"]]}).json()
    assert not requests
    job = _start(client, doc)
    result = _ready(client, job)
    assert result["status"] == "preview" and len(requests) == 1
    assert result["view"]["source"] == source
    assert result["view"]["digest"] == hashlib.sha256(source.encode()).hexdigest()
    assert result["view"]["nodes"][2]["parent"] == 1
    assert old == client.get(path).json()
    assert client.post(job + "/apply").status_code == 200
    assert _ready(client, job)["status"] == "done"
    assert client.post(job + "/apply").json()["status"] == "done"
    changed = client.get(path).json()
    assert changed["reading"] == result["view"]
    assert changed["versionId"] == doc["versionId"] and changed["structureRevision"] == 2
    assert changed["questionCount"] == 1 and changed["cloudConsent"] is False
    hits = client.post(SEARCH, json={"query": "穿透处理", "packageId": package["packageId"]}).json()
    assert "99.8%" in hits[0]["snippet"] and hits[0]["titlePath"] == "缓存小记 / 穿透处理"
    restore = _start(client, changed, False, "restore")
    assert _ready(client, restore)["view"]["mode"] == "local"
    client.post(restore + "/apply")
    assert _ready(client, restore)["status"] == "done"
    assert len(requests) == 1
    assert client.get(path).json()["reading"]["nodes"] == old["reading"]["nodes"]


@pytest.mark.parametrize("bad", [
    "# 问题\n改写后的答案", "原答案\n问题", "# 问题", "问题\n问题\n原答案",
    '[[0,"h1"]]', '[[0,"q"],[0,"p"]]', '[[1,"q"],[0,"p"]]', '[[0,"q"],[3,"p"]]',
    '[[0,"q"],[1,"p","改写成功"]]', '[[0,"q"],[1,"补充数据"]]', '[[false,"q"],[1,"p"]]',
    '[[0,"q"],[1,"table"]]', '模型返回了隐私正文',
])
def test_invalid_annotations_never_publish(client: TestClient, bad: str) -> None:
    """覆盖遗漏、重复、乱序、越界、正文注入、非法标签与错误响应脱敏。"""
    calls = install(client, lambda _: httpx.Response(200, stream=Chunks(frame(bad), DONE)))
    doc = ingest(client, "问题\n原答案")
    path = DOCS + "/" + doc["documentId"]
    original = client.get(path).json()
    job = _start(client, doc)
    state = _ready(client, job)
    assert state["status"] == "failed" and "view" not in state and bad not in str(state)
    assert client.post(job + "/apply").json()["status"] == "failed"
    assert client.get(path).json() == original and len(calls) == 1


@pytest.mark.parametrize("action", ["cancel", "revoke", "delete"])
def test_stop_waiting_batches(client: TestClient, action: str) -> None:
    """首批挂起时撤销，不能继续其余批次或从旧票据取回正文。"""
    requests = install(client, lambda _: httpx.Response(
        200, stream=Chunks(1.0, frame("[]"), DONE)))
    doc = ingest(client, "正文\n" * 1800)
    path = DOCS + "/" + doc["documentId"]
    job = _start(client, doc)
    wait(lambda: bool(requests))
    if action == "cancel":
        assert client.post(job + "/cancel").json()["status"] == "cancelled"
    elif action == "revoke":
        assert client.post(path + "/revoke").status_code == 200
        assert "reading" not in client.get(path).json()
    else:
        assert client.delete(path).status_code == 200
    assert client.post(job + "/status").status_code == 409 and len(requests) == 1


def test_dual_vector_cloud_cost_and_revoke(tmp_path: Path) -> None:
    """实际云向量传输层只接收已授权输入，问题与正文分开计费，单次查询只编码一次。"""
    async def exercise() -> None:
        store = SQLiteWriter(tmp_path, "e")
        lib = Library(store, tmp_path, DeterministicTestEmbedding())
        try:
            doc = await lib.ingest(ImportDocument(text="# 数据库\n问：Redis 快吗？\n答：内存访问。", cloud_consent=True))
            index = lib.index
            index.configure(EmbeddingConfig(mode="cloud", base_url="https://embedding.invalid/v1",
                                            model="demo", api_key="test-only"))
            sent = []

            async def transport(request: httpx.Request) -> httpx.Response:
                items = json.loads(request.content)["input"]
                sent.extend(items)
                return httpx.Response(200, json={"data": [
                    {"embedding": [1.0, 0.0] if x.startswith("问") or x == "性能" else [0.0, 1.0]}
                    for x in items]})

            index.cloud.transport = httpx.MockTransport(transport)
            preview = lib.preview_rebuild()
            assert preview["estimatedChunks"] == 2 and not sent
            index.rebuild_index(preview["previewId"])
            await index.job
            assert preview["estimatedChars"] == sum(map(len, sent))
            assert "数据库" in sent[0] and sent[1] == "问：Redis 快吗？"
            hits = await lib.retriever.search("性能", [doc.version_id])
            assert len(hits) == 1 and hits[0].channel == "vector" and len(sent) == 3
            assert "数据库" in evidence_text(hits)
            lib.consent(doc.document_id, False)
            assert not store.db.execute("SELECT 1 FROM question_vectors").fetchone()
            assert not await lib.retriever.search("性能", [doc.version_id]) and len(sent) == 3
        finally:
            store.db.close()
    asyncio.run(exercise())


def test_migrate_real_v5_and_reparse(tmp_path: Path) -> None:
    """用历史迁移脚本生成旧库，验证不触发建库，第一次手动重解析后保留版本身份。"""
    db = sqlite3.connect(tmp_path / "shida.sqlite")
    db.executescript(schema._SCHEMA_V1 + schema._MIGRATE_V2 + schema._MIGRATE_V3 +
                     "INSERT INTO schema_migrations(version) VALUES(3); COMMIT;" +
                     schema._MIGRATE_V4 + schema._MIGRATE_V5)
    raw = "问：缓存穿透？\n答：布隆过滤器。\n问：缓存击穿？\n答：互斥锁。".encode()
    digest = hashlib.sha256(raw).hexdigest()
    (tmp_path / "library").mkdir()
    (tmp_path / "library" / digest).write_bytes(raw)
    db.execute("INSERT INTO documents VALUES('d','旧资料','旧资料.md','qa',0,'t','t',0)")
    db.execute("INSERT INTO document_versions VALUES('v','d',?,?,'fts_ready',NULL)",
               (digest, len(raw.decode())))
    db.execute("INSERT INTO chunks VALUES('old','v',0,'',NULL,?,0,?,?)",
               (raw.decode(), len(raw.decode()), digest))
    db.execute("INSERT INTO chunks_fts VALUES('old','缓存')")
    db.commit()
    db.close()

    async def exercise() -> None:
        from shida_core.rag.organizer import OrganizeRequest

        store = SQLiteWriter(tmp_path, "test")
        try:
            library = Library(store, tmp_path, DeterministicTestEmbedding())
            assert library.get("d").structure_mode == "legacy"
            assert (await library.retriever.search("缓存", ["v"]))[0].chunk_id == "old"
            organizer = library.organizer
            organizer.start("d", OrganizeRequest(command_id="j", version_id="v", revision=0, use_ai=False))
            await organizer.jobs["d"].task
            assert organizer.act("d", "j", "status")["status"] == "preview"
            organizer.act("d", "j", "apply")
            await organizer.jobs["d"].task
            assert organizer.act("d", "j", "status")["status"] == "done"
            current = library.get("d")
            assert current.structure_revision == 1 and current.version_id == "v"
            assert current.question_count == 2 and current.parse_status == "hybrid_ready"
            assert store.db.execute("SELECT count(*) FROM question_vectors").fetchone()[0] == 2
            assert not store.db.execute("SELECT 1 FROM chunks_fts WHERE chunk_id='old'").fetchone()
            assert store.db.execute("PRAGMA foreign_key_check").fetchall() == []
        finally:
            store.db.close()
    asyncio.run(exercise())


def test_history_survives_reparse(client: TestClient) -> None:
    """查证据实际写入快照后再更换块标识，旧问答仍能定位原文。"""
    doc = ingest(client, "问：如何实现缓存？\n答：Redis")
    sid = send(client, "Session.Start", payload={"useAllDocuments": True})["sessionId"]
    task = send(client, "Question.Ask", sid, {"text": "缓存", "mock": None})["result"]
    core = client.app.state.core

    async def record() -> str:
        hits = await core.library.retriever.search("缓存", [doc["versionId"]])
        with core.store.transaction():
            core.store.record_evidence(task["answerVersionId"], hits)
        return hits[0].chunk_id

    old = client.portal.call(record)
    job = _start(client, doc, ai=False)
    assert _ready(client, job)["status"] == "preview"
    client.post(job + "/apply")
    assert _ready(client, job)["status"] == "done"
    new = client.get(DOCS + "/" + doc["documentId"]).json()["chunks"][0]
    assert new["chunkId"] != old
    saved = snapshot(client, sid)["questions"][0]["versions"][0]["answers"][0]["citations"][0]
    assert saved["chunkId"] == old and saved["snippet"] == new["text"] and not saved["revoked"]


def test_original_changed_during_preview(client: TestClient, tmp_path: Path) -> None:
    """模拟临时目录中损坏的原件，旧结构与全文均继续可用。"""
    text = "问：缓存？\n答：Redis。"
    doc = ingest(client, text)
    path = DOCS + "/" + doc["documentId"]
    previous = client.get(path).json()
    job = _start(client, doc, ai=False)
    assert _ready(client, job)["status"] == "preview"
    (tmp_path / "library" / hashlib.sha256(text.encode()).hexdigest()).write_bytes(b"changed")
    client.post(job + "/apply")
    assert _ready(client, job)["status"] == "failed"
    assert client.get(path).json() == previous
    assert client.post(SEARCH, json={"query": "Redis", "documentVersionIds": [doc["versionId"]]}).json()
