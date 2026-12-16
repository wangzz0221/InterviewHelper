"""M3 测试专用的逐字节传输和限时观察工具，不访问外部模型。"""

import asyncio
import json
import time
from collections.abc import AsyncIterator, Callable
from typing import TypeVar

import httpx
from conftest import snapshot
from fastapi.testclient import TestClient

T = TypeVar("T")
LLM = "/v1/providers/llm"
DONE = b"data: [DONE]\n\n"


def wait(read: Callable[[], T], seconds: float = 3.0) -> T:
    """不依赖固定的事件循环轮数，超过上限明确失败。"""
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        value = read()
        if value:
            return value
        time.sleep(0.005)
    raise AssertionError("等待异步提交超时")


def answer(client: TestClient, sid: str, index: int = -1) -> dict:
    """读取某题最新尝试，等待真实终态而非仅检查受理回执。"""

    def finished() -> dict:
        """允许自动问题尚在合并窗口内。"""
        questions = snapshot(client, sid)["questions"]
        if not questions:
            return {}
        item = questions[index]["versions"][-1]["answers"][-1]
        return item if item["status"] != "running" else {}

    return wait(finished)


def frame(text: str, reason: str | None = None) -> bytes:
    """故意保留中文原始多字节并使用 CRLF，以覆盖增量解码。"""
    choice = {"delta": {"content": text}, "finish_reason": reason}
    data = json.dumps({"choices": [choice]}, ensure_ascii=False)
    return ("data: " + data + "\r\n\r\n").encode()


class Chunks(httpx.AsyncByteStream):
    """按顺序投递指定边界的 bytes、停顿或网络错误。"""

    def __init__(self, *parts: bytes | float | Exception) -> None:
        self.parts = parts

    async def __aiter__(self) -> AsyncIterator[bytes]:
        """以异步流而非合并正文交给真实 HTTP 客户端。"""
        for part in self.parts:
            if isinstance(part, float):
                await asyncio.sleep(part)
            elif isinstance(part, Exception):
                raise part
            else:
                yield part


def install(
    client: TestClient,
    respond: Callable[[httpx.Request], httpx.Response] | None = None,
    **options: str,
) -> list[dict]:
    """仅替换网络传输层，配置、请求拼装、SSE 与数据库路径均保持真实。"""
    core = client.app.state.core
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        """传输层同时检查单写连接未在网络等待时持锁。"""
        assert not core.store.db.in_transaction
        assert request.method == "POST" and request.url.path.endswith(
            "/chat/completions"
        )
        assert request.headers["Authorization"] == "Bearer test-generation-only"
        data = json.loads(request.content)
        assert data["stream"] is True
        requests.append(data)
        return (
            respond(request)
            if respond
            else httpx.Response(200, stream=Chunks(frame("完成"), DONE))
        )

    core.llm.transport = httpx.MockTransport(handler)
    response = client.put(
        LLM, json={"apiKey": "test-generation-only", **options}
    )
    assert response.status_code == 200 and response.json()["configured"]
    return requests
