"""检查点、订阅追赶、真实进程退出与旧库迁移。"""

import asyncio
import math
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest
from conftest import send, snapshot
from m3_support import Chunks, frame
from fastapi.testclient import TestClient

from shida_core import models as m
from shida_core.providers.openai_llm import LlmConfig
from shida_core.providers.registry import Capability
from shida_core.sessions.coordinator import SessionCoordinator
from shida_core.storage import db


def register(client: TestClient, sid: str) -> m.TaskInfo:
    """模拟外部帧源，不启动网络。"""
    result = send(client, "Question.Ask", sid, {"text": "测试", "mock": None})
    return m.TaskInfo.model_validate(result["result"])


def test_thousand(client: TestClient, sid: str) -> None:
    """HARD-01：计数实际写事务而非只统计检查点函数调用。"""
    core = client.app.state.core
    task = register(client, sid)

    def exercise() -> None:
        statements = []
        conn = core.store.db
        conn.set_trace_callback(statements.append)
        start = time.monotonic()
        for i in range(1000):
            frame = task.model_copy(update={"delta_seq": i})
            assert core.publish(core.epoch, sid, frame, str(i % 10))
        task.delta_seq = 1000
        assert core.publish(core.epoch, sid, task, None)
        elapsed = time.monotonic() - start
        conn.set_trace_callback(None)
        assert statements.count("BEGIN IMMEDIATE") <= math.ceil(elapsed / 0.3) + 6
        assert not conn.execute(
            "SELECT 1 FROM session_events WHERE type='Answer.Delta'"
        ).fetchone()
        assert not core.live.running

    client.portal.call(exercise)
    snap = snapshot(client, sid)
    assert snap["committedSeq"] == 3
    assert snap["questions"][0]["versions"][0]["answers"][0]["sourceText"] == "0123456789" * 100


def test_catch_up(client: TestClient, sid: str) -> None:
    """HARD-02：跨检查点的慢端、握手时已有正文的重连端都只收到缺少的文字。"""
    core = client.app.state.core
    task = register(client, sid)

    def push(text: str | None) -> None:
        assert client.portal.call(core.publish, core.epoch, sid, task, text)
        task.delta_seq += 1

    push("前")
    slow = client.portal.call(core.events, sid, 2, core.epoch)
    push("中" * 200)
    push("末")
    prefix = snapshot(client, sid)["questions"][0]["versions"][0]["answers"][0]
    with client.websocket_connect(f"/v1/events?sessionId={sid}&afterSeq=2") as ws:
        push("尾")
        frame = ws.receive_json()["payload"]
        assert frame["fromSeq"] == frame["deltaSeq"] == 4
        push(None)
        assert ws.receive_json()["type"] == "Answer.Finished"
    merged = client.portal.call(anext, slow).root.payload
    assert merged.from_seq == 2 and merged.delta_seq == 4
    final = snapshot(client, sid)["questions"][0]["versions"][0]["answers"][0]
    assert "前" + merged.delta == prefix["sourceText"] + frame["delta"] == final["sourceText"]
    client.portal.call(slow.aclose)


def test_timer(client: TestClient, sid: str) -> None:
    """无下一帧的停顿也不能无限期推迟刷盘。"""
    core = client.app.state.core
    task = register(client, sid)
    client.portal.call(core.publish, core.epoch, sid, task, "停")
    client.portal.call(asyncio.sleep, 0.4)
    assert client.portal.call(lambda: core.store.db.execute(
        "SELECT source_text FROM answer_versions"
    ).fetchone()[0]) == "停"


async def _crash(directory: Path) -> None:
    """在真实调度路径暂停网络，首个检查点后立即强退，不走资源回收。"""
    core = SessionCoordinator(directory)
    sid = core.execute(m.SetupCommand(
        type="Session.Start", command_id="start", payload=m.SessionConfig()
    )).session_id
    await core.providers.configure(Capability.CHAT, LlmConfig(api_key="synthetic-test"))
    sent = 0

    def respond(request: httpx.Request) -> httpx.Response:
        """首请求卡在响应首字，第二个在检查点后再送一片。"""
        nonlocal sent
        sent += 1
        parts = [] if sent == 1 else [frame("甲" * 200), frame("乙")]
        return httpx.Response(200, stream=Chunks(*parts, 60.0))

    core.llm.transport = httpx.MockTransport(respond)
    for stage in ("sending", "streaming", "queued", "none"):
        payload = m.AskPayload(text=stage, mock=None) if stage == "none" else m.AskPayload(text=stage)
        task = core.execute(m.AskCommand(
            command_id=stage, type="Question.Ask", session_id=sid, payload=payload,
        )).result
        if stage in ("sending", "streaming"):
            await asyncio.sleep(0)
        actual = core.store.db.execute(
            "SELECT outbound_stage FROM answer_tasks WHERE task_id=?", (task.task_id,)
        ).fetchone()[0]
        assert actual == stage
    assert sent == 2
    os._exit(17)


def test_crash(tmp_path: Path) -> None:
    """HARD-03：进程未走 close，恢复不得补发。"""
    child = subprocess.run(
        [sys.executable, "-m", "test_m32_live", str(tmp_path)],
        env={**os.environ, "PYTHONPATH": str(Path(__file__).parent)},
        timeout=15, check=False,
    )
    assert child.returncode == 17
    core = SessionCoordinator(tmp_path)
    try:
        answers = [q.versions[0].answers[0] for q in core.snapshot(
            core.store.sessions()[0].session_id
        ).questions]
        assert all(a.status == "interrupted" for a in answers)
        unknown = "外发结果未知，可能已产生费用"
        unsent = "服务重启，请求未发出"
        assert [a.error_message for a in answers] == [unknown, unknown, unsent, unsent]
        assert answers[1].source_text == "甲" * 200
        assert not core.scheduler._jobs
    finally:
        asyncio.run(core.close())


def test_grant(tmp_path: Path) -> None:
    """HARD-07：只认本场本代次，撤销后新版本不能复用旧版本。"""
    core = SessionCoordinator(tmp_path)
    sid = core.execute(m.SetupCommand(
        type="Session.Start", command_id="s", payload=m.SessionConfig()
    )).session_id
    cap = "vision_cloud"
    for i, enabled in enumerate((True, False, True)):
        cmd = m.GrantCommand(command_id=str(i), type="Session.SetGrant", session_id=sid,
                             payload=m.GrantPayload(capability=cap, enabled=enabled))
        result = core.execute(cmd)
        assert core.execute(cmd) == result
        assert core.snapshot(sid).grants == ([result.result] if enabled else [])
        assert core.store.grant_active(sid, cap, core.epoch) == (1, None, 2)[i]
        assert core.store.grant_active(sid, cap, "other") is None
    asyncio.run(core.close())
    core = SessionCoordinator(tmp_path)
    assert not core.snapshot(sid).grants
    assert core.store.grant_active(sid, cap, core.epoch) is None
    asyncio.run(core.close())


@pytest.mark.parametrize("version", [1, 2, 3])
def test_legacy(tmp_path: Path, version: int) -> None:
    """HARD-09：逐版构造没有 fromSeq 的持久事件，验证旧题、原文和游标。"""
    conn = sqlite3.connect(tmp_path / "shida.sqlite")
    conn.executescript(db._SCHEMA_V1)
    if version >= 2:
        conn.executescript(db._MIGRATE_V2)
    if version == 3:
        conn.executescript(db._MIGRATE_V3)
        conn.execute("INSERT INTO schema_migrations(version) VALUES(3)")
    conn.execute("INSERT INTO sessions(session_id,scenario,status,started_at) VALUES('s','general','ended','t')")
    conn.execute("INSERT INTO questions(question_id,session_id) VALUES('q','s')")
    conn.execute("INSERT INTO question_versions VALUES('v','q',1,'题')")
    conn.execute(
        "INSERT INTO answer_versions(answer_version_id,question_version_id,attempt,"
        "content_format,status,source_text,delta_seq) VALUES('a','v',1,'auto','completed','原',1)"
    )
    conn.execute("INSERT INTO answer_tasks VALUES('t','a','completed')")
    db.append_event(conn, "old", "s", "Answer.Delta", dict(
        questionId="q", questionVersionId="v", questionRevision=1, answerVersionId="a",
        taskId="t", attempt=1, deltaSeq=1, status="running", contentFormat="auto", delta="原",
    ))
    conn.commit()
    conn.close()
    store = db.SQLiteWriter(tmp_path, "new")
    try:
        assert [r[0] for r in store.db.execute(
            "SELECT version FROM schema_migrations ORDER BY version"
        )] == [1, 2, 3, 4, 5, 6]
        snap = store.snapshot("s", "new")
        assert snap.committed_seq == 1 and not snap.grants
        question = snap.questions[0].versions[0]
        assert question.text == "题" and question.answers[0].source_text == "原"
        event = store.replay("s", 0, "old")[0].wire()
        assert event["committedSeq"] == event["payload"]["fromSeq"] == 1
        assert store.db.execute("SELECT outbound_stage FROM answer_tasks").fetchone()[0] == "done"
    finally:
        store.db.close()


if __name__ == "__main__":
    asyncio.run(_crash(Path(sys.argv[1])))
