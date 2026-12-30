"""M4 回环、授权、仲裁与手撕代码回归；供应商全部由内存流替换。"""

import asyncio
import base64
import json
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import httpx
import pytest
from conftest import send, snapshot
from fastapi.testclient import TestClient
from m3_support import DONE, Chunks, answer, frame, install, wait

from shida_core import models as m
from shida_core.interview import coding, visual
from shida_core.providers.openai_llm import PROBE_PNG, Timeouts
from shida_core.providers.registry import Capability
from shida_core.storage import db

VISION = "/v1/providers/vision"
POST = "/v1/visual-submissions"
PNG = dict(mimeType="image/png", width=1, height=1, dataBase64=PROBE_PNG)
BODY = ("## 思路与复杂度\n哈希表记录下标。时间复杂度 O(n)，空间复杂度 O(n)。\n"
        "## 代码实现\n```python\ndef twoSum(a,t):\n    seen={}\n"
        "    for i,x in enumerate(a):\n        if t-x in seen: return seen[t-x],i\n"
        "        seen[x]=i\n```")


def batch(sid: str, **options: object) -> dict:
    """显式覆盖字段以模拟重放、冲突和恶意输入。"""
    return {**dict(commandId="cmd", batchId="batch", sessionId=sid,
                   images=[PNG]), **options}


def grant(client: TestClient, sid: str) -> None:
    """授权只在当前会话有效。"""
    send(client, "Session.SetGrant", sid, {"capability": "vision_cloud", "enabled": True})


@pytest.fixture
def calls(client: TestClient) -> list[dict]:
    """走实际视觉配置与流解析，检查视觉密钥不被替换。"""
    captured = []

    def respond(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer visual-test"
        captured.append(json.loads(request.content))
        return httpx.Response(200, stream=Chunks(
            frame(BODY[:1]), frame(BODY[1:]), DONE
        ))

    adapter = client.app.state.core.providers.model(Capability.VISION)
    adapter.transport = httpx.MockTransport(respond)
    assert adapter.timeouts == Timeouts(20, 20, 90)
    response = client.put(VISION, json={"preset": "qwen", "apiKey": "visual-test"})
    assert response.json()["model"] == "qwen3-vl-flash"
    assert "visual-test" not in response.text
    return captured


@pytest.mark.parametrize("preset", ["deepseek", "custom"])
def test_flash_capture_and_followup(client: TestClient, sid: str, calls: list[dict], preset: str) -> None:
    """官方和自定义端点均按最终视觉模型名控制，追问仍只发送文字。"""
    config = dict(preset=preset, model="deepseek-flash", apiKey="visual-test")
    if preset == "custom":
        config["baseUrl"] = "https://example.invalid/v1"
    assert client.put(VISION, json=config).is_success
    task = client.post(POST, json=batch(sid)).json()["result"]
    assert answer(client, sid)["status"] == "completed"
    send(client, "Question.Ask", sid, {"parentQuestionId": task["questionId"], "text": "换一种写法"})
    assert answer(client, sid)["status"] == "completed"
    assert len(calls) == 2
    assert all(body.get("thinking") == {"type": "disabled"} for body in calls)
    assert isinstance(calls[1]["messages"][1]["content"], str)


def test_slots_and_grants(client: TestClient, sid: str, calls: list[dict]) -> None:
    """探测为合成图，切模型或地址不改变许可，首次显式撤销也能生效。"""
    chat = install(client)
    assert client.post(VISION + "/probe").json()["ok"]
    assert calls.pop()["messages"][0]["content"][1]["image_url"]["url"].endswith(PROBE_PNG)
    send(client, "Question.Ask", sid, {"text": "普通提问"})
    assert answer(client, sid)["status"] == "completed"
    assert chat[0]["model"] == "deepseek-chat" and not calls
    assert client.get("/v1/providers/embedding").json()["mode"] == "local"
    assert client.put(VISION, json={"preset": "qwen", "model": "vl-max"}).is_success
    assert not snapshot(client, sid)["grants"]
    assert client.post(POST, json=batch(sid)).is_success
    assert answer(client, sid)["status"] == "completed"
    assert calls.pop()["model"] == "vl-max"
    send(client, "Session.SetGrant", sid, {"capability": "vision_cloud", "enabled": False})
    second = batch(sid, batchId="b2", commandId="c2")
    assert client.post(POST, json=second).status_code == 403
    config = dict(preset="custom", baseUrl="http://other.invalid", model="vl-max", apiKey="new-key")
    assert client.put(VISION, json=config).status_code == 400
    config["baseUrl"] = "https://other.invalid"
    config["apiKey"] = "visual-test"
    assert client.put(VISION, json=config).is_success
    assert client.post(POST, json=second).status_code == 403 and not calls
    grant(client, sid)
    assert client.post(POST, json=second).is_success
    assert answer(client, sid)["status"] == "completed"
    assert len(calls) == 1


def test_batch(client: TestClient, sid: str, calls: list[dict], monkeypatch: pytest.MonkeyPatch) -> None:
    """一批一题，不检索，无需授权，重答和追问不重传。"""
    core = client.app.state.core
    monkeypatch.setattr(core.packages.retriever, "search", lambda *a, **kw: pytest.fail("意外检索"))
    data = batch(sid, images=[PNG] * 3)
    receipt = client.post(POST, json=data).json()
    assert client.post(POST, json=data).json() == receipt
    assert client.post(POST, json={**data, "note": "Go"}).status_code == 409
    assert client.post(POST, json=batch(sid, commandId="other")).json() == receipt
    assert client.get("/v1/commands/cmd").json() == receipt
    assert client.get("/v1/commands/missing").status_code == 404
    result = answer(client, sid)
    assert result["sourceText"] == BODY and not result["citations"]
    assert result["codeLanguage"] == "Python 3"
    state = snapshot(client, sid)
    question, = state["questions"]
    version, = question["versions"]
    assert question["sourceKind"] == "visual" and question["kind"] == "coding"
    assert version["text"] == "截图解题 · twoSum" and version["extractedStem"] == "twoSum"
    assert len(version["answers"]) == len(calls) == 1
    assert "thinking" not in calls[0]
    assert calls[0]["enable_thinking"] is False and "thinking_budget" not in calls[0]
    assert len(calls[0]["messages"][1]["content"]) == 4
    system = calls[0]["messages"][0]["content"]
    assert "不要复述、抄写或概括题目描述" in system and "<!--" not in system
    assert "思路与复杂度" in system and "代码实现" in system and "严禁" in system
    assert PROBE_PNG not in json.dumps(state)
    dump = client.portal.call(lambda: "\n".join(core.store.db.iterdump()))
    assert PROBE_PNG not in dump
    qid = question["questionId"]
    send(client, "Answer.Retry", sid, {"questionId": qid, "codeLanguage": "Go"})
    assert answer(client, sid)["codeLanguage"] == "Go"
    send(client, "Question.Ask", sid, {"text": "变量改为 nums", "parentQuestionId": qid})
    follow = answer(client, sid)
    assert follow["status"] == "completed" and follow["codeLanguage"] == "Go"
    assert "变量改为 nums" in calls[-1]["messages"][1]["content"]
    for request in calls[1:]:
        text = request["messages"][1]["content"]
        assert isinstance(text, str) and BODY in text and "base64" not in text


def test_vision_reuses_idle_connection(client: TestClient, sid: str, calls: list[dict]) -> None:
    """用回环 HTTP/1.1 服务确认两题间隔超过默认的 5 秒时仍可复用连接。"""
    peers = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            peers.append(self.client_address)
            content = frame(BODY) + DONE
            self.send_response_only(200)
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        # 只替换测试实例的目的地址，生产配置仍严格要求 HTTPS。
        vision = client.app.state.core.providers.model(Capability.VISION)
        vision.transport = None
        vision.base_url = f"http://127.0.0.1:{server.server_port}"
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            assert client.post(POST, json=batch(sid)).is_success
            assert answer(client, sid)["status"] == "completed"
            time.sleep(5.2)
            assert client.post(POST, json=batch(sid, commandId="next", batchId="two")).is_success
            assert answer(client, sid)["status"] == "completed"
            assert len(peers) == 2 and peers[0] == peers[1]
        finally:
            server.shutdown()
            worker.join()


@pytest.mark.parametrize("phase", ["连接", "上传", "响应头", "推理", "正文"])
def test_image_timeout_phase(
    client: TestClient, sid: str, calls: list[dict], monkeypatch: pytest.MonkeyPatch, phase: str,
) -> None:
    """只有可见正文算首字，超时报告所处阶段，不回显推理或重发图片。"""
    from shida_core.providers import openai_llm

    async def respond(request: httpx.Request) -> httpx.Response:
        calls.append({})
        assert request.extensions["timeout"]["connect"] == 10
        assert request.extensions["timeout"]["write"] == 20
        if phase == "连接":
            raise httpx.ConnectTimeout("private")
        if phase == "上传":
            raise httpx.WriteTimeout("private")
        if phase == "响应头":
            await asyncio.sleep(0.4)
        chunk = (b'data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\n\n'
                 if phase == "推理" else b": ping\n\n")
        return httpx.Response(200, stream=Chunks(chunk, 0.4, frame(BODY), DONE))

    vision = client.app.state.core.providers.model(Capability.VISION)
    vision.transport = httpx.MockTransport(respond)
    monkeypatch.setattr(openai_llm, "SCREENSHOT_TIMEOUTS", Timeouts(0.08, 1, 2))
    assert client.post(POST, json=batch(sid)).is_success
    result = answer(client, sid)
    assert result["status"] == "timeout" and phase in result["errorMessage"]
    assert result["sourceText"] == "" and "private" not in str(result)
    assert len(calls) == 1


def test_vision_stop_ignores_hanging_tail(client: TestClient, sid: str, calls: list[dict]) -> None:
    """成功结束后的内容不得写回，服务继续挂起也不延长到整个正文超时。"""
    vision = client.app.state.core.providers.model(Capability.VISION)
    vision.transport = httpx.MockTransport(lambda _: httpx.Response(
        200, stream=Chunks(frame(BODY, "stop"), frame("尾部"), 30.0, DONE),
    ))
    assert client.post(POST, json=batch(sid)).is_success
    result = answer(client, sid)
    assert result["sourceText"] == BODY and result["status"] == "completed"


def test_first_frame(client: TestClient, sid: str, calls: list[dict]) -> None:
    """故意只给一个旧前缀字符，后续网络挂起时首帧仍必须可见。"""
    vision = client.app.state.core.providers.model(Capability.VISION)

    def respond(request: httpx.Request) -> httpx.Response:
        """第一轮挂起，追问则立刻完成。"""
        calls.append(json.loads(request.content))
        parts = (frame("<"), 30.0, DONE) if len(calls) == 1 else (frame(BODY), DONE)
        return httpx.Response(200, stream=Chunks(*parts))

    vision.transport = httpx.MockTransport(respond)
    task = client.post(POST, json=batch(sid)).json()["result"]
    wait(lambda: snapshot(client, sid)["questions"][0]["versions"][0]["answers"][0]["sourceText"])
    live = snapshot(client, sid)["questions"][0]["versions"][0]["answers"][0]
    assert live["status"] == "running" and live["sourceText"] == "<"
    send(client, "Question.Ask", sid, {"parentQuestionId": task["questionId"], "text": "补充条件"})
    assert answer(client, sid)["status"] == "completed"
    assert "上轮解答：<" in calls[-1]["messages"][1]["content"]
    send(client, "Answer.Cancel", sid, {"taskId": task["taskId"]})
    assert snapshot(client, sid)["questions"][0]["versions"][0]["extractedStem"] == "<"


def test_partial_history(client: TestClient, sid: str, calls: list[dict]) -> None:
    """模拟旧记录缺摘要、最近一次重答首字前失败，仍能沿用更早的正文。"""
    core = client.app.state.core
    qid = client.post(POST, json=batch(sid)).json()["result"]["questionId"]
    assert answer(client, sid)["status"] == "completed"
    client.portal.call(lambda: core.store.db.execute(
        "UPDATE question_versions SET extracted_stem='' WHERE question_id=?", (qid,)
    ))
    vision = core.providers.model(Capability.VISION)
    original = vision.transport
    vision.transport = httpx.MockTransport(lambda _: httpx.Response(503))
    assert client.put(VISION, json={"preset": "qwen"}).is_success
    send(client, "Answer.Retry", sid, {"questionId": qid})
    assert answer(client, sid)["status"] == "failed"
    core.providers.model(Capability.VISION).transport = original
    assert client.put(VISION, json={"preset": "qwen"}).is_success
    send(client, "Question.Ask", sid, {"parentQuestionId": qid, "text": "改为原地处理"})
    assert answer(client, sid)["status"] == "completed"
    assert BODY in calls[-1]["messages"][1]["content"]
    send(client, "Answer.Retry", sid, {"questionId": qid, "codeLanguage": "Rust"})
    assert answer(client, sid, 0)["codeLanguage"] == "Rust"
    assert BODY in calls[-1]["messages"][1]["content"]


def test_pool_lifetime(client: TestClient, calls: list[dict]) -> None:
    """同槽探测复用客户端，换配置与协调器关闭时回收，翻译共享回答池。"""
    core = client.app.state.core
    vision = core.providers.model(Capability.VISION)
    assert client.post(VISION + "/probe").json()["ok"]
    first = vision._pool.client
    assert client.post(VISION + "/probe").json()["ok"]
    assert first is not None and first is vision._pool.client and not first.is_closed
    assert client.put(VISION, json={"preset": "qwen", "model": "next"}).is_success
    assert first.is_closed and len(calls) == 2
    install(client)
    assert core.providers.model(Capability.TRANSLATE)._pool is core.llm._pool
    client.portal.call(core.llm.probe)
    current = core.llm._pool.client
    client.portal.call(core.providers.aclose)
    assert current.is_closed


def test_summary() -> None:
    """方法名优先，只有思路时去除 Markdown 标题且严格限制长度。"""
    assert coding.summary("```go\nfunc solve(nums []int) int {\n```") == "solve"
    assert coding.summary("```java\nclass Solution { public int[] sum(int a) {") == "sum"
    assert coding.summary("## 思路与复杂度\n按值排序。再扫描。") == "按值排序"
    assert coding.summary("甲" * 90) == "甲" * 80


def test_text_coding_followup(client: TestClient, sid: str) -> None:
    """普通文字代码题通过回答槽继承父题语言、解法和新约束。"""
    chat = install(client, lambda _: httpx.Response(200, stream=Chunks(frame(BODY), DONE)))
    parent = send(client, "Question.Ask", sid, {"text": "写一个算法题", "oneShotInstruction": "Go"})
    assert answer(client, sid)["status"] == "completed"
    send(client, "Question.Ask", sid, {
        "text": "改为返回下标", "parentQuestionId": parent["result"]["questionId"],
    })
    assert answer(client, sid)["codeLanguage"] == "Go"
    assert snapshot(client, sid)["questions"][-1]["kind"] == "coding"
    prompt = chat[-1]["messages"][1]["content"]
    assert BODY in prompt and "改为返回下标" in prompt


def test_busy(client: TestClient, sid: str, calls: list[dict]) -> None:
    """VIS-07：拒绝不消耗命令号，主动替换与自动抢占终态不同。"""
    grant(client, sid)
    send(client, "Question.Ask", sid, {"text": "忙", "mock": None})
    busy = client.post(POST, json=batch(sid))
    assert busy.status_code == 409 and busy.json()["code"] == "MANUAL_BUSY"
    assert client.get("/v1/commands/cmd").status_code == 404 and not calls
    assert client.post(POST, json=batch(sid, replaceRunningManual=True)).is_success
    assert answer(client, sid, 0)["status"] == "cancelled"
    assert answer(client, sid)["status"] == "completed"
    send(client, "Question.Ask", sid, {"text": "自动", "mock": None})
    client.portal.call(lambda: client.app.state.core.store.db.execute(
        "UPDATE questions SET trigger_source='auto' WHERE rowid=(SELECT max(rowid) FROM questions)"
    ))
    assert client.post(POST, json=batch(sid, commandId="new", batchId="new")).is_success
    assert answer(client, sid, -2)["status"] == "superseded"


def test_failed(client: TestClient, sid: str, calls: list[dict]) -> None:
    """VIS-05：首字前失败不补发，题面为空必须重截。"""
    chat = install(client)
    grant(client, sid)
    vision = client.app.state.core.providers.model(Capability.VISION)
    vision.transport = httpx.MockTransport(lambda _: httpx.Response(503))
    task = client.post(POST, json=batch(sid)).json()["result"]
    assert answer(client, sid)["status"] == "failed"
    message = send(client, "Answer.Retry", sid, {"questionId": task["questionId"]}, status=409)
    assert message["message"] == coding.RECAPTURE and not chat
    follow = send(client, "Question.Ask", sid, {
        "text": "改成数组", "parentQuestionId": task["questionId"],
    }, status=409)
    assert follow["message"] == coding.RECAPTURE and not calls


@pytest.mark.parametrize("images", [[], [PNG] * 5, [{**PNG, "dataBase64": "###"}],
                                    [{**PNG, "mimeType": "image/jpeg"}]])
def test_invalid(client: TestClient, sid: str, calls: list[dict], images: list) -> None:
    """错误正文不回显请求。"""
    grant(client, sid)
    response = client.post(POST, json=batch(sid, images=images))
    assert response.status_code == 400 and PROBE_PNG not in response.text and not calls


def test_limits_and_languages() -> None:
    """VIS-06：硬性签名、单次要求、岗位偏好和默认值。"""
    assert coding.resolve("必须使用 C++17", "Go", "", "Java") == ("C++17", "problem")
    assert coding.resolve("vector<int> solve()", "", "", "Java")[0] == "C++17"
    assert coding.resolve("Java 示例", "", "改用 Go 重答", "Java") == ("Go", "oneshot")
    assert coding.resolve("", "", "", "Java") == ("Java", "package")
    assert coding.resolve("", "", "", "") == ("Python 3", "default")
    image = m.VisualImage.model_validate({**PNG, "dataBase64": base64.b64encode(
        base64.b64decode(PROBE_PNG) + bytes(5 << 20)).decode()})
    with pytest.raises(m.CommandError) as exc:
        visual.validate_images([image] * 4)
    assert exc.value.status == 413


@pytest.mark.parametrize("preferred", ["Java", ""])
def test_package_and_problem_language(
    client: TestClient, calls: list[dict], preferred: str,
) -> None:
    """VIS-06：验证实际包快照、单次重答、题面硬约束和空包默认值。"""
    package = client.post("/v1/packages", json={
        "name": "岗位", "codeLanguage": preferred, "packagePrompt": "不可带入的个人资料",
    }).json()
    path = "/v1/packages/" + package["packageId"]
    sid = send(client, "Session.Start", payload={"packageId": package["packageId"]})["sessionId"]
    grant(client, sid)
    qid = client.post(POST, json=batch(sid)).json()["result"]["questionId"]
    initial = answer(client, sid)
    assert initial["codeLanguage"] == (preferred or "Python 3")
    assert initial["languageSource"] == ("package" if preferred else "default")
    assert "不可带入" not in json.dumps(calls, ensure_ascii=False)
    send(client, "Answer.Retry", sid, {"questionId": qid, "oneShotInstruction": "改用 Go"})
    assert answer(client, sid)["languageSource"] == "oneshot"
    assert "使用 Go" in calls[-1]["messages"][0]["content"]
    assert client.get(path).json()["codeLanguage"] == preferred
    assert client.put(path, json={**package, "codeLanguage": "Go"}).json()["codeLanguage"] == "Go"

    def hard(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content))
        return httpx.Response(200, stream=Chunks(frame(
            "1. 题意与关键条件\n必须使用 C++17，保留 vector<int> solve()\n"
            "2. 解法切入\n哈希表\n3. 完整代码实现\n4. 复杂度与边界自查"
        ), DONE))

    adapter = client.app.state.core.providers.model(Capability.VISION)
    adapter.transport = httpx.MockTransport(hard)
    assert client.put(VISION, json={"preset": "qwen"}).is_success
    second = client.post(POST, json=batch(
        sid, batchId="second", commandId="second", codeLanguageOverride="Rust",
    )).json()["result"]
    assert answer(client, sid)["languageSource"] == "problem"
    send(client, "Answer.Retry", sid, {"questionId": second["questionId"], "codeLanguage": "Go"})
    assert answer(client, sid)["codeLanguage"] == "C++17"
    assert "使用 C++17" in calls[-1]["messages"][0]["content"]
    assert "vector<int>" in calls[-1]["messages"][1]["content"]


def test_revoke_before_outbound(client: TestClient, sid: str, calls: list[dict]) -> None:
    """VIS-03/05：同一事件循环内先受理再撤销，出站复核拒绝旧版本并释放图片。"""
    grant(client, sid)
    core = client.app.state.core
    submission = m.VisualSubmission.model_validate(batch(sid))

    def revoke() -> None:
        core.submit_visual(submission)
        core.execute(m.GrantCommand(
            type="Session.SetGrant", session_id=sid, command_id="revoke",
            payload=m.GrantPayload(capability="vision_cloud", enabled=False),
        ))

    client.portal.call(revoke)
    assert answer(client, sid)["status"] == "failed"
    assert not calls and not submission.images


@pytest.mark.parametrize("prefix", ["", "前缀"])
def test_no_image_echo(client: TestClient, sid: str, calls: list[dict], prefix: str) -> None:
    """异常兼容端点跨帧回显请求时不将原图写入正文、摘要或事件。"""
    grant(client, sid)
    vision = client.app.state.core.providers.model(Capability.VISION)
    vision.transport = httpx.MockTransport(lambda _: httpx.Response(
        200, stream=Chunks(frame(prefix + PROBE_PNG[:15]), frame(PROBE_PNG[15:] + " -->"), DONE),
    ))
    assert client.post(POST, json=batch(sid)).is_success
    result = answer(client, sid)
    assert result["status"] == "failed" and result["sourceText"] == prefix
    assert PROBE_PNG not in json.dumps(snapshot(client, sid))


def test_jpeg_and_session_end(client: TestClient, sid: str, calls: list[dict]) -> None:
    """VIS-05：允许 JPEG 头，完成或结束都不得补发。"""
    grant(client, sid)
    jpeg = {**PNG, "mimeType": "image/jpeg", "dataBase64": "/9j/4AAQSkZJRg=="}
    receipt = client.post(POST, json=batch(sid, images=[jpeg])).json()
    assert answer(client, sid)["status"] == "completed"
    assert calls[0]["messages"][1]["content"][1]["image_url"]["url"].startswith("data:image/jpeg;")
    send(client, "Session.End", sid)
    assert client.post(POST, json=batch(sid, images=[jpeg])).json() == receipt
    assert client.post(POST, json=batch(sid, batchId="b", commandId="c")).json()["code"] == "SESSION_NOT_ACTIVE"
    assert len(calls) == 1


def test_v4_upgrade(tmp_path: Path) -> None:
    """真实旧库依次执行历史脚本，旧题按文字处理，重复启动不重复迁移。"""
    conn = sqlite3.connect(tmp_path / "shida.sqlite")
    for script in (db._SCHEMA_V1, db._MIGRATE_V2, db._MIGRATE_V3):
        conn.executescript(script)
    conn.execute("INSERT INTO schema_migrations(version) VALUES(3)")
    conn.executescript(db._MIGRATE_V4)
    conn.execute("INSERT INTO sessions(session_id,scenario,status,started_at) VALUES('s','general','ended','t')")
    conn.execute("INSERT INTO questions(question_id,session_id) VALUES('q','s')")
    conn.commit()
    conn.close()
    for epoch in ("a", "b"):
        store = db.SQLiteWriter(tmp_path, epoch)
        assert store.db.execute("SELECT source_kind FROM questions").fetchone()[0] == "text"
        assert not store.db.execute("SELECT * FROM capture_submissions").fetchall()
        assert [r[0] for r in store.db.execute("SELECT version FROM schema_migrations ORDER BY version")] == [1, 2, 3, 4, 5, 6]
        store.db.close()
