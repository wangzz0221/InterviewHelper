"""在真实回环 WebSocket 上验证 ASR-01 至 ASR-06，不触碰声卡或云账号。"""

import base64
import json
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from typing import TypeVar

import pytest
from conftest import send, snapshot
from fastapi.testclient import TestClient
from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed

from shida_core.audio import manager
from shida_core.audio.pipeline import FRAME_BYTES, FRAME_MS
from shida_core.providers.doubao_asr import MODEL, Recognition

_KEY = "fixture-key-7261"
_PREFIX = "conversation.item.input_audio_transcription."
_T = TypeVar("_T")


def wait_for(read: Callable[[], _T], timeout: float = 3) -> _T:
    """每次等待都设截止时间，协议回归不能挂住整个测试进程。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(0.01)
    raise AssertionError("未在时限内观察到预期状态")


class Peer:
    """保存单个连接收到的上行事件，按测试脚本控制响应。"""

    def __init__(self, socket: ServerConnection) -> None:
        self.socket = socket
        self.messages: list[dict] = []
        self.frames: list[bytes] = []
        self.frame_times: list[float] = []
        self.closed = False
        self.disconnected = False
        self.hang = False
        self.tail = ""

    async def emit(self, kind: str, **fields: object) -> None:
        """直接下发官方协议结构，避免与被测适配器共享序列化逻辑。"""
        await self.socket.send(json.dumps({"type": kind, **fields}))

    async def run(self) -> None:
        """先等待测试允许创建，检查等待期间没有偷发音频。"""
        try:
            self.messages.append(json.loads(await self.socket.recv()))
            async for raw in self.socket:
                data = json.loads(raw)
                self.messages.append(data)
                if data["type"] == "session.close":
                    self.closed = True
                    if not self.hang:
                        if self.tail:
                            await self.emit(
                                _PREFIX + "completed",
                                item_id="tail",
                                transcript=self.tail,
                            )
                        await self.emit("session.closed")
                elif data["type"] == "input_audio_buffer.append":
                    self.frame_times.append(time.monotonic())
                    self.frames.append(
                        base64.b64decode(data["audio"], validate=True)
                    )
        except ConnectionClosed:
            pass
        finally:
            self.disconnected = True


class LocalAsr:
    """运行在服务测试事件循环上的本地模拟识别服务。"""

    def __init__(self, client: TestClient) -> None:
        assert client.portal
        self.call = client.portal.call
        self.client = client
        self.peers: list[Peer] = []

    async def start(self) -> str:
        self.server = await serve(
            self._accept, "127.0.0.1", 0, close_timeout=0.2
        )
        return f"ws://127.0.0.1:{self.server.sockets[0].getsockname()[1]}/asr"

    async def _accept(self, socket: ServerConnection) -> None:
        peer = Peer(socket)
        self.peers.append(peer)
        await peer.run()

    async def stop(self) -> None:
        self.server.close()
        await self.server.wait_closed()

    def peer(self, index: int, *, silence_duration_ms: int = 800) -> Peer:
        """校验鉴权位置及真实 session.create 嵌套结构。"""
        wait_for(lambda: len(self.peers) > index and self.peers[index].messages)
        peer = self.peers[index]
        request = peer.socket.request
        assert (
            request
            and request.path == "/asr"
            and request.headers["X-Api-Key"] == _KEY
        )
        create = peer.messages[0]
        assert create["type"] == "session.create" and create["event_id"]
        assert create["session"] == {
            "type": "transcription",
            "audio": {
                "input": {
                    "format": {"type": "pcm", "rate": 16000},
                    "transcription": {"model": MODEL},
                    "turn_detection": {
                        "type": "server_vad",
                        "silence_duration_ms": silence_duration_ms,
                    },
                }
            },
        }
        return peer

    def emit(self, peer: Peer, kind: str, **fields: object) -> None:
        self.call(lambda: peer.emit(kind, **fields))

    def ready(self, index: int) -> Peer:
        peer = self.peer(index)
        self.emit(peer, "session.created")
        wait_for(lambda: peer.frames)
        return peer

    def sentence(
        self, peer: Peer, text: str, start: int, item: str = "same"
    ) -> None:
        """同一 item_id 可以来自不同连接，必须按连接隔离。"""
        self.emit(
            peer,
            "input_audio_buffer.speech_started",
            item_id=item,
            audio_start_ms=start,
        )
        self.emit(
            peer,
            "input_audio_buffer.speech_stopped",
            item_id=item,
            audio_end_ms=start + 50,
        )
        self.emit(peer, _PREFIX + "completed", item_id=item, transcript=text)


@pytest.fixture
def asr(client: TestClient) -> Iterator[LocalAsr]:
    """测试夹具只向回环端口注入虚构凭据。"""
    server = LocalAsr(client)
    endpoint = server.call(server.start)
    try:
        response = client.put(
            "/v1/providers/asr", json={"apiKey": _KEY, "endpoint": endpoint}
        )
        assert response.status_code == 200 and _KEY not in response.text
        yield server
    finally:
        server.call(server.stop)


def start(client: TestClient, sid: str, source: str) -> dict:
    return send(
        client, "Track.Start", sid, {"source": source, "mockMode": True}
    )


def track(client: TestClient, sid: str, source: str) -> dict:
    return next(
        t for t in snapshot(client, sid)["tracks"] if t["source"] == source
    )


class _SilentSource(manager.MockAudioSource):
    """模拟设备仍在线但没有音频回调，仅在测试显式注入时产帧。"""

    def _capture(self) -> None:
        self._ready.set()
        self.stopped.wait()


def test_loopback_keepalive(
    client: TestClient, sid: str, asr: LocalAsr, monkeypatch: pytest.MonkeyPatch
) -> None:
    """在同一连接内验证静音、真实音频、再次静音和有界尾帧收尾。"""
    monkeypatch.setattr(manager, "MockAudioSource", _SilentSource)
    start(client, sid, "system")
    peer = asr.peer(0)
    asr.emit(peer, "session.created")
    wait_for(lambda: len(peer.frames) >= 6, timeout=1.5)
    silence = bytes(FRAME_BYTES)
    assert peer.frames[:6] == [silence] * 6
    # 用多个周期的平均值容纳 Windows 定时器抖动，仍能发现空转或突发发送。
    period = (peer.frame_times[5] - peer.frame_times[0]) / 5
    assert 0.8 * FRAME_MS <= period * 1000 <= 1.6 * FRAME_MS
    tracks = client.app.state.core.tracks
    run = tracks.active["system"]
    assert run.capture
    voice = b"\x00\x10" * (FRAME_BYTES // 2)
    asr.call(run.capture.pipeline.feed, voice * 5)
    wait_for(lambda: track(client, sid, "system")["level"] == 0.125)
    wait_for(lambda: peer.frames.count(voice) == 5)
    wait_for(lambda: track(client, sid, "system")["level"] == 0)
    first = peer.frames.index(voice)
    assert peer.frames[first : first + 5] == [voice] * 5
    assert peer.frames[-1] == silence
    assert (
        asr.call(lambda: tracks.latest[("system", "")][1].root.payload.level)
        == 0
    )

    # 停止前仅交给采集端不足一帧的真实尾音；生产者退出后补齐再发。
    asr.call(run.capture.pipeline.feed, voice[:160])
    peer.tail = "静音前最后一句"
    result = send(client, "Track.Stop", sid, {"source": "system"})["result"]
    assert result["status"] == "stopped" and "gapReason" not in result
    assert peer.frames[-1] == voice[:160] + bytes(FRAME_BYTES - 160)
    assert run.sent_ms == len(peer.frames) * FRAME_MS
    assert peer.closed and peer.messages[-1]["type"] == "session.close"
    assert len(asr.peers) == 1
    assert snapshot(client, sid)["segments"][0]["text"] == peer.tail


def test_silent_drain_and_mic_isolation(
    client: TestClient, sid: str, asr: LocalAsr, monkeypatch: pytest.MonkeyPatch
) -> None:
    """仅回环补静音；两路均无回调时也能正常结束且只发一次关闭事件。"""
    monkeypatch.setattr(manager, "MockAudioSource", _SilentSource)
    start(client, sid, "system")
    system = asr.peer(0)
    asr.emit(system, "session.created")
    start(client, sid, "mic")
    mic = asr.peer(1)
    asr.emit(mic, "session.created")
    wait_for(lambda: track(client, sid, "mic")["status"] == "running")
    time.sleep(0.25)
    assert len(system.frames) >= 3 and not mic.frames
    send(client, "Session.End", sid)
    for peer in (system, mic):
        kinds = [event["type"] for event in peer.messages]
        assert (
            kinds[-1] == "session.close" and kinds.count("session.close") == 1
        )
    assert not mic.frames
    assert all("gapReason" not in t for t in snapshot(client, sid)["tracks"])


def test_custom_silence_duration(
    client: TestClient, sid: str, asr: LocalAsr
) -> None:
    """配置经 HTTP 注入后，两条独立连接都应使用新阈值，而非写死默认值。"""
    path = "/v1/providers/asr"
    endpoint = client.get(path).json()["endpoint"]
    response = client.put(
        path,
        json={"apiKey": _KEY, "endpoint": endpoint, "silenceDurationMs": 650},
    )
    assert response.status_code == 200
    for index, source in enumerate(("system", "mic")):
        start(client, sid, source)
        peer = asr.peer(index, silence_duration_ms=650)
        asr.emit(peer, "session.created")
        wait_for(lambda: peer.frames)
    send(client, "Session.End", sid)


def test_asr01_parallel(client: TestClient, sid: str, asr: LocalAsr) -> None:
    """双路先系统声后麦克风，等待确认、不串音、跨轨按语音时间排序。"""
    start(client, sid, "system")
    start(client, sid, "mic")
    peer = asr.peer(0)
    time.sleep(0.14)
    assert len(asr.peers) == len(peer.messages) == 1
    system, mic = asr.ready(0), asr.ready(1)
    assert system.frames[0] == b"\x00\x10" * 960
    assert mic.frames[0] == b"\x00\x20" * 960
    asr.sentence(system, "对方", 2000)
    asr.sentence(mic, "本人", 20)
    wait_for(lambda: len(snapshot(client, sid)["segments"]) == 2)
    first, second = snapshot(client, sid)["segments"]
    assert [(s["source"], s["text"]) for s in (first, second)] == [
        ("mic", "本人"),
        ("system", "对方"),
    ]
    assert first["startMs"] < second["startMs"]
    assert all(s["endMs"] - s["startMs"] == 50 for s in (first, second))
    assert first["segmentId"] != second["segmentId"]
    send(client, "Session.End", sid)
    assert system.closed and mic.closed


def test_asr02_partial_and_correction(
    client: TestClient, sid: str, asr: LocalAsr
) -> None:
    """临时句完整替换、定稿不可逆、编辑乐观锁及持久事件回放。"""
    payload = {"source": "system", "mockMode": True}
    receipt = send(client, "Track.Start", sid, payload, commandId="one")
    peer = asr.ready(0)
    assert send(client, "Track.Start", sid, payload, commandId="one") == receipt
    assert len(asr.peers) == 1
    head = snapshot(client, sid)["committedSeq"]
    with client.websocket_connect(
        f"/v1/events?sessionId={sid}&afterSeq={head}"
    ) as ws:
        level = ws.receive_json()
        assert level["type"] == "Track.Level" and "committedSeq" not in level
        assert level["payload"]["level"] == 0.125
        ids = []
        for text in ["临", "临时整句"]:
            asr.emit(
                peer,
                _PREFIX + "partial",
                item_id="same",
                partial_transcript=text,
            )
            for _ in range(8):
                event = ws.receive_json()
                if event["type"] == "Transcript.Partial":
                    break
            assert (
                event["payload"]["text"] == text and "committedSeq" not in event
            )
            ids.append(event["payload"]["segmentId"])
        asr.emit(peer, "conversation.item.done", item_id="same")
        assert snapshot(client, sid)["committedSeq"] == head
        asr.sentence(peer, "最终句", 12)
        asr.emit(peer, _PREFIX + "completed", item_id="same", transcript="重复")
        asr.emit(
            peer, _PREFIX + "partial", item_id="same", partial_transcript="迟到"
        )
        for _ in range(8):
            event = ws.receive_json()
            if event["type"] != "Track.Level":
                break
        assert event["type"] == "Transcript.Finalized"
        assert ids == [event["payload"]["segmentId"]] * 2
        assert event["committedSeq"] == head + 1
        assert ws.receive_json()["type"] == "Track.Level"
    snap = snapshot(client, sid)
    assert snap["committedSeq"] == head + 1
    assert [s["text"] for s in snap["segments"]] == ["最终句"]
    edit = {"segmentId": ids[0], "expectedRevision": 1, "text": "修订"}
    corrected = send(client, "Transcript.Correct", sid, edit, commandId="edit")
    assert corrected["result"]["revision"] == 2
    assert (
        send(client, "Transcript.Correct", sid, edit, commandId="edit")
        == corrected
    )
    assert (
        send(client, "Transcript.Correct", sid, edit, 409)["code"] == "CONFLICT"
    )
    with client.websocket_connect(
        f"/v1/events?sessionId={sid}&afterSeq={head}"
    ) as ws:
        assert ws.receive_json()["type"] == "Transcript.Finalized"
        assert ws.receive_json()["type"] == "Transcript.Corrected"
    assert snapshot(client, sid)["segments"] == [corrected["result"]]
    send(client, "Session.End", sid)


def test_queue_gap(
    client: TestClient, sid: str, asr: LocalAsr, monkeypatch: pytest.MonkeyPatch
) -> None:
    """模拟消费者短暂停顿，验证队列缺口区间和转写时间补偿。"""

    class BurstSource(manager.MockAudioSource):
        """首批模拟数据在主循环启动消费前填满队列。"""

        def _capture(self) -> None:
            self.pipeline.feed(bytes(1920 * 55))
            super()._capture()

    monkeypatch.setattr(manager, "MockAudioSource", BurstSource)
    start(client, sid, "system")
    peer = asr.ready(0)
    core = client.app.state.core
    run = core.tracks.active["system"]
    assert run.capture
    wait_for(lambda: track(client, sid, "system").get("gapReason"))
    gap = asr.call(
        lambda: core.store.db.execute(
            "SELECT started_at_ms, ended_at_ms FROM track_intervals "
            "WHERE session_id=? AND status='gap'",
            (sid,),
        ).fetchone()
    )
    assert gap[1] - gap[0] >= 300
    asr.sentence(peer, "缺口后", 1000)
    segment = wait_for(lambda: snapshot(client, sid)["segments"])[0]
    assert segment["startMs"] >= run.origin + 1300
    send(client, "Session.EmergencyStop", sid)


def test_asr03_reconnect(client: TestClient, sid: str, asr: LocalAsr) -> None:
    """断网只重建一条连接，保留旧定稿及缺口，停止打断后续退避。"""
    start(client, sid, "system")
    system = asr.ready(0)
    start(client, sid, "mic")
    mic = asr.ready(1)
    asr.sentence(system, "旧代次", 0)
    wait_for(lambda: snapshot(client, sid)["segments"])
    before = time.monotonic()
    asr.call(system.socket.transport.abort)
    wait_for(lambda: track(client, sid, "system")["status"] == "reconnecting")
    asr.sentence(mic, "仍为本人", 0)
    wait_for(lambda: len(snapshot(client, sid)["segments"]) == 2)
    assert snapshot(client, sid)["questionCount"] == 0
    assert track(client, sid, "mic")["trackEpoch"] == 1
    new = asr.ready(2)
    assert time.monotonic() - before >= 0.9
    assert track(client, sid, "system")["trackEpoch"] == 2
    asr.sentence(new, "新代次", 0)
    wait_for(lambda: len(snapshot(client, sid)["segments"]) == 3)
    assert snapshot(client, sid)["segments"][-1]["text"] == "新代次"
    db = client.app.state.core.store.db
    gap = asr.call(
        lambda: db.execute(
            "SELECT ended_at_ms-started_at_ms FROM track_intervals WHERE status='reconnecting'"
        ).fetchone()[0]
    )
    assert gap >= 890
    asr.call(new.socket.transport.abort)
    wait_for(lambda: track(client, sid, "system")["status"] == "reconnecting")
    send(client, "Track.Stop", sid, {"source": "system"})
    # 第二次断线的退避上界为 2.2 秒，跨过它才能证明确实停止重连。
    time.sleep(2.3)
    assert len(asr.peers) == 3 and not mic.disconnected
    assert track(client, sid, "system")["status"] == "stopped"
    send(client, "Session.End", sid)


def test_stable_upload_resets_retries(
    client: TestClient, sid: str, asr: LocalAsr, monkeypatch: pytest.MonkeyPatch
) -> None:
    """稳定上行后恢复重试额度；下一次握手失败不能复用上一代的成功时长。"""
    monkeypatch.setattr(manager, "_BACKOFF", (0.02,))
    monkeypatch.setattr(manager, "_STABLE_UPLOAD_MS", 3 * FRAME_MS)
    start(client, sid, "system")
    asr.call(asr.peer(0).socket.transport.abort)
    recovered = asr.ready(1)
    wait_for(lambda: len(recovered.frames) >= 4)
    asr.call(recovered.socket.transport.abort)
    asr.call(asr.peer(2).socket.transport.abort)
    wait_for(lambda: track(client, sid, "system")["status"] == "error")
    assert len(asr.peers) == 3


def test_asr03_retry_limit(
    client: TestClient, sid: str, asr: LocalAsr, monkeypatch: pytest.MonkeyPatch
) -> None:
    """缩短等待而不改变退避基数，验证失败上限和抖动范围。"""
    delays = []

    def jitter(low: float, high: float) -> float:
        assert low < 1 < high
        delays.append((low, high))
        return 0.02

    assert manager._BACKOFF == (1, 2, 4)
    monkeypatch.setattr(manager.random, "uniform", jitter)
    start(client, sid, "system")
    for i in range(4):
        asr.call(asr.peer(i).socket.transport.abort)
    wait_for(lambda: track(client, sid, "system")["status"] == "error")
    assert len(delays) == 3 and len(asr.peers) == 4


@pytest.mark.parametrize("hang", [False, True])
def test_asr04_close(
    client: TestClient, sid: str, asr: LocalAsr, hang: bool
) -> None:
    """只有收到真实 completed 才保留尾句，超时不能伪造定稿。"""
    start(client, sid, "system")
    peer = asr.ready(0)
    peer.tail = "最后一句"
    peer.hang = hang
    asr.call(setattr, client.app.state.core.tracks, "close_timeout", 0.35)
    before = time.monotonic()
    send(client, "Session.End", sid)
    assert time.monotonic() - before < 1.5
    assert peer.closed and peer.messages[-1]["type"] == "session.close"
    state = track(client, sid, "system")
    assert state["status"] == "stopped"
    assert (state.get("gapReason") == "尾句未确认") == hang
    assert [s["text"] for s in snapshot(client, sid)["segments"]] == (
        [] if hang else ["最后一句"]
    )


@pytest.mark.parametrize("code", ["quota_exceeded", "401", "403"])
def test_asr05_quota(
    client: TestClient, sid: str, asr: LocalAsr, code: str
) -> None:
    """配额或认证拒绝终止本轨，不重试、不回显原始错误。"""
    start(client, sid, "system")
    system = asr.ready(0)
    start(client, sid, "mic")
    asr.emit(
        asr.peer(1), "session.failed", error={"code": code, "message": _KEY}
    )
    wait_for(lambda: track(client, sid, "mic")["status"] == "error")
    state = track(client, sid, "mic")
    assert _KEY not in str(state)
    if code == "quota_exceeded":
        assert "当前仅识别系统声" in state["gapReason"]
    else:
        assert "鉴权" in state["errorMessage"]
    asr.sentence(system, "不受影响", 0)
    wait_for(lambda: snapshot(client, sid)["segments"])
    assert track(client, sid, "system")["status"] == "running"
    assert len(asr.peers) == 2
    send(client, "Session.End", sid)


def test_asr05_mic_first(client: TestClient, sid: str, asr: LocalAsr) -> None:
    """麦克风先占用唯一名额时，释放它后优先恢复系统声。"""
    start(client, sid, "mic")
    mic = asr.ready(0)
    start(client, sid, "system")
    asr.emit(asr.peer(1), "error", error={"code": "429"})
    wait_for(lambda: mic.disconnected)
    system = asr.ready(2)
    assert system.frames[0] == b"\x00\x10" * 960
    assert track(client, sid, "system")["status"] == "running"
    assert "本人表达复盘将有缺口" in track(client, sid, "mic")["gapReason"]
    send(client, "Session.End", sid)


def test_asr06_disable(client: TestClient, sid: str, asr: LocalAsr) -> None:
    """本人关闭后设备释放、旧回调作废；系统声持续，紧停不等尾句。"""
    start(client, sid, "system")
    system = asr.ready(0)
    start(client, sid, "mic")
    mic = asr.ready(1)
    tracks = client.app.state.core.tracks
    old = tracks.active["mic"]
    asr.sentence(mic, "已定稿", 0)
    wait_for(lambda: snapshot(client, sid)["segments"])
    off = {"source": "mic", "enabled": False}
    state = send(client, "Track.SetTranscription", sid, off)["result"]
    assert (
        state["status"] == "stopped"
        and state["trackEpoch"] > old.state.track_epoch
    )
    assert old.capture and old.capture.stopped.is_set() and old.capture.finished
    wait_for(lambda: mic.disconnected)
    assert not mic.closed and old.capture.pipeline.pop() == (None, None)
    asr.call(
        tracks.recognize, old, 1, Recognition("late", "迟到", True, 10, 20)
    )
    asr.sentence(system, "继续", 1000)
    wait_for(lambda: len(snapshot(client, sid)["segments"]) == 2)
    assert [s["text"] for s in snapshot(client, sid)["segments"]] == [
        "已定稿",
        "继续",
    ]
    assert track(client, sid, "system")["status"] == "running"
    send(client, "Session.EmergencyStop", sid)
    wait_for(lambda: system.disconnected)
    assert not system.closed and not tracks.active


def test_mic_reenable(
    client: TestClient, sid: str, asr: LocalAsr, monkeypatch: pytest.MonkeyPatch
) -> None:
    """显式开启使用指定设备；重放关闭回执不能影响重新开启的新代次。"""
    selected = []

    def select(source: str, device_id: str) -> manager.MockAudioSource:
        selected.append((source, device_id))
        return manager.MockAudioSource("mic")

    monkeypatch.setattr(manager.PyAudioWPatchSource, "select", select)
    on = {"source": "mic", "enabled": True, "deviceId": "7"}
    off = {"source": "mic", "enabled": False}
    kind = "Track.SetTranscription"
    send(client, kind, sid, on)
    first = asr.ready(0)
    stopped = send(client, kind, sid, off, commandId="disable")
    wait_for(lambda: first.disconnected)
    send(client, kind, sid, on)
    second = asr.ready(1)
    assert send(client, kind, sid, off, commandId="disable") == stopped
    assert selected == [("mic", "7"), ("mic", "7")]
    assert (
        track(client, sid, "mic")["trackEpoch"]
        > stopped["result"]["trackEpoch"]
    )
    assert not second.disconnected
    send(client, "Session.EmergencyStop", sid)
    wait_for(lambda: second.disconnected)


def test_emergency_preempts_drain(
    client: TestClient, sid: str, asr: LocalAsr
) -> None:
    """普通结束正等待没有响应的服务端时紧停不排队。"""
    start(client, sid, "system")
    peer = asr.ready(0)
    peer.hang = True
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(send, client, "Session.End", sid, None, 409)
        wait_for(lambda: peer.closed)
        rejected = send(client, "Question.Ask", sid, {"text": "迟到的新题"}, 409)
        assert rejected["code"] == "SESSION_NOT_ACTIVE"
        assert not snapshot(client, sid)["questions"]
        before = time.monotonic()
        send(client, "Session.EmergencyStop", sid)
        assert time.monotonic() - before < 0.8
        assert pending.result(timeout=1)["code"] == "SESSION_NOT_ACTIVE"
    assert snapshot(client, sid)["status"] == "stopped"
