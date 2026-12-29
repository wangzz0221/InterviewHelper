"""M4.2 端到端回归。所有资料均为内存构造，外发请求由测试传输截获。"""

from conftest import send
from fastapi.testclient import TestClient
from m3_support import answer, install


def test_no_implicit_persistence(client: TestClient) -> None:
    """临时意图不能被降级为持久会话，跳过预检也一样。"""
    config = {"ephemeral": True}
    check = send(client, "Session.Preflight", payload=config)["result"]
    assert any("临时会话" in item for item in check["blockers"])
    failed = send(client, "Session.Start", payload=config, status=400)
    assert failed["code"] == "INVALID_ARGUMENT"
    assert client.get("/v1/sessions").json() == []


def test_replay_obeys_revocation(client: TestClient) -> None:
    """原回执和历史事件保留任务坐标，重复查询和重放均不能取回已撤销的摘录。"""
    install(client)
    doc = client.post(
        "/v1/library/documents",
        json={"text": "Redis 缓存命中率内部数据", "docKind": "project"},
    ).json()
    sid = send(client, "Session.Start", payload={"useAllDocuments": True})["sessionId"]
    task = send(client, "Question.Ask", sid, {"text": "介绍 Redis 缓存"})["result"]
    assert answer(client, sid)["status"] == "completed"
    payload = {"taskId": task["taskId"]}
    saved = send(client, "Answer.Cancel", sid, payload, commandId="original")
    assert "内部数据" in saved["result"]["citations"][0]["snippet"]
    path = "/v1/library/documents/" + doc["documentId"] + "/revoke"
    assert client.post(path).status_code == 200
    read = client.get("/v1/commands/original").json()
    assert read == send(client, "Answer.Cancel", sid, payload, commandId="original")
    assert read["committedSeq"] == saved["committedSeq"]
    assert read["result"]["citations"][0]["revoked"]
    assert "内部数据" not in str(read)
    core = client.app.state.core
    events = client.portal.call(core.store.replay, sid, 0, core.epoch)
    finished = [event.root for event in events if event.root.type == "Answer.Finished"]
    assert finished and finished[0].payload.citations[0].snippet == ""


def test_practice_reanalysis(client: TestClient) -> None:
    """重排 JD 保留同题记录，移除旧考点后仍保留已经掌握的题目。"""
    item = client.post("/v1/packages", json={"rawJd": "熟悉 Redis；掌握 Kafka"}).json()
    path = "/v1/packages/" + item["packageId"]
    first = client.post(path + "/analyze").json()
    assert "analysisSource" not in first
    questions = first["predictedQuestions"]
    questions[0]["mastered"] = True
    duplicate = {**questions[0], "mastered": False, "qaId": "duplicate"}
    saved = client.put(path, json={
        "predictedQuestions": [*questions, duplicate],
        "rawJd": "掌握 Kafka；熟悉 Redis",
    })
    assert saved.status_code == 200
    second = client.post(path + "/analyze").json()
    matching = [q for q in second["predictedQuestions"] if q["question"] == questions[0]["question"]]
    assert len(matching) == 1
    assert matching[0]["qaId"] == questions[0]["qaId"] and matching[0]["mastered"]
    client.put(path, json={"rawJd": "了解 Linux"})
    third = client.post(
        path + "/analyze", json={"useLlm": False, "includeSource": True}
    ).json()
    assert third["analysisSource"] == "local"
    assert questions[0] in third["predictedQuestions"]
    assert "analysisSource" not in client.get(path).json()


def test_intro_to_coding_does_not_leak(client: TestClient) -> None:
    """同一问题改成代码题后，即使问题类型已更新，旧自我介绍也不能出站。"""
    requests = install(client)
    item = client.post("/v1/packages", json={"selfIntro": {"sec60": "个人专稿标记"}}).json()
    sid = send(client, "Session.Start", payload={"packageId": item["packageId"]})["sessionId"]
    sent = send(client, "Question.Ask", sid, {"text": "请做30秒自我介绍"})
    assert answer(client, sid)["sourceText"] == "个人专稿标记"
    assert not requests
    send(client, "Question.Edit", sid, {
        "questionId": sent["result"]["questionId"], "text": "写一个算法题，求两数之和"
    })
    assert answer(client, sid)["status"] == "completed"
    assert len(requests) == 1
    system, prompt = requests[0]["messages"]
    assert "4–6" in system["content"] and "推导依据" in system["content"]
    assert "上轮解答" in prompt["content"] and "个人专稿标记" not in str(requests)
