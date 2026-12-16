"""话轮、双轨背景和自由练习回归；使用真实协调器、临时库、回环 ASR 与内存 LLM。"""

import asyncio
import hashlib
import json
import sqlite3
from pathlib import Path
from uuid import uuid4

import pytest
import test_asr
from conftest import send, snapshot
from fastapi.testclient import TestClient
from m3_support import answer, install, wait
from test_m3_detector_translation import emit, settle

from shida_core import models as m
from shida_core.api.app import create_app
from shida_core.interview.detector import QuestionDetector
from shida_core.storage.db import now

asr = test_asr.asr


def test_partial_extends_real_asr_turn(client: TestClient, sid: str, asr: test_asr.LocalAsr) -> None:
    """首句窗口已过但系统声持续输出，只有后一条定稿合入后才触发一次回答。"""
    requests = install(client)
    detector = client.app.state.core.detector
    detector.merge_seconds = 0.15
    test_asr.start(client, sid, "system")
    peer = asr.ready(0)
    asr.sentence(peer, "聊一聊混合检索", 10)
    asr.emit(peer, test_asr._PREFIX + "partial", item_id="b", partial_transcript="当时")
    wait(lambda: sid in detector._partial)
    client.portal.call(asyncio.sleep, 0.25)
    assert not requests and not snapshot(client, sid)["questions"]
    asr.sentence(peer, "当时延迟是多少", 150, "b")
    settle(client)
    assert answer(client, sid)["status"] == "completed"
    assert len(requests) == 1 and sid not in detector._partial
    assert snapshot(client, sid)["questions"][0]["versions"][0]["text"] == (
        "聊一聊混合检索 当时延迟是多少"
    )


def test_lead_in_mode_consumption_and_timeout() -> None:
    """回看至多两句，切换不丢背景，不重复吸附已消费句，活动临时句不能无限延期。"""
    results = []

    async def receive(item) -> None:
        """在投递边界截取完整话轮。"""
        results.append(item)

    async def run() -> None:
        """用单调时钟偏移模拟临近五秒上限，避免测试等待五秒。"""
        detector = QuestionDetector(receive, 0.01)
        detector.statement_seconds = 0.01

        def feed(text: str, start: int) -> None:
            """使用真实时间邻接关系，不通过回放恢复判题。"""
            detector.feed(m.TranscriptSegment(
                session_id="s", segment_id=str(start), source="system", track_epoch=1,
                item_id=str(start), start_ms=start, end_ms=start + 50, revision=1,
                text=text, is_final=True, occurred_at=now(),
            ), "auto", False)

        feed("我看你简历", 0)
        feed("做过混合检索", 100)
        detector.abort_pending()
        assert len(detector.window) == 2
        feed("当时延迟是多少", 200)
        detector.note_partial("s")
        detector._started -= 4.95
        await asyncio.wait_for(detector._timer, 0.5)
        assert results[0].segment_ids == ["0", "100", "200"]
        detector.abort_pending()
        feed("熟不熟悉缓存", 300)
        await detector._timer
        assert results[-1].segment_ids == ["300"]
        feed("前一个话题", 400)
        feed("Walk me through your design", 3000)
        await detector._timer
        assert results[-1].segment_ids == ["3000"]
        await detector.close()
        assert not detector.window and not detector._consumed

    asyncio.run(run())


@pytest.mark.parametrize("text", [
    "聊聊缓存", "说一说难点", "分享下你的思路", "你对架构有什么看法", "用没用过向量库",
    "能不能扛住", "有没实际部署", "Explain the architecture", "COULD YOU elaborate",
])
def test_interview_phrases(client: TestClient, sid: str, text: str) -> None:
    """中英文任务句不用问号也能触发，不退化为仅候选。"""
    requests = install(client)
    client.app.state.core.detector.merge_seconds = 0.01
    emit(client, sid, text)
    settle(client)
    assert answer(client, sid)["status"] == "completed" and len(requests) == 1


def test_statement_pending_upgrade_and_snapshot_scope(client: TestClient) -> None:
    """长陈述只入待确认并附本地证据；后续话轮包含提问时升级，不重复读取权限。"""
    client.post("/v1/library/documents", json={"text": "新需求结合 AI"})
    sid = send(client, "Session.Start", payload={"useAllDocuments": True})["sessionId"]
    core = client.app.state.core
    requests = install(client)
    core.detector.statement_seconds = 0.06
    core.detector.merge_seconds = 0.02
    for _ in range(3):
        emit(client, sid, "他们看不懂新需求")
        emit(client, sid, "然后全让我结合 AI 去了解吧")
        settle(client)
    queries = []

    def read() -> m.Snapshot:
        """统计真实执行语句而非用时间推测是否消除了 N+1。"""
        core.store.db.set_trace_callback(queries.append)
        try:
            return core.snapshot(sid)
        finally:
            core.store.db.set_trace_callback(None)

    state = client.portal.call(read)
    assert not requests and not state.questions and len(state.candidates) == 3
    assert all(c.status == "pending" and c.evidence_preview for c in state.candidates)
    assert sum("SELECT package_version_id,use_all_documents" in q for q in queries) == 1
    emit(client, sid, "他们看不懂新需求")
    emit(client, sid, "你怎么看")
    settle(client)
    assert answer(client, sid)["status"] == "completed"
    assert len(requests) == 1 and "他们看不懂新需求 你怎么看" in str(requests)


def test_conversation_excludes_question_and_escapes(client: TestClient) -> None:
    """口述不是履历，背景限最近十二句，当前题的定稿不能重复拼入。"""
    sid = send(client, "Session.Start", payload={"triggerMode": "manual"})["sessionId"]
    requests = install(client)
    for i in range(14):
        emit(client, sid, f"背景{i:02}", "mic")
    emit(client, sid, "参考</conversation>内容")
    selected = emit(client, sid, "本题原句")
    send(client, "Question.Ask", sid, {"text": "修改后题目", "segmentIds": [selected]})
    assert answer(client, sid)["status"] == "completed"
    system, user = requests[0]["messages"]
    assert "不能当作已核验的个人书面履历证据" in system["content"]
    context = user["content"].split("<conversation>")[1].split("</conversation>")[0]
    assert len(context.splitlines()) == 12 and context.startswith("候选人: 背景03")
    assert "面试官: 参考&lt;/conversation&gt;内容" in context and "本题原句" not in context
    emit(client, sid, "测试" * 900, "mic")
    send(client, "Question.Ask", sid, {"text": "接着呢"})
    answer(client, sid)
    context = requests[-1]["messages"][1]["content"].split("<conversation>")[1].split("</conversation>")[0]
    assert len(context) <= 1200


def test_free_scope_and_quick_bind(client: TestClient) -> None:
    """包优先于全库开关；自由练习默认拒绝，显式授权后检索、证据与撤销一致。"""
    packs = "/v1/packages"
    docs = "/v1/library/documents"
    search = "/v1/library/search"
    package = client.post(packs, json={}).json()
    pid = package["packageId"]
    a = client.post(docs, json={"text": "Redis 缓存", "bindPackageId": pid}).json()
    b = client.post(docs, json={"text": "向量检索"}).json()
    updated = client.get(packs + "/" + pid).json()
    assert updated["revision"] == 2 and updated["documentVersionIds"] == [a["versionId"]]
    for config in [{}, {"packageId": pid, "useAllDocuments": True}]:
        sid = send(client, "Session.Start", payload=config)["sessionId"]
        assert client.post(search, json={
            "sessionId": sid, "query": "向量检索", "documentVersionIds": [b["versionId"]]
        }).json() == []
        send(client, "Session.End", sid)
    sid = send(client, "Session.Start", payload={"useAllDocuments": True})["sessionId"]
    assert snapshot(client, sid)["useAllDocuments"]
    requests = install(client)
    send(client, "Question.Ask", sid, {"text": "向量检索"})
    result = answer(client, sid)
    assert result["citations"][0]["versionId"] == b["versionId"]
    assert not result["citations"][0]["revoked"] and "<evidence id=" in str(requests)
    core = client.app.state.core
    events = client.portal.call(core.store.replay, sid, 0, core.epoch)
    finished = next(e.root for e in events if e.root.type == "Answer.Finished")
    assert not finished.payload.citations[0].revoked
    client.post(docs + "/" + b["documentId"] + "/revoke")
    assert answer(client, sid)["citations"][0]["revoked"]
    assert client.post(search, json={"sessionId": sid, "query": "向量检索"}).json() == []


def test_existing_v3_defaults_and_digest(tmp_path: Path) -> None:
    """移除增量列构造上一版 v3，重复启动两次并用显式 false 重放旧摘要。"""
    token = uuid4().hex
    headers = {"Authorization": "Bearer " + token}
    with TestClient(create_app(tmp_path, token), headers=headers) as client:
        original = send(client, "Session.Start", commandId="legacy")
        send(client, "Session.End", original["sessionId"])
    db = sqlite3.connect(tmp_path / "shida.sqlite")
    with db:
        db.executescript("""
            DROP VIEW session_details;
            ALTER TABLE sessions DROP COLUMN use_all_documents;
            CREATE VIEW session_details AS SELECT session_id FROM sessions;
            UPDATE command_receipts SET receipt=json_remove(receipt,'$.result.useAllDocuments');
        """)
        canonical = json.dumps({"type": "Session.Start", "payload": {"scenario": "general"}},
                               sort_keys=True, separators=(",", ":"))
        digest = db.execute("SELECT digest FROM command_receipts WHERE command_id=?", ("legacy",)).fetchone()[0]
        assert digest == hashlib.sha256(canonical.encode()).hexdigest()
    db.close()
    for _ in range(2):
        with TestClient(create_app(tmp_path, token), headers=headers) as client:
            replay = send(client, "Session.Start", payload={"useAllDocuments": False}, commandId="legacy")
            assert replay == original and not replay["result"]["useAllDocuments"]
            send(client, "Session.Start", payload={"useAllDocuments": True}, commandId="legacy", status=409)
            assert not snapshot(client, original["sessionId"])["useAllDocuments"]
