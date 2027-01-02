"""验证全局稿重启持久化、冻结优先级和无模型直出。"""

from pathlib import Path
from secrets import token_hex

from conftest import send
from fastapi.testclient import TestClient
from m3_support import answer

from shida_core.api.app import create_app

PROFILE = "/v1/profile/self-intro"


def test_global_intro_persistence(tmp_path: Path) -> None:
    """重启后仍逐字保留长稿，拒绝非字符串和超出传输边界的请求。"""
    body = {"selfIntro": "  **经历**\n" * 10000}
    for first in (True, False):
        token = token_hex(32)
        with TestClient(create_app(tmp_path, token)) as client:
            client.headers["Authorization"] = f"Bearer {token}"
            if first:
                assert client.get(PROFILE).json() == {"selfIntro": ""}
                assert client.put(PROFILE, json=body).json() == body
                assert client.put(PROFILE, json={"selfIntro": 1}).status_code == 400
                assert client.put(PROFILE, content=b"x" * (2 << 20)).status_code == 413
            assert client.get(PROFILE).json() == body


def test_global_intro_fallback(client: TestClient, sid: str) -> None:
    """自由练习读取实时全局稿，无模型配置也能直接回答。"""
    path = f"/v1/sessions/{sid}/intro"
    assert client.get(path).json() == {"text": "", "source": "none"}
    client.put(PROFILE, json={"selfIntro": "全局稿"})
    assert client.get(path).json() == {"text": "全局稿", "source": "global"}
    send(client, "Question.Ask", sid, {"text": "请自我介绍"})
    assert answer(client, sid)["sourceText"] == "全局稿"
    client.put(PROFILE, json={"selfIntro": "  "})
    assert client.get(path).json() == {"text": "", "source": "none"}
    assert client.get("/v1/sessions/missing/intro").status_code == 404


def test_package_intro_priority(client: TestClient) -> None:
    """旧包只有短稿也优先使用冻结版本，忽略后续包编辑与全局稿。"""
    package = client.post("/v1/packages", json={"selfIntro": {"sec30": "短稿"}}).json()
    package_id = package["packageId"]
    sid = send(client, "Session.Start", payload={"packageId": package_id})["sessionId"]
    client.put(PROFILE, json={"selfIntro": "全局稿"})
    client.put(f"/v1/packages/{package_id}", json={"selfIntro": {"sec60": "新稿"}})
    assert client.get(f"/v1/sessions/{sid}/intro").json() == {
        "text": "短稿",
        "source": "package",
    }
