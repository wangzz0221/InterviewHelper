"""HARD-08：声明长度和真实分块都受限，认证优先。"""

from collections.abc import AsyncIterator

import httpx
from fastapi.testclient import TestClient


def test_limits(client: TestClient) -> None:
    """显式使用异步传输保留分块边界，不让同步测试客户端先拼成整包。"""
    block = b"x" * (1 << 20)
    path = "/v1/commands"
    response = client.post(path, content=block * 2)
    assert response.status_code == 413
    assert response.json()["code"] == "PAYLOAD_TOO_LARGE"
    assert client.post(path, headers={"Authorization": ""}, content=block * 2).status_code == 401
    assert client.post(path, content=block).status_code == 400
    assert client.post("/v1/library/documents", content=block * 2).status_code == 400
    assert client.post("/v1/visual-submissions", content=block * 2).status_code == 400
    assert client.post("/v1/visual-submissions", content=block * 25).status_code == 413

    async def chunks() -> AsyncIterator[bytes]:
        yield block
        yield block

    async def exercise() -> None:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=client.app), base_url="http://local",
            headers=client.headers,
        ) as conn:
            response = await conn.post(path, content=chunks())
            assert response.status_code == 413
            assert response.json()["code"] == "PAYLOAD_TOO_LARGE"
            assert "xxxx" not in response.text

    client.portal.call(exercise)
