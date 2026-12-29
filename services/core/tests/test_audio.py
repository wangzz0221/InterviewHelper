"""离线验证 PCM 处理、设备降级、凭据边界及历史库迁移。"""

import asyncio
import json
import sqlite3
import sys
import threading
from array import array
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import pytest
from conftest import send, snapshot
from fastapi.testclient import TestClient

from shida_core import models as m
from shida_core.api.app import create_app
from shida_core.audio.capture import (
    _PORT_AUDIO_HOST,
    DeviceError,
    PyAudioWPatchSource,
)
from shida_core.audio.pipeline import FRAME_BYTES, AudioPipeline
from shida_core.providers.doubao_asr import ENDPOINT, MODEL
from shida_core.storage.db import _SCHEMA_V1, SQLiteWriter


@pytest.mark.parametrize("rate", [16000, 44100, 48000])
def test_pcm_blocks(rate: int) -> None:
    """跨任意块边界处理，双声道混合后六百毫秒恰好得到十帧。"""
    samples = array("h")
    for i in range(rate * 6 // 10):
        samples.extend((i % 15000, -(i % 15000) + 8192))
    pipeline = AudioPipeline(rate, 2)
    for pos in range(0, len(samples), 226):
        pipeline.feed(samples[pos : pos + 226].tobytes())
    for i in range(10):
        frame, gap = pipeline.pop()
        assert frame and gap is None and frame.start_ms == i * 60
        assert frame.pcm == array("h", [4096] * 960).tobytes()
        assert frame.level == 0.125
    assert pipeline.pop() == (None, None)


def test_partial_frame() -> None:
    """正常收尾用零补齐残帧，紧停清空队列后不能再补发。"""
    pipeline = AudioPipeline(16000, 1)
    pipeline.feed(b"\x00\x10" * 80)
    pipeline.finish()
    frame, _ = pipeline.pop()
    assert frame and frame.pcm == b"\x00\x10" * 80 + bytes(FRAME_BYTES - 160)
    pipeline.feed(b"\x00\x10" * 80)
    pipeline.close()
    pipeline.finish()
    assert pipeline.pop() == (None, None)


def test_interpolation_and_overflow() -> None:
    """跨块插值、保留静音、过载丢最旧帧并报告精确缺口。"""
    pipeline = AudioPipeline(8000, 1, capacity=2)
    pipeline.feed(array("h", [0, 10]).tobytes())
    pipeline.feed(array("h", [20] * 479).tobytes())
    frame, _ = pipeline.pop()
    assert frame and len(frame.pcm) == FRAME_BYTES
    assert list(memoryview(frame.pcm).cast("h")[:5]) == [0, 5, 10, 15, 20]
    pipeline = AudioPipeline(16000, 1, capacity=2)
    pipeline.feed(bytes(FRAME_BYTES * 5))
    frame, gap = pipeline.pop()
    assert frame and gap == (0, 180) and frame.start_ms == 180
    assert frame.level == 0 and frame.pcm == bytes(FRAME_BYTES)
    pipeline.close()
    pipeline.feed(bytes(FRAME_BYTES))
    assert pipeline.pop() == (None, None)


def test_no_driver(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """缺少 Windows 依赖时 API 仍然可用。"""
    monkeypatch.setitem(sys.modules, "pyaudiowpatch", None)
    result = client.get("/v1/audio/devices").json()
    assert result["devices"] == [] and "未安装" in result["message"]
    with pytest.raises(DeviceError):
        PyAudioWPatchSource.select("mic", None)


class _Audio:
    """模拟初始化时固定的设备表，记录每一次原生操作所在的线程。"""

    count = 3

    def __init__(self) -> None:
        self.thread_ids = {threading.get_ident()}
        self.device_count = self.count
        self.streams: dict[int, MagicMock] = {}
        self.terminations = 0

    def _record(self) -> None:
        self.thread_ids.add(threading.get_ident())

    def terminate(self) -> None:
        self._record()
        self.terminations += 1

    def get_host_api_info_by_type(self, api: int) -> dict:
        self._record()
        return {"index": api, "defaultInputDevice": 1}

    def get_default_wasapi_loopback(self) -> dict:
        self._record()
        return {"index": 0}

    def get_device_count(self) -> int:
        self._record()
        return self.device_count

    def get_device_info_by_index(self, index: int) -> dict:
        self._record()
        return {
            "hostApi": 5 if index != 2 else 1,
            "name": "模拟设备",
            "isLoopbackDevice": index == 0,
            "maxInputChannels": 2,
            "defaultSampleRate": 48000,
        }

    def open(self, **options: Any) -> MagicMock:
        """保留回调供测试主动注入帧，不依赖物理设备或驱动时序。"""
        self._record()
        stream = MagicMock()
        stream.options = options
        stream.start_stream.side_effect = self._record
        stream.is_active.side_effect = self._active
        stream.stop_stream.side_effect = self._record
        stream.close.side_effect = self._record
        self.streams[options["input_device_index"]] = stream
        return stream

    def _active(self) -> bool:
        self._record()
        return True


@pytest.fixture
def audio_instances(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[_Audio]]:
    """隔离宿主生命周期，防止前一个用例的模拟驱动影响下一次枚举。"""
    instances: list[_Audio] = []

    def create() -> _Audio:
        audio = _Audio()
        instances.append(audio)
        return audio

    pa = SimpleNamespace(
        PyAudio=create,
        paWASAPI=5,
        paInt16=8,
        paContinue=0,
        paComplete=1,
        paAbort=2,
        paInputOverflow=2,
    )
    monkeypatch.setitem(sys.modules, "pyaudiowpatch", pa)
    _PORT_AUDIO_HOST.reset_for_tests()
    try:
        yield instances
    finally:
        _PORT_AUDIO_HOST.reset_for_tests()


def test_devices(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    audio_instances: list[_Audio],
) -> None:
    """排除非 WASAPI 输入与串轨选择；无卡时给出明确提示。"""
    result = client.get("/v1/audio/devices").json()
    assert [d["kind"] for d in result["devices"]] == ["loopback", "input"]
    assert all(d["isDefault"] for d in result["devices"])
    assert PyAudioWPatchSource.select("system", None).device.device_id == "0"
    with pytest.raises(DeviceError):
        PyAudioWPatchSource.select("mic", "0")
    monkeypatch.setattr(_Audio, "count", 0)
    empty = client.get("/v1/audio/devices").json()
    assert empty["devices"] == [] and empty["message"]
    assert all(audio.terminations == 1 for audio in audio_instances)


@pytest.mark.parametrize("with_audio", [False, True])
def test_wasapi_callback_release(
    audio_instances: list[_Audio], with_audio: bool
) -> None:
    """没有任何回调也要释放设备；输入溢出标志不应中断有效音频。"""
    pa = sys.modules["pyaudiowpatch"]
    source = PyAudioWPatchSource.select("system", "0")

    async def exercise() -> None:
        """在驱动不主动唤醒回调的情况下验证启动、采集和停止。"""
        try:
            await asyncio.wait_for(source.start(), timeout=1)
            stream = audio_instances[-1].streams[0]
            options = stream.options
            assert options["start"] is False
            stream.start_stream.assert_called_once_with()
            callback = options["stream_callback"]
            if with_audio:
                assert callback(b"", 0, {}, 0) == (None, pa.paContinue)
                # 48 kHz 双声道输入，三个 20 ms 块组成一帧。
                data = b"\x00\x10" * (960 * 2)
                for _ in range(3):
                    result = callback(data, 960, {}, pa.paInputOverflow)
                    assert result == (None, pa.paContinue)
                frame, gap = source.pipeline.pop()
                assert frame and frame.level == 0.125 and gap is None
            await asyncio.sleep(0.08)
            assert not source.failed.is_set()
        finally:
            source.stop()
            await asyncio.wait_for(source.released(), timeout=1)
        assert source.finished and not source.failed.is_set()
        stream.read.assert_not_called()
        stream.stop_stream.assert_called_once_with()
        stream.close.assert_called_once_with()
        assert audio_instances[-1].terminations == 1
        assert callback(b"\x00" * 4, 1, {}, 0) == (None, pa.paComplete)

    asyncio.run(exercise())


def test_wasapi_dual_capture(
    audio_instances: list[_Audio], monkeypatch: pytest.MonkeyPatch
) -> None:
    """并发开双轨、带流枚举、单独关麦、空闲热插拔均在同一宿主线程完成。"""
    system = PyAudioWPatchSource.select("system", "0")
    mic = PyAudioWPatchSource.select("mic", "1")
    # 选择后系统默认偏好变化，不能误判成索引复用。
    mic.device = mic.device.model_copy(update={"is_default": False})

    def feed(source: PyAudioWPatchSource, stream: MagicMock, sample: int) -> None:
        """向独立回调写入不同幅值，验证没有串轨。"""
        data = array("h", [sample] * (2880 * 2)).tobytes()
        assert stream.options["stream_callback"](data, 2880, {}, 0) == (None, 0)
        frame, gap = source.pipeline.pop()
        assert frame and gap is None and frame.level == sample / 32768

    async def exercise() -> None:
        try:
            async with asyncio.timeout(2):
                await asyncio.gather(system.start(), mic.start())
                audio = audio_instances[-1]
                assert set(audio.streams) == {0, 1}
                loopback, microphone = audio.streams[0], audio.streams[1]
                while not all(s.is_active.called for s in audio.streams.values()):
                    await asyncio.sleep(0.01)
            for stream in audio.streams.values():
                assert stream.options["start"] is False
                stream.start_stream.assert_called_once_with()
                stream.close.assert_not_called()
            monkeypatch.setattr(_Audio, "count", 1)
            assert len(PyAudioWPatchSource.enumerate_devices().devices) == 2
            assert audio_instances[-1] is audio and audio.terminations == 0
            feed(system, loopback, 4096)
            feed(mic, microphone, 8192)
            mic.stop()
            await mic.released()
            assert mic.finished and not system.finished and audio.terminations == 0
            microphone.close.assert_called_once_with()
            loopback.stop_stream.assert_not_called()
            feed(system, loopback, 4096)
        finally:
            system.stop()
            mic.stop()
            await asyncio.gather(system.released(), mic.released())
        for source in (system, mic):
            assert source.finished and not source.failed.is_set()
        for stream in audio.streams.values():
            stream.stop_stream.assert_called_once_with()
            stream.close.assert_called_once_with()
        assert audio.terminations == 1

    asyncio.run(exercise())
    assert len(PyAudioWPatchSource.enumerate_devices().devices) == 1
    assert all(audio.terminations == 1 for audio in audio_instances)
    threads = set().union(*(audio.thread_ids for audio in audio_instances))
    assert len(threads) == 1 and threading.get_ident() not in threads


def test_wasapi_mic_start_failure(
    audio_instances: list[_Audio], monkeypatch: pytest.MonkeyPatch
) -> None:
    """第二路启动失败时仍关闭该流，已运行的第一路和宿主继续可用。"""
    system = PyAudioWPatchSource.select("system", "0")
    mic = PyAudioWPatchSource.select("mic", "1")

    async def exercise() -> None:
        try:
            await asyncio.wait_for(system.start(), timeout=1)
            audio = audio_instances[-1]
            open_stream = audio.open

            def fail_start(**options: Any) -> MagicMock:
                stream = open_stream(**options)
                stream.start_stream.side_effect = OSError(-9999, "模拟启动失败")
                return stream

            monkeypatch.setattr(audio, "open", fail_start)
            with pytest.raises(DeviceError):
                await asyncio.wait_for(mic.start(), timeout=1)
            audio.streams[1].close.assert_called_once_with()
            audio.streams[0].stop_stream.assert_not_called()
            assert _PORT_AUDIO_HOST.is_active(system)
            assert not system.failed.is_set() and audio.terminations == 0
        finally:
            system.stop()
            mic.stop()
            await asyncio.gather(system.released(), mic.released())
        assert audio.terminations == 1

    asyncio.run(exercise())


def test_wasapi_changed_device(audio_instances: list[_Audio]) -> None:
    """同索引更换设备时拒绝开流，并释放复核阶段创建的实例。"""
    source = PyAudioWPatchSource.select("mic", "1")
    source.device = source.device.model_copy(update={"name": "已拔出的麦克风"})
    with pytest.raises(DeviceError):
        asyncio.run(asyncio.wait_for(source.start(), timeout=1))
    assert not audio_instances[-1].streams and audio_instances[-1].terminations == 1


def test_provider_and_auth(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """认证早于解析；配置只在内存、不回显、不进持久日志，重启后失效。"""
    path = "/v1/providers/asr"
    key = "fixture-never-store-key-9632"
    with TestClient(create_app(tmp_path, "fixture")) as client:
        assert client.get("/v1/audio/devices").status_code == 401
        assert client.get(path).status_code == 401
        assert client.put(path, json={"apiKey": key}).status_code == 401
        client.headers["Authorization"] = "Bearer fixture"
        assert client.get(path).json() == {
            "configured": False,
            "endpoint": ENDPOINT,
            "model": MODEL,
            "silenceDurationMs": 800,
        }
        for invalid in [
            {"endpoint": "ws://example.com/audio"},
            {"endpoint": "wss://example.com/?key=" + key},
            {"endpoint": "wss://user:secret@example.com"},
            {"model": key},
            {"apiKey": key + "\r\nBad: 1"},
            {"other": key},
        ]:
            response = client.put(path, json={"apiKey": key, **invalid})
            assert response.status_code == 400 and key not in response.text
        assert (
            client.put(path, json={"apiKey": "xyz"}).json()["maskedKey"]
            == "••••••••"
        )
        assert not client.put(path, json={"apiKey": ""}).json()["configured"]
        configured = client.put(path, json={"apiKey": key})
        assert (
            configured.json()
            == client.get(path).json()
            == {
                "configured": True,
                "maskedKey": "••••••••9632",
                "endpoint": ENDPOINT,
                "model": MODEL,
                "silenceDurationMs": 800,
            }
        )
        sid = send(client, "Session.Start")["sessionId"]
        assert key not in str(snapshot(client, sid))
        send(client, "Session.End", sid)
    assert key not in caplog.text
    for file in tmp_path.iterdir():
        assert key.encode() not in file.read_bytes()
    with TestClient(create_app(tmp_path, "fixture")) as client:
        client.headers["Authorization"] = "Bearer fixture"
        assert not client.get(path).json()["configured"]


def test_asr_silence_duration(client: TestClient) -> None:
    """接口接受完整毫秒范围，拒绝越界或非整数输入且保留上次有效配置。"""
    path = "/v1/providers/asr"
    for duration in (200, 650, 3000):
        response = client.put(
            path, json={"apiKey": "fixture-key", "silenceDurationMs": duration}
        )
        assert response.status_code == 200
        assert response.json()["silenceDurationMs"] == duration
        assert client.get(path).json() == response.json()

    for invalid in (199, 3001, 450.5, "450"):
        response = client.put(
            path, json={"apiKey": "fixture-key", "silenceDurationMs": invalid}
        )
        assert response.status_code == 400
        assert response.json()["code"] == "INVALID_ARGUMENT"
        assert client.get(path).json()["silenceDurationMs"] == 3000


def test_v1_migration(tmp_path: Path) -> None:
    """原始建库脚本产生的 v1 题目、回答、回执及游标都能跨版本读取。"""
    db = sqlite3.connect(tmp_path / "shida.sqlite")
    db.executescript(_SCHEMA_V1)
    with db:
        db.execute(
            "INSERT INTO sessions VALUES ('s', 'general', 'ended', 't', 'e', 4)"
        )
        db.execute("INSERT INTO questions VALUES ('q', 's')")
        db.execute("INSERT INTO question_versions VALUES ('v', 'q', 1, '原题')")
        db.execute(
            "INSERT INTO answer_versions VALUES ('a', 'v', 1, 'text', '原答', 1, 'completed')"
        )
        db.execute("INSERT INTO answer_tasks VALUES ('task', 'a', 'completed')")
        receipt = {
            "commandId": "start",
            "sessionId": "s",
            "committedSeq": 1,
            "code": "OK",
            "result": {
                "sessionId": "s",
                "serviceEpoch": "old",
                "questions": [],
                "questionCount": 0,
                "committedSeq": 1,
                "startedAt": "t",
                "scenario": "general",
                "status": "active",
            },
        }
        db.execute(
            "INSERT INTO command_receipts VALUES ('start', 'digest', ?)",
            (json.dumps(receipt),),
        )
    db.close()
    for epoch in ("new", "again"):
        store = SQLiteWriter(tmp_path, epoch)
        try:
            assert [
                r[0]
                for r in store.db.execute(
                    "SELECT version FROM schema_migrations ORDER BY version"
                )
            ] == [1, 2, 3, 4, 5, 6]
            saved = store.snapshot("s", epoch)
            assert saved.committed_seq == 4 and not saved.segments
            version = saved.questions[0].versions[0]
            assert (
                version.text == "原题"
                and version.answers[0].source_text == "原答"
            )
            old = m.CommandReceipt.model_validate_json(
                store.db.execute(
                    "SELECT receipt FROM command_receipts WHERE command_id='start'"
                ).fetchone()[0]
            )
            assert (
                isinstance(old.result, m.Snapshot)
                and old.result.committed_seq == 1
            )
            assert not old.result.segments and old.result.questions == []
        finally:
            store.db.close()


def test_track_recovery(tmp_path: Path) -> None:
    """模拟崩溃遗留的活动区间；恢复只封存一次，不调用采集。"""
    store = SQLiteWriter(tmp_path, "old")
    with store.transaction() as db:
        db.execute(
            "INSERT INTO sessions(session_id, scenario, status, started_at) "
            "VALUES ('s', 'general', 'active', 't')"
        )
        store.change_track(
            "old",
            "s",
            m.TrackState(
                source="mic",
                status="running",
                track_epoch=1,
                level=0,
            ),
            120,
        )
    store.db.close()
    for epoch in ("new", "again"):
        store = SQLiteWriter(tmp_path, epoch)
        try:
            row = store.db.execute(
                "SELECT status, ended_at_ms FROM track_intervals"
            ).fetchone()
            assert tuple(row) == ("interrupted", 120)
            saved = store.snapshot("s", epoch)
            assert saved.status == "interrupted" and saved.committed_seq == 2
            assert saved.tracks[1].status == "stopped"
        finally:
            store.db.close()


def test_disabled_by_default(client: TestClient, sid: str) -> None:
    """启动会话不采集，未授权语音时仍可纯文字运行。"""
    assert not client.app.state.core.tracks.active
    assert all(t["status"] == "idle" for t in snapshot(client, sid)["tracks"])
    send(client, "Track.Start", sid, {"source": "mic"}, 400)
    send(
        client,
        "Track.SetTranscription",
        sid,
        {"source": "system", "enabled": True},
        400,
    )
    send(
        client,
        "Track.SetTranscription",
        sid,
        {"source": "mic", "enabled": "true"},
        400,
    )
    assert snapshot(client, sid)["committedSeq"] == 1
