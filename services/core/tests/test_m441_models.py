"""模型目录只使用合成账号和本地传输，禁止测试访问第三方服务。"""

import httpx
from fastapi.testclient import TestClient
from m3_support import LLM, Chunks, install


def test_list_uses_saved_service(client: TestClient) -> None:
    """按保存的接口取列表，丢弃密钥回显、无效值、重复项和供应商元数据。"""
    assert client.post(LLM + "/models").json() == []
    install(client, preset="custom", baseUrl="https://test.invalid/v1", model="chat")
    requests = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert request.method == "GET" and not request.content
        assert str(request.url) == "https://test.invalid/v1/models"
        assert request.headers["Authorization"] == "Bearer test-generation-only"
        return httpx.Response(200, json={"data": [
            {"id": "a/b", "owner": "test-generation-only"}, {"id": "a/b"},
            {"id": "test-generation-only"}, {"id": "****0001"}, {"id": "bad model"},
            {"id": "a" * 129}, {"id": "vision"}, None, {"id": 5}, {},
        ]})

    client.app.state.core.llm.transport = httpx.MockTransport(respond)
    assert not requests
    assert client.post(LLM + "/models").json() == ["a/b", "vision"]
    assert len(requests) == 1


def test_catalog_limits(client: TestClient) -> None:
    """重定向、错误正文、超限响应只返回空建议，不妨碍手工设置。"""
    install(client)
    replies = iter([
        httpx.Response(302, headers={"location": "https://other.invalid"}),
        httpx.Response(403, text="test-generation-only"),
        httpx.Response(200, stream=Chunks(b" " * 1048576, b'{"data":[{"id":"large"}]}')),
        httpx.Response(200, json={"data": [{"id": str(i)} for i in range(600)]}),
    ])
    client.app.state.core.llm.transport = httpx.MockTransport(lambda _: next(replies))
    for _ in range(3):
        assert client.post(LLM + "/models").json() == []
    assert len(client.post(LLM + "/models").json()) == 500
    assert client.get(LLM).json()["configured"]

def test_discover_before_save(client: TestClient) -> None:
    """草稿使用独立连接，不能把已保存的密钥带到草稿地址或改变当前模型。"""
    install(client)
    previous = client.get(LLM).json()
    sent = []

    def respond(request: httpx.Request) -> httpx.Response:
        sent.append(str(request.url))
        assert request.headers["Authorization"] == "Bearer synthetic-draft"
        return httpx.Response(200, json={"data": [{"id": "demo"}, {"id": "synthetic-draft"}]})

    client.app.state.core.llm.transport = httpx.MockTransport(respond)
    path = LLM + "/models"
    for invalid in [{"baseUrl": "https://new.invalid"}, {"apiKey": "draft"},
                    {"apiKey": "draft", "baseUrl": "http://new.invalid"}]:
        assert client.post(path, json=invalid).status_code == 400
    assert not sent
    draft = {"baseUrl": "https://new.invalid/v1/", "apiKey": "synthetic-draft"}
    assert client.post(path, json=draft).json() == ["demo"]
    assert sent == ["https://new.invalid/v1/models"]
    assert client.get(LLM).json() == previous
