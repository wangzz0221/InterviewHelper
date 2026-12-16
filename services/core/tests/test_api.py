"""验证认证、命令去重、预检和会话生命周期。"""

import json
from pathlib import Path

from fastapi.testclient import TestClient
import pytest
from starlette.testclient import WebSocketDenialResponse

from conftest import send, snapshot
from shida_core.api.app import create_app
from shida_core.protocol import CONTRACT, schema


def test_shared_schema() -> None:
    """共享文件必须和当前 Pydantic 线上模型完全一致。"""
    assert json.loads(CONTRACT.read_text(encoding="utf-8")) == schema()


def test_missing_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """不得降级为匿名服务或接受空凭据。"""
    monkeypatch.delenv("SHIDA_CORE_TOKEN", raising=False)
    with pytest.raises(ValueError):
        create_app(tmp_path)


@pytest.mark.parametrize(
    "auth", [None, "Bearer wrong", "Basic wrong", "Bearer "]
)
def test_authentication(client: TestClient, auth: str | None) -> None:
    """校验先于参数解析，发送无效请求体也不得泄露信息。"""
    del client.headers["Authorization"]
    if auth is not None:
        client.headers["Authorization"] = auth
    for path in (
        "/v1/runtime",
        "/v1/sessions",
        "/v1/sessions/unknown/snapshot",
    ):
        response = client.get(path)
        assert (
            response.status_code == 401
            and response.json()["code"] == "UNAUTHORIZED"
        )
    assert client.post("/v1/commands", content=b"{").status_code == 401
    with pytest.raises(WebSocketDenialResponse) as error:
        with client.websocket_connect("/v1/events?sessionId=unknown"):
            pytest.fail("未授权连接不应被接受")
    assert (
        error.value.status_code == 401
        and error.value.json()["code"] == "UNAUTHORIZED"
    )


def test_validation(client: TestClient, sid: str) -> None:
    """拒绝非协议字段、隐式类型转换和空白问题，且不回显输入。"""
    for payload in (
        {"text": "  "},
        {"text": "x", "content_format": "text"},
        {"text": "x", "mock": {"delayMs": "20"}},
        {"text": "x", "mock": {"chunks": []}},
        {"text": "x", "mock": {"delayMs": -1}},
        {"text": "x", "contentFormat": "invalid"},
    ):
        assert (
            send(client, "Question.Ask", sid, payload, 400)["code"]
            == "INVALID_ARGUMENT"
        )
    assert snapshot(client, sid)["committedSeq"] == 1
    assert client.get("/v1/sessions/missing/snapshot").status_code == 404


def test_preflight_and_archive(client: TestClient) -> None:
    """单活动约束、结束归档与跨场访问隔离。"""
    check = send(client, "Session.Preflight", payload={"scenario": "other"})[
        "result"
    ]
    assert check["blockers"] and check["warnings"] and check["capabilities"]
    assert send(
        client, "Session.Start", payload={"scenario": "other"}, status=400
    )
    assert client.get("/v1/sessions").json() == []
    sid = send(client, "Session.Start")["sessionId"]
    assert send(client, "Session.Start", status=409)["code"] == "CONFLICT"
    assert send(client, "Session.Preflight")["result"]["blockers"]
    task = send(client, "Question.Ask", sid, {"text": "x", "mock": None})[
        "result"
    ]
    ended = send(client, "Session.End", sid)["result"]
    assert (
        ended["status"] == "ended"
        and ended["questionCount"] == 1
        and ended["endedAt"]
    )
    assert (
        send(client, "Question.Ask", sid, {"text": "x"}, 409)["code"]
        == "SESSION_NOT_ACTIVE"
    )
    cancel = {"taskId": task["taskId"]}
    assert (
        send(client, "Answer.Cancel", sid, cancel)["result"]["status"]
        == "cancelled"
    )
    other = send(client, "Session.Start")["sessionId"]
    assert (
        send(client, "Answer.Cancel", other, cancel, 404)["code"] == "NOT_FOUND"
    )
    assert len(client.get("/v1/sessions").json()) == 2


def test_idempotency(client: TestClient, sid: str) -> None:
    """IPC-01：键序和省略默认值不改变摘要，重放不能重新执行或重算回执。"""
    text = "面试？'); DROP TABLE questions; --"
    first = send(
        client,
        "Question.Ask",
        sid,
        {"text": text, "mock": None},
        commandId="same",
    )
    send(client, "Answer.Cancel", sid, {"taskId": first["result"]["taskId"]})
    replay = send(
        client,
        "Question.Ask",
        sid,
        {
            "mock": None,
            "contentFormat": "auto",
            "text": text,
        },
        commandId="same",
    )
    assert first == replay
    for payload in ({"text": text}, {"text": "不同参数", "mock": None}):
        result = send(
            client, "Question.Ask", sid, payload, 409, commandId="same"
        )
        assert result["code"] == "CONFLICT"
    snap = snapshot(client, sid)
    assert snap["questionCount"] == 1 and snap["committedSeq"] == 3
    assert snap["questions"][0]["versions"][0]["text"] == text
    assert (
        snap["questions"][0]["versions"][0]["answers"][0]["status"]
        == "cancelled"
    )
