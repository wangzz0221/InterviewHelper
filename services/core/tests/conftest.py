"""为每个测试提供独立数据库、随机凭据和同一事件循环中的服务。"""

from collections.abc import Iterator
from pathlib import Path
import secrets
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from shida_core.api.app import create_app


@pytest.fixture(autouse=True)
def isolated_models(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """每个用例及其子进程只解析临时模型根目录，绝不探测宿主模型。"""
    monkeypatch.setenv("APPDATA", str(tmp_path / "roaming"))
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "isolated-appdata"))


@pytest.fixture
def client(tmp_path: Path) -> Iterator[TestClient]:
    """模拟持有启动凭据的主进程。"""
    token = secrets.token_hex(32)
    with TestClient(create_app(tmp_path, token)) as conn:
        conn.headers["Authorization"] = f"Bearer {token}"
        yield conn


def send(
    client: TestClient,
    kind: str,
    sid: str | None = None,
    payload: dict | None = None,
    status: int = 200,
    **fields: object,
) -> dict:
    """通过真实 HTTP 路由发送命令并检查预期状态码。"""
    body = {
        "commandId": uuid4().hex,
        "type": kind,
        "payload": payload or {},
        **fields,
    }
    if sid is not None:
        body["sessionId"] = sid
    response = client.post("/v1/commands", json=body)
    assert response.status_code == status, response.text
    return response.json()


@pytest.fixture
def sid(client: TestClient) -> str:
    """创建一场全新会话。"""
    return send(client, "Session.Start")["sessionId"]


def snapshot(client: TestClient, sid: str) -> dict:
    """取得同一时点的状态及提交游标。"""
    return client.get(f"/v1/sessions/{sid}/snapshot").json()
