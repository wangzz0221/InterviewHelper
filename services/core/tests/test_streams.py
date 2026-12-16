"""问题版本、终态保护、事务一致性与断线恢复。"""

import sqlite3

import pytest
from conftest import send, snapshot
from fastapi.testclient import TestClient

from shida_core import models as m
from shida_core.sessions.coordinator import SessionCoordinator


def test_revision_and_retry(client: TestClient, sid: str) -> None:
    """每个修订从第一次尝试开始，替代同题旧流但不抢占另一题。"""
    first = send(client, "Question.Ask", sid, {"text": "原题", "mock": None})[
        "result"
    ]
    qid = first["questionId"]
    edit = {
        "questionId": qid,
        "text": "修订",
        "contentFormat": "html",
        "mock": None,
    }
    second = send(client, "Question.Edit", sid, edit, expectedVersion=1)[
        "result"
    ]
    assert second["questionRevision"] == 2 and second["attempt"] == 1
    assert second["questionVersionId"] != first["questionVersionId"]
    assert snapshot(client, sid)["questionCount"] == 1
    stale = send(client, "Question.Edit", sid, edit, 409, expectedVersion=1)
    assert stale["code"] == "CONFLICT"
    send(client, "Question.Ask", sid, {"text": "另一题", "mock": None})
    retry = send(
        client,
        "Answer.Retry",
        sid,
        {
            "questionId": qid,
            "mock": None,
        },
        expectedVersion=2,
    )["result"]
    assert retry["questionVersionId"] == second["questionVersionId"]
    assert retry["attempt"] == 2 and retry["contentFormat"] == "html"
    assert retry["answerVersionId"] != second["answerVersionId"]
    questions = snapshot(client, sid)["questions"]
    old, new = questions[0]["versions"]
    assert old["answers"][0]["status"] == "superseded"
    assert [item["status"] for item in new["answers"]] == [
        "superseded",
        "running",
    ]
    assert questions[1]["versions"][0]["answers"][0]["status"] == "running"


def test_cancel_and_late_frames(client: TestClient, sid: str) -> None:
    """绕过协程取消直接注入迟到帧，验证持久化终态而非依赖时序。"""
    result = send(
        client,
        "Question.Ask",
        sid,
        {
            "text": "慢任务",
            "mock": {"delayMs": 60000},
        },
    )["result"]
    task = m.TaskInfo.model_validate(result)
    core: SessionCoordinator = client.app.state.core
    assert client.portal
    publish = client.portal.call
    wrong = task.model_copy(update={"answer_version_id": "wrong"})
    assert not publish(core.publish, core.epoch, sid, wrong, "错版")
    assert not publish(core.publish, "old", sid, task, "旧代次")
    assert publish(core.publish, core.epoch, sid, task, "已接收")
    assert not publish(core.publish, core.epoch, sid, task, "重复")
    payload = {"taskId": task.task_id}
    cancel = send(client, "Answer.Cancel", sid, payload)
    assert cancel["result"]["status"] == "cancelled"
    again = send(client, "Answer.Cancel", sid, payload)
    assert again["committedSeq"] == cancel["committedSeq"]
    binding = task.model_copy(update={"delta_seq": 1})
    assert not publish(core.publish, core.epoch, sid, binding, "迟到")
    assert not publish(core.publish, core.epoch, sid, binding, None)
    snap = snapshot(client, sid)
    assert snap["committedSeq"] == cancel["committedSeq"]
    answer = snap["questions"][0]["versions"][0]["answers"][0]
    assert answer["sourceText"] == "已接收" and answer["status"] == "cancelled"


def test_emergency_stop(client: TestClient, sid: str) -> None:
    """紧停不被过期游标或长延迟阻塞，所有未完成任务停止，旧连接失效。"""
    for text in ("一", "二"):
        send(
            client,
            "Question.Ask",
            sid,
            {"text": text, "mock": {"delayMs": 60000}},
        )
    before = snapshot(client, sid)
    with client.websocket_connect(
        f"/v1/events?sessionId={sid}&afterSeq=3"
    ) as ws:
        stop = send(client, "Session.EmergencyStop", sid, expectedVersion=0)
        assert stop["result"]["status"] == "stopped"
        event = ws.receive_json()
        assert event["type"] == "Snapshot.Required"
        assert event["serviceEpoch"] != before["serviceEpoch"]
    snap = snapshot(client, sid)
    assert snap["committedSeq"] == 6
    assert all(
        q["versions"][0]["answers"][0]["status"] == "cancelled"
        for q in snap["questions"]
    )
    assert (
        client.get("/v1/runtime").json()["serviceEpoch"] == snap["serviceEpoch"]
    )


def test_broadcast_and_reconnect(client: TestClient, sid: str) -> None:
    """IPC-02：两个在线订阅者同序，离线期间写入的后缀能从快照游标补齐。"""
    url = f"/v1/events?sessionId={sid}"
    with client.websocket_connect(url) as a, client.websocket_connect(url) as b:
        assert a.receive_json() == b.receive_json()
        receipt = send(
            client,
            "Question.Ask",
            sid,
            {
                "text": "混排",
                "contentFormat": "mixed",
                "mock": {"delayMs": 0},
            },
        )
        def collect(ws) -> list[dict]:
            """分片可合并，两端均须连续且在终包前拿齐正文。"""
            items = [ws.receive_json()]
            while items[-1]["type"] != "Answer.Finished":
                items.append(ws.receive_json())
            assert [e.get("committedSeq") for e in items] == [
                2, *([None] * (len(items) - 2)), 3
            ]
            seq = 0
            for item in items[1:-1]:
                assert item["type"] == "Answer.Delta"
                assert item["payload"]["fromSeq"] == seq + 1
                seq = item["payload"]["deltaSeq"]
            assert seq == items[-1]["payload"]["deltaSeq"] == 3
            return items

        events, other = collect(a), collect(b)
        assert events[0] == other[0] and events[-1] == other[-1]
        assert "".join(e["payload"]["delta"] for e in events[1:-1]) == "".join(
            e["payload"]["delta"] for e in other[1:-1]
        )
    for event in events + other:
        for key in (
            "questionId",
            "questionRevision",
            "answerVersionId",
            "taskId",
            "contentFormat",
        ):
            assert event["payload"][key] == receipt["result"][key]
    snap = snapshot(client, sid)
    answer = snap["questions"][0]["versions"][0]["answers"][0]
    text = "".join(event["payload"]["delta"] for event in events[1:-1])
    assert "**" in text and "<table>" in text and "```python" in text
    assert answer["sourceText"] == text and answer["status"] == "completed"
    cancel = send(client, "Answer.Cancel", sid, {"taskId": answer["taskId"]})
    assert (
        cancel["result"]["status"] == "completed"
        and cancel["committedSeq"] == 3
    )
    send(client, "Question.Ask", sid, {"text": "新提交", "mock": None})
    with client.websocket_connect(
        url + f"&afterSeq={snap['committedSeq']}"
    ) as ws:
        next_event = ws.receive_json()
        assert (
            next_event["committedSeq"] == 4
            and next_event["type"] == "Question.Asked"
        )
    with client.websocket_connect(url + "&afterSeq=2") as ws:
        assert ws.receive_json() == events[-1]
        assert ws.receive_json() == next_event


@pytest.mark.parametrize("cursor", [0, 9])
def test_gap_requires_snapshot(
    client: TestClient, sid: str, cursor: int
) -> None:
    """模拟历史事件实际缺号或未来游标，不能跳过缺片继续拼接。"""
    send(client, "Question.Ask", sid, {"text": "问题", "mock": None})
    core: SessionCoordinator = client.app.state.core
    assert client.portal

    def drop_one() -> None:
        """只在测试库中模拟回放窗口缺失。"""
        core.store.db.execute(
            "DELETE FROM session_events WHERE session_id=? AND committed_seq=1",
            (sid,),
        )

    client.portal.call(drop_one)
    with client.websocket_connect(
        f"/v1/events?sessionId={sid}&afterSeq={cursor}"
    ) as ws:
        notice = ws.receive_json()
        assert (
            notice["type"] == "Snapshot.Required"
            and "committedSeq" not in notice
        )
    assert snapshot(client, sid)["committedSeq"] == 2


def test_atomic_rollback(client: TestClient, sid: str) -> None:
    """回执写入失败时，问题、任务、事件和游标必须一起回滚。"""
    core: SessionCoordinator = client.app.state.core
    assert client.portal

    def fail_receipt() -> None:
        """注入最后一次写入失败，检查回滚时没有启动模拟任务。"""
        db = core.store.db
        assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        assert db.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert (
            db.execute("SELECT max(version) FROM schema_migrations").fetchone()[
                0
            ]
            == m.SCHEMA_VERSION
        )
        db.execute(
            "CREATE TEMP TRIGGER fail BEFORE INSERT ON command_receipts "
            "BEGIN SELECT RAISE(ABORT, 'test'); END"
        )
        cmd = m.AskCommand(
            command_id="fail",
            type="Question.Ask",
            session_id=sid,
            payload=m.AskPayload(text="不应入库"),
        )
        with pytest.raises(sqlite3.IntegrityError):
            core.execute(cmd)
        db.execute("DROP TRIGGER fail")

    client.portal.call(fail_receipt)
    snap = snapshot(client, sid)
    assert snap["questions"] == [] and snap["committedSeq"] == 1
