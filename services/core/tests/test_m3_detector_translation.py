"""QUE-01 至 QUE-03、TRN-01：走协调器真实事务和传输，确定性控制并发边界。"""

import asyncio
import json
from collections.abc import AsyncIterator
from uuid import uuid4

import httpx
import pytest
import test_asr
from conftest import send, snapshot
from fastapi.testclient import TestClient
from m3_support import DONE, Chunks, answer, frame, install, wait
from test_asr import LocalAsr, start

from shida_core import models as m
from shida_core.storage.db import now

# 将 M2 的回环夹具注册到本测试模块，避免重复实现模拟识别服务。
asr = test_asr.asr


def emit(
    client: TestClient, sid: str, text: str, source: str = "system"
) -> str:
    """注入定稿入口而不是直接改表，以便覆盖全部提交后副作用。"""
    identifier = uuid4().hex
    segment = m.TranscriptSegment(
        session_id=sid,
        segment_id=identifier,
        source=source,
        item_id=identifier,
        start_ms=0,
        end_ms=20,
        occurred_at=now(),
        revision=1,
        is_final=True,
        track_epoch=1,
        text=text,
    )
    client.portal.call(client.app.state.core.finalize_segment, segment)
    return identifier


def settle(client: TestClient) -> None:
    """等待所有已登记的合并窗口或预览结束，避免靠猜测 sleep 断言无调用。"""

    async def drain() -> None:
        """在服务事件循环内收集计时器句柄。"""
        detector = client.app.state.core.detector
        await asyncio.wait_for(
            asyncio.gather(*detector._jobs, return_exceptions=True), 2
        )

    client.portal.call(drain)


def package_session(client: TestClient, mode: str = "auto") -> str:
    """只给当前包绑定一条证据，用于验证追问与候选都能定位上题主干。"""
    doc = client.post(
        "/v1/library/documents", json={"text": "Redis 缓存"}
    ).json()
    package = client.post(
        "/v1/packages",
        json={
            "documentVersionIds": [doc["versionId"]],
            "defaultTriggerMode": mode,
            "hotwords": [
                {"wrongTerm": "red is", "rightTerm": "Redis", "localOnly": True}
            ],
        },
    ).json()
    return send(
        client, "Session.Start", payload={"packageId": package["packageId"]}
    )["sessionId"]


def test_que01_merge_followup(client: TestClient) -> None:
    """寒暄、未完句、麦克风、双句合并、正式父题及跨句检索。"""
    sid = package_session(client)
    requests = install(client)
    core = client.app.state.core
    assert core.detector.merge_seconds == 0.3
    core.detector.merge_seconds = 0.08
    for text in [
        "你好",
        "喂喂能听到吗？",
        "嗯好的明白",
        "谢谢",
        "关于这个",
        "你刚刚提到",
        "比如说",
        "请介绍一下……",
        "我想问一下",
    ]:
        emit(client, sid, text)
    emit(client, sid, "为什么要用 MySQL？", "mic")
    settle(client)
    assert not requests and not snapshot(client, sid)["questions"]
    first = emit(client, sid, "介绍一下你负责的模块")
    second = emit(client, sid, "特别是 Redis 部分")
    settle(client)
    result = answer(client, sid)
    (question,) = snapshot(client, sid)["questions"]
    assert question["triggerSource"] == "auto"
    assert (
        question["versions"][0]["text"]
        == "介绍一下你负责的模块 特别是 Redis 部分"
    )
    assert len(requests) == 1
    content = requests[0]["messages"][1]["content"]
    assert "候选人: 为什么要用 MySQL？" in content
    assert "MySQL" not in content.split("<question>")[-1]
    ids = client.portal.call(
        lambda: [
            r[0]
            for r in core.store.db.execute(
                "SELECT segment_id FROM question_segments WHERE question_id=?",
                (result["questionId"],),
            )
        ]
    )
    assert set(ids) == {first, second}
    emit(client, sid, "那如果数据涨到一亿呢？")
    settle(client)
    followup = answer(client, sid)
    assert followup["citations"][0]["snippet"] == "Redis 缓存"
    newer = snapshot(client, sid)["questions"][-1]
    assert (
        newer["kind"] == "followup"
        and newer["parentQuestionId"] == result["questionId"]
    )
    assert "<parent>" in requests[-1]["messages"][1]["content"]
    emit(client, sid, "线上怎么验证？")
    settle(client)
    assert answer(client, sid)["citations"][0]["snippet"] == "Redis 缓存"
    assert snapshot(client, sid)["questions"][-1]["parentQuestionId"] == newer["questionId"]
    for _ in range(43):
        emit(client, sid, "本人背景", "mic")
    assert len(core.detector.window) == 40 and len(requests) == 3


def test_llm02_dual_asr_isolation(
    client: TestClient, sid: str, asr: LocalAsr
) -> None:
    """只配语音时生成故障不借用 ASR 通道，双轨仍然接收定稿。"""
    start(client, sid, "system")
    first = asr.ready(0)
    start(client, sid, "mic")
    second = asr.ready(1)
    send(client, "Question.Ask", sid, {"text": "不能发给语音服务"})
    assert answer(client, sid)["status"] == "failed"
    asr.sentence(first, "系统声仍工作", 10)
    asr.sentence(second, "麦克风仍工作", 20)
    wait(lambda: len(snapshot(client, sid)["segments"]) == 2)
    assert len(asr.peers) == 2
    assert all(
        "不能发给语音服务" not in str(peer.messages) for peer in asr.peers
    )


def test_que01_asr_hotwords(client: TestClient, asr: LocalAsr) -> None:
    """用真实回环 ASR 协议验证双轨纠错、重复定稿幂等与人工覆盖。"""
    sid = package_session(client, "semi")
    core = client.app.state.core
    core.detector.merge_seconds = 0.025
    start(client, sid, "system")
    system = asr.ready(0)
    start(client, sid, "mic")
    mic = asr.ready(1)
    asr.sentence(mic, "讲讲 red is", 20)
    asr.sentence(system, "讲讲 red is", 30)
    asr.sentence(system, "重复？", 30)
    wait(lambda: len(snapshot(client, sid)["segments"]) == 2)
    settle(client)
    state = snapshot(client, sid)
    assert [s["text"] for s in state["segments"]] == ["讲讲 Redis"] * 2
    (candidate,) = state["candidates"]
    assert candidate["text"] == "讲讲 Redis" and candidate["evidencePreview"]
    raw = client.portal.call(
        lambda: [
            tuple(r)
            for r in core.store.db.execute(
                "SELECT raw_text,current_text,editor FROM segments JOIN segment_revisions USING(segment_id)"
            )
        ]
    )
    assert raw == [("讲讲 red is", "讲讲 Redis", "hotword")] * 2
    segment = state["segments"][0]
    edited = send(
        client,
        "Transcript.Correct",
        sid,
        {
            "segmentId": segment["segmentId"],
            "expectedRevision": 1,
            "text": "人工修改？",
        },
    )
    assert edited["result"]["revision"] == 2
    settle(client)
    assert len(snapshot(client, sid)["candidates"]) == 1


class Delayed(httpx.AsyncByteStream):
    """先交付一段正文，再模拟不配合取消的网络层，强行送回旧帧。"""

    def __init__(self) -> None:
        self.started = False
        self.cancelled = False
        self.release = asyncio.Event()

    async def __aiter__(self) -> AsyncIterator[bytes]:
        """已经取消的请求也可能从缓冲区读到最后一段。"""
        yield frame("前半段")
        self.started = True
        try:
            await self.release.wait()
        except asyncio.CancelledError:
            self.cancelled = True
        yield frame("迟到正文") + DONE


@pytest.mark.parametrize("confirm", [False, True])
def test_que02_manual_preempts_auto(client: TestClient, confirm: bool) -> None:
    """提交无效 B 不取消 A；有效手动或确认 B 同事务终止 A，迟到帧无效。"""
    sid = package_session(client, "semi" if confirm else "auto")
    core = client.app.state.core
    core.detector.merge_seconds = 0.02
    stream = Delayed()

    def respond(request: httpx.Request) -> httpx.Response:
        """只阻塞自动题，第二个网络请求立即完成。"""
        if "<question>自动问题" in json.loads(request.content)["messages"][1]["content"]:
            return httpx.Response(200, stream=stream)
        return httpx.Response(200, stream=Chunks(frame("新回答"), DONE))

    requests = install(client, respond)
    if confirm:
        emit(client, sid, "讲讲混合检索怎么做的")
        settle(client)
        pending = snapshot(client, sid)["candidates"][0]
        send(client, "Session.SetMode", sid, {"triggerMode": "auto"})
    emit(client, sid, "自动问题怎么验证？")
    wait(lambda: stream.started)
    send(
        client,
        "Question.Ask",
        sid,
        {"text": "无效", "segmentIds": ["missing"]},
        400,
    )
    assert not stream.cancelled
    if confirm:
        send(
            client,
            "Question.Confirm",
            sid,
            {"candidateId": pending["candidateId"]},
        )
    else:
        send(client, "Question.Ask", sid, {"text": "主动提问"})
    wait(lambda: stream.cancelled)
    assert answer(client, sid)["sourceText"] == "新回答"
    old = answer(client, sid, 0)
    assert old["status"] == "superseded" and old["sourceText"] == "前半段"
    assert len(requests) == 2
    events = client.portal.call(core.store.replay, sid, 0, core.epoch)
    final = [e.root.payload for e in events if e.root.type == "Answer.Finished"]
    assert [e.status for e in final] == ["superseded", "completed"]


@pytest.mark.parametrize("confirm", [False, True])
def test_que02_auto_waits_for_confirmation(
    client: TestClient, confirm: bool
) -> None:
    """自动遇到活跃的手动或候选确认任务只留候选，结束后不自动补发。"""
    sid = package_session(client, "semi" if confirm else "auto")
    stream = Delayed()
    requests = install(client, lambda _: httpx.Response(200, stream=stream))
    client.app.state.core.detector.merge_seconds = 0.02
    if confirm:
        emit(client, sid, "说说你们的架构")
        settle(client)
        pending = snapshot(client, sid)["candidates"][0]
        send(
            client,
            "Question.Confirm",
            sid,
            {"candidateId": pending["candidateId"]},
        )
        send(client, "Session.SetMode", sid, {"triggerMode": "auto"})
    else:
        send(client, "Question.Ask", sid, {"text": "手动 A"})
    wait(lambda: stream.started)
    emit(client, sid, "讲讲 Redis 缓存怎么做的")
    settle(client)
    state = snapshot(client, sid)
    (candidate,) = [
        item for item in state["candidates"] if item["status"] == "pending"
    ]
    assert candidate["evidencePreview"]
    assert state["questionCount"] == 1 and not stream.cancelled
    client.portal.call(stream.release.set)
    assert answer(client, sid)["status"] == "completed"
    settle(client)
    assert len(requests) == 1 and snapshot(client, sid)["questionCount"] == 1


def test_que03_mode_barrier(client: TestClient) -> None:
    """模式切换取消合并器；半自动只留本地预览，恢复自动不消费历史。"""
    sid = package_session(client)
    core = client.app.state.core
    requests = install(client)
    emit(client, sid, "说说你们的架构")
    send(client, "Session.SetMode", sid, {"triggerMode": "manual"})
    emit(client, sid, "完全手动怎么做的？")
    settle(client)
    assert not snapshot(client, sid)["candidates"] and not requests
    send(client, "Session.SetMode", sid, {"triggerMode": "auto"})
    emit(client, sid, "介绍一下你负责的模块")
    send(client, "Session.SetMode", sid, {"triggerMode": "semi"})
    core.detector.merge_seconds = 0.025
    emit(client, sid, "讲讲 Redis 的架构")
    settle(client)
    (pending,) = snapshot(client, sid)["candidates"]
    assert pending["evidencePreview"] and not requests
    send(client, "Session.SetMode", sid, {"triggerMode": "auto"})
    settle(client)
    assert not requests
    emit(client, sid, "说说你们的架构")
    settle(client)
    assert answer(client, sid)["status"] == "completed"
    assert len(requests) == 1 and snapshot(client, sid)["candidates"] == [
        pending
    ]


def test_trn01_new_system_only(client: TestClient) -> None:
    """翻译仅用冻结术语，打开不补旧句，不翻麦克风，译文不再判题。"""
    package = client.post("/v1/packages", json={
        "glossary": [{"term": "GR\nPO", "note": "禁止外发备注"}],
    }).json()
    sid = send(client, "Session.Start", payload={"packageId": package["packageId"]})["sessionId"]
    requests = install(
        client,
        lambda _: httpx.Response(
            200, stream=Chunks(frame("介绍一下你的项目？"), DONE)
        ),
        translationModel="translation-only",
    )
    emit(client, sid, "旧句")
    assert not requests
    send(
        client,
        "Translation.SetEnabled",
        sid,
        {"enabled": True, "targetLanguage": "en-US"},
    )
    emit(client, sid, "麦克风", "mic")
    segment = emit(client, sid, "新定稿")
    wait(lambda: snapshot(client, sid)["translations"])
    settle(client)
    state = snapshot(client, sid)
    assert (
        state["translations"] == {segment: "介绍一下你的项目？"}
        and not state["questions"]
    )
    assert len(requests) == 1 and requests[0]["model"] == "translation-only"
    assert requests[0]["messages"][1]["content"] == "新定稿"
    prompt = requests[0]["messages"][0]["content"]
    assert "GRPO" in prompt and "禁止外发备注" not in prompt
    core = client.app.state.core
    events = client.portal.call(core.store.replay, sid, 0, core.epoch)
    assert [e.root.type for e in events].count("Transcript.Translated") == 1
    send(
        client,
        "Transcript.Correct",
        sid,
        {"segmentId": segment, "expectedRevision": 1, "text": "人工更正"},
    )
    assert not snapshot(client, sid)["translations"]
    assert len(requests) == 1


@pytest.mark.parametrize(
    "operation", ["disable", "Session.End", "Session.EmergencyStop"]
)
def test_trn01_late_discard(
    client: TestClient, sid: str, operation: str
) -> None:
    """开关代次独立于布尔值，即使快速关后重开，也拒绝取消前积压的译文。"""
    stream = Delayed()
    requests = install(client, lambda _: httpx.Response(200, stream=stream))
    send(client, "Translation.SetEnabled", sid, {"enabled": True})
    emit(client, sid, "只翻这一句")
    wait(lambda: stream.started)
    if operation == "disable":
        send(client, "Translation.SetEnabled", sid, {"enabled": False})
        send(client, "Translation.SetEnabled", sid, {"enabled": True})
    else:
        send(client, operation, sid)
    wait(lambda: stream.cancelled)
    core = client.app.state.core
    wait(lambda: not core.translator._jobs)
    assert requests[0]["model"] == "deepseek-chat"
    assert not snapshot(client, sid)["translations"]
    assert (
        client.portal.call(
            lambda: core.store.db.execute(
                "SELECT count(*) FROM session_events WHERE type='Transcript.Translated'"
            ).fetchone()[0]
        )
        == 0
    )


def test_trn01_failure_isolated(client: TestClient, sid: str) -> None:
    """未配模型时不发请求；翻译失败后仍然保留定稿并正常自动答题。"""
    send(client, "Translation.SetEnabled", sid, {"enabled": True})
    emit(client, sid, "没有服务")
    core = client.app.state.core
    assert not core.translator._jobs

    def respond(request: httpx.Request) -> httpx.Response:
        """只有翻译模型失败。"""
        if json.loads(request.content)["model"] == "translation":
            return httpx.Response(503)
        return httpx.Response(200, stream=Chunks(frame("回答成功"), DONE))

    requests = install(client, respond, translationModel="translation")
    core.detector.merge_seconds = 0.02
    emit(client, sid, "讲讲混合检索怎么做的")
    settle(client)
    assert answer(client, sid)["sourceText"] == "回答成功"
    assert len(requests) == 2 and len(snapshot(client, sid)["segments"]) == 2
    assert not snapshot(client, sid)["translations"]
