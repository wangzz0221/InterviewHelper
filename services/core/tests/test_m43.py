"""M4.3 验证批量删除的事务边界，以及岗位模型回复的兼容性和失败保护。"""

import json

import httpx
import pytest
import test_m4_visual
from conftest import send, snapshot
from fastapi.testclient import TestClient
from m3_support import DONE, Chunks, answer, frame, install
from test_m3_detector_translation import emit

HISTORY = "/v1/history/delete"
ANALYZE = {"useLlm": True, "includeSource": True}
calls = test_m4_visual.calls


def test_delete_batch(client: TestClient, calls: list[dict]) -> None:
    """模拟完整回答、视觉、字幕修订与追问。共享资源和未选中的历史必须独立存活。"""
    install(client)
    doc = client.post("/v1/library/documents", json={"text": "Redis 项目证据"}).json()
    package = client.post("/v1/packages", json={
        "documentVersionIds": [doc["versionId"]], "defaultTriggerMode": "manual"
    }).json()
    config = {"packageId": package["packageId"]}
    sid = send(client, "Session.Start", payload=config, commandId="old-start")["sessionId"]
    line = emit(client, sid, "Redis 原句")
    send(client, "Transcript.Correct", sid, {
        "segmentId": line, "expectedRevision": 1, "text": "Redis 修订",
    })
    task = send(client, "Question.Ask", sid, {
        "text": "Redis 项目", "segmentIds": [line],
    })["result"]
    assert answer(client, sid)["citations"]
    send(client, "Question.Ask", sid, {
        "text": "为什么？", "parentQuestionId": task["questionId"],
    })
    answer(client, sid)
    test_m4_visual.grant(client, sid)
    submitted = client.post(test_m4_visual.POST, json=test_m4_visual.batch(sid))
    assert submitted.status_code == 200
    assert answer(client, sid)["status"] == "completed" and calls
    send(client, "Session.End", sid)
    stopped = send(client, "Session.Start")["sessionId"]
    send(client, "Session.EmergencyStop", stopped)
    kept = send(client, "Session.Start", payload=config)["sessionId"]
    send(client, "Session.End", kept)
    old = snapshot(client, kept)
    removed = client.post(HISTORY, json={"sessionIds": [sid, stopped, sid]})
    assert removed.json() == {"deleted": 2}
    assert [row["sessionId"] for row in client.get("/v1/sessions").json()] == [kept]
    assert snapshot(client, kept) == old
    assert client.get("/v1/packages/" + package["packageId"]).json() == package
    assert client.get("/v1/library/documents/" + doc["documentId"]).json()["chunks"]
    assert client.get(f"/v1/sessions/{sid}/snapshot").status_code == 404
    assert client.get("/v1/commands/old-start").status_code == 404
    assert client.get("/v1/commands/cmd").status_code == 404
    send(client, "Session.Start", payload=config, commandId="old-start", status=409)
    core = client.app.state.core

    def audit() -> None:
        """检查关联表和回执，没有外键孤儿或残留正文。"""
        db = core.store.db
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        for table in ("capture_submissions", "questions", "answer_versions", "answer_tasks",
                      "segment_revisions", "question_segments", "segments", "evidence_uses",
                      "session_grants"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()
        assert not db.execute(
            "SELECT 1 FROM command_receipts WHERE json_extract(receipt, '$.sessionId') IN (?,?)",
            (sid, stopped),
        ).fetchone()

    client.portal.call(audit)


def test_delete_rejects_whole_batch(client: TestClient, sid: str) -> None:
    """无效标识或正在进行的场次使整个事务失败，不能只删掉前半批。"""
    send(client, "Session.End", sid)
    active = send(client, "Session.Start")["sessionId"]
    for ids, status in (([], 400), ([sid, "unknown"], 409), ([sid, active], 409),
                        ([sid, 1], 400), ([sid, "x'OR'1"], 409)):
        assert client.post(HISTORY, json={"sessionIds": ids}).status_code == status
        assert snapshot(client, sid)["status"] == "ended"
        assert snapshot(client, active)["status"] == "active"


def test_deletion_rolls_back_on_storage_failure(client: TestClient, sid: str) -> None:
    """在最后一次删除制造失败，已经清理的外键子表和回执必须全部恢复。"""
    send(client, "Question.Ask", sid, {"text": "回滚测试", "mock": None}, commandId="keep")
    send(client, "Session.End", sid)
    before = snapshot(client, sid)
    receipt = client.get("/v1/commands/keep").json()
    core = client.app.state.core

    def fail_delete() -> None:
        """触发器仅存在于当前测试的独立临时连接。"""
        core.store.db.execute(
            "CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON sessions "
            "BEGIN SELECT RAISE(ABORT, 'mock storage failure'); END"
        )

    client.portal.call(fail_delete)
    assert client.post(HISTORY, json={"sessionIds": [sid]}).status_code == 500
    assert snapshot(client, sid) == before
    assert client.get("/v1/commands/keep").json() == receipt


@pytest.mark.parametrize("wrapped", [True, False])
def test_fenced_analysis(client: TestClient, wrapped: bool) -> None:
    """围栏、数组及混入的坏条目不遮挡有效结果，模型不得自行认定本人经历。"""
    items = [None, {"requirement": "熟悉 Redis", "question": "如何防止缓存穿透？",
                    "referenceAnswer": "可讨论布隆过滤器", "judgment": "direct"}]
    body = ("以下是结果\n```json\n" + json.dumps({"items": items}) + "\n```") if wrapped else json.dumps(items)
    requests = install(client, lambda _: httpx.Response(200, stream=Chunks(frame(body), DONE)))
    item = client.post("/v1/packages", json={"rawJd": "熟悉 Redis"}).json()
    path = "/v1/packages/" + item["packageId"] + "/analyze"
    result = client.post(path, json=ANALYZE).json()
    assert result["analysisSource"] == "ai" and len(requests) == 1
    assert result["matrix"][0]["judgment"] == "gap"
    assert len(result["matrix"]) == len(result["predictedQuestions"]) == 1
    assert result["matrix"][0]["followUps"] == [items[1]["question"]]
    assert "布隆过滤器" in result["predictedQuestions"][0]["referenceAnswer"]


@pytest.mark.parametrize(("status", "message"), [
    (401, "鉴权"), (429, "限流"), (503, "不可用"), (200, "结构化"),
])
def test_analysis_failure_keeps_old_result(
    client: TestClient, status: int, message: str
) -> None:
    """网络和内容失败分别提示，不泄露服务商原文，也不覆盖既有矩阵或再次计费。"""
    requests = install(client, lambda _: httpx.Response(
        status, stream=Chunks(frame("敏感原文"), DONE)
    ))
    item = client.post("/v1/packages", json={"rawJd": "熟悉 Redis"}).json()
    path = "/v1/packages/" + item["packageId"]
    prior = client.post(path + "/analyze").json()
    result = client.post(path + "/analyze", json=ANALYZE).json()
    assert result["analysisSource"] == "failed" and message in result["analysisError"]
    assert "敏感原文" not in str(result) and len(requests) == 1
    assert client.get(path).json() == prior
