"""M4 回环、授权、仲裁与手撕代码回归；供应商全部由内存流替换。"""

import base64
import json
import sqlite3
from pathlib import Path

import httpx
import pytest
from conftest import send, snapshot
from fastapi.testclient import TestClient
from m3_support import DONE, Chunks, answer, frame, install

from shida_core import models as m
from shida_core.interview import coding, visual
from shida_core.providers.openai_llm import PROBE_PNG, Timeouts
from shida_core.providers.registry import Capability
from shida_core.storage import db

VISION = "/v1/providers/vision"
POST = "/v1/visual-submissions"
PNG = dict(mimeType="image/png", width=1, height=1, dataBase64=PROBE_PNG)
BODY = ("1. 题意与关键条件\n两数之和，允许重复值\n2. 解法切入\n哈希表\n"
        "3. 完整代码实现\n```python\ndef solve(a,t):\n    seen={}\n"
        "    for i,x in enumerate(a):\n        if t-x in seen: return seen[t-x],i\n"
        "        seen[x]=i\n```\n4. 复杂度与边界自查\nO(n)，重复值用不同下标，仅推演未实际运行")


def batch(sid: str, **options: object) -> dict:
    """显式覆盖字段以模拟重放、冲突和恶意输入。"""
    return {**dict(commandId="cmd", batchId="batch", sessionId=sid, grantVersion=1,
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
            frame("<!"), frame("-- stem: 两数之和，允许重复值 "), frame("-->\n" + BODY), DONE
        ))

    adapter = client.app.state.core.providers.model(Capability.VISION)
    adapter.transport = httpx.MockTransport(respond)
    assert adapter.timeouts == Timeouts(20, 20, 90)
    response = client.put(VISION, json={"preset": "qwen", "apiKey": "visual-test"})
    assert response.json()["model"] == "qwen2.5-vl-72b-instruct"
    assert "visual-test" not in response.text
    return captured


def test_slots_and_grants(client: TestClient, sid: str, calls: list[dict]) -> None:
    """LLM-03 / VIS-03：探测为合成图，切模型或地址均撤权。"""
    chat = install(client)
    assert client.post(VISION + "/probe").json()["ok"]
    assert calls.pop()["messages"][0]["content"][1]["image_url"]["url"].endswith(PROBE_PNG)
    send(client, "Question.Ask", sid, {"text": "普通提问"})
    assert answer(client, sid)["status"] == "completed"
    assert chat[0]["model"] == "deepseek-chat" and not calls
    assert client.get("/v1/providers/embedding").json()["mode"] == "local"
    assert client.post(POST, json=batch(sid)).status_code == 403
    grant(client, sid)
    assert client.put(VISION, json={"preset": "qwen", "model": "vl-max"}).is_success
    assert not snapshot(client, sid)["grants"]
    grant(client, sid)
    assert client.post(POST, json=batch(sid)).status_code == 403
    config = dict(preset="custom", baseUrl="http://other.invalid", model="vl-max", apiKey="new-key")
    assert client.put(VISION, json=config).status_code == 400
    assert snapshot(client, sid)["grants"]
    config["baseUrl"] = "https://other.invalid"
    assert client.put(VISION, json=config).is_success
    assert not snapshot(client, sid)["grants"] and not calls


def test_batch(client: TestClient, sid: str, calls: list[dict], monkeypatch: pytest.MonkeyPatch) -> None:
    """VIS-02/04/06、IPC-01：一批一题，注释跨片，不检索，重答不重传。"""
    grant(client, sid)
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
    assert version["text"] == version["extractedStem"] == "两数之和，允许重复值"
    assert len(version["answers"]) == len(calls) == 1
    assert len(calls[0]["messages"][1]["content"]) == 4
    assert "严禁" in calls[0]["messages"][0]["content"]
    assert PROBE_PNG not in json.dumps(state)
    dump = client.portal.call(lambda: "\n".join(core.store.db.iterdump()))
    assert PROBE_PNG not in dump
    qid = question["questionId"]
    send(client, "Answer.Retry", sid, {"questionId": qid, "codeLanguage": "Go"})
    assert answer(client, sid)["codeLanguage"] == "Go"
    send(client, "Question.Ask", sid, {"text": "解释第 3 行", "parentQuestionId": qid})
    assert answer(client, sid)["status"] == "completed"
    for request in calls[1:]:
        text = request["messages"][1]["content"]
        assert isinstance(text, str) and "两数之和" in text and "base64" not in text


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


@pytest.mark.parametrize("prefix", ["", "<!-- stem: "])
def test_no_image_echo(client: TestClient, sid: str, calls: list[dict], prefix: str) -> None:
    """异常兼容端点跨帧回显请求时不将原图写入正文、摘要或事件。"""
    grant(client, sid)
    vision = client.app.state.core.providers.model(Capability.VISION)
    vision.transport = httpx.MockTransport(lambda _: httpx.Response(
        200, stream=Chunks(frame(prefix + PROBE_PNG[:15]), frame(PROBE_PNG[15:] + " -->"), DONE),
    ))
    assert client.post(POST, json=batch(sid)).is_success
    result = answer(client, sid)
    assert result["status"] == "failed" and not result["sourceText"]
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
        assert [r[0] for r in store.db.execute("SELECT version FROM schema_migrations ORDER BY version")] == [1, 2, 3, 4, 5]
        store.db.close()
