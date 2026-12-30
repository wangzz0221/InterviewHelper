"""能力路由和独立时钟；所有 HTTP 请求都由内存传输接收。"""

import json

import httpx
from conftest import send
from fastapi.testclient import TestClient
from m3_support import DONE, Chunks, answer, frame, install, wait
from test_m3_detector_translation import Delayed, emit

from shida_core.providers.openai_llm import Timeouts
from shida_core.providers.registry import Capability


def test_flash_live_only(client: TestClient, sid: str) -> None:
    """同一服务的问答、翻译和离线任务默认关闭思考。"""
    calls = install(client, model="deepseek-flash")
    send(client, "Session.SetMode", sid, {"triggerMode": "manual"})
    send(client, "Question.Ask", sid, {"text": "请解释哈希表"})
    assert answer(client, sid)["status"] == "completed"
    send(client, "Translation.SetEnabled", sid, {"enabled": True})
    emit(client, sid, "第一条")
    wait(lambda: len(calls) == 2)
    client.portal.call(client.app.state.core.llm.complete, [{"role": "user", "content": "分析"}])
    assert [body.get("thinking") for body in calls] == [
        {"type": "disabled"}, {"type": "disabled"}, {"type": "disabled"},
    ]


def test_thinking_options(client: TestClient, sid: str) -> None:
    """按实际模型分配参数，避免把问答服务的字段发给不同的翻译模型。"""
    calls = install(client, model="deepseek-flash", translationModel="qwen-flash", thinkingMode="high")
    send(client, "Session.SetMode", sid, {"triggerMode": "manual"})
    send(client, "Question.Ask", sid, {"text": "解释二分查找"})
    assert answer(client, sid)["status"] == "completed"
    assert calls[0]["thinking"] == {"type": "enabled"} and calls[0]["reasoning_effort"] == "high"
    send(client, "Translation.SetEnabled", sid, {"enabled": True})
    emit(client, sid, "第一条")
    wait(lambda: len(calls) == 2)
    assert calls[1]["enable_thinking"] is True and calls[1]["thinking_budget"] == 4096
    assert "thinking" not in calls[1]


def test_priority(client: TestClient, sid: str) -> None:
    """HARD-06：挂起首条翻译，第二条等待，回答仍能立即完成。"""
    blocked = Delayed()

    def reply(request: httpx.Request) -> httpx.Response:
        if json.loads(request.content)["model"] == "translator":
            return httpx.Response(200, stream=blocked)
        return httpx.Response(200, stream=Chunks(frame("首字"), DONE))

    calls = install(client, reply, translationModel="translator")
    registry = client.app.state.core.providers
    assert registry.model(Capability.CHAT).timeouts == Timeouts()
    assert registry.model(Capability.TRANSLATE).timeouts == Timeouts(first=8, total=20)
    send(client, "Session.SetMode", sid, {"triggerMode": "manual"})
    send(client, "Translation.SetEnabled", sid, {"enabled": True})
    emit(client, sid, "第一条")
    wait(lambda: blocked.started)
    emit(client, sid, "第二条")
    send(client, "Question.Ask", sid, {"text": "手动"})
    assert answer(client, sid)["sourceText"] == "首字"
    assert [r["model"] for r in calls] == ["translator", "deepseek-chat"]
    send(client, "Translation.SetEnabled", sid, {"enabled": False})
    wait(lambda: blocked.cancelled)


def test_vision(client: TestClient) -> None:
    """视觉配置不复用回答密钥，切换端点必须重输。"""
    path = "/v1/providers/vision"
    calls = install(client)
    assert not client.get(path).json()["configured"]
    response = client.put(path, json={"apiKey": "vision-test-1234"})
    assert response.json()["maskedKey"] == "••••••••1234"
    assert "vision-test" not in response.text
    assert client.put(path, json={"baseUrl": "https://other.invalid"}).status_code == 400
    assert client.get("/v1/providers/llm").json()["maskedKey"] != response.json()["maskedKey"]
    assert not calls
