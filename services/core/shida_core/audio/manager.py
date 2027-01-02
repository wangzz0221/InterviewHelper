"""双轨生命周期、回调隔离和时间轴。只有事件循环可以提交音轨变更。"""

import asyncio
import json
import random
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from uuid import uuid4

from websockets.exceptions import InvalidURI, WebSocketException

from shida_core import models as m
from shida_core.audio.capture import (
    AudioSource,
    DeviceError,
    MockAudioSource,
    PyAudioWPatchSource,
)
from shida_core.audio.pipeline import FRAME_BYTES, FRAME_MS
from shida_core.providers.doubao_asr import (
    AsrAdapter,
    AsrError,
    DoubaoRealtimeAsrAdapter,
    Recognition,
)
from shida_core.providers.registry import ProviderRegistry
from shida_core.storage.db import SQLiteWriter, append_event, now

_BACKOFF = (1, 2, 4)
_STABLE_UPLOAD_MS = 30_000
_SILENCE_FRAME = bytes(FRAME_BYTES)
_QUOTA_GAP = "当前仅识别系统声，本人表达复盘将有缺口"
_TAIL_GAP = "尾句未确认"


@dataclass
class _Run:
    """单次用户启动的资源；每次重连重建设备、队列和连接。"""

    sid: str
    state: m.TrackState
    mock: bool
    keywords: list[str] = field(default_factory=list)
    task: asyncio.Task[None] | None = None
    capture: AudioSource | None = None
    adapter: AsrAdapter | None = None
    stopping: bool = False
    confirmed: bool = False
    accepting: bool = False
    origin: int = 0
    sent_ms: int = 0
    gaps: list[tuple[int, int]] = field(default_factory=list)
    partials: dict[str, m.TranscriptSegment] = field(default_factory=dict)

    def disconnect(self) -> None:
        """先切断上行，即使协程取消尚未生效也不再接受帧。"""
        self.accepting = False
        if self.capture:
            self.capture.stop()
        if self.adapter:
            self.adapter.abort()

    def position(self, offset: int | None) -> int:
        """服务端时间不包含本地丢失帧，需加回此前的缺口。"""
        point = self.sent_ms if offset is None else max(0, int(offset))
        return (
            self.origin
            + point
            + sum(duration for start, duration in self.gaps if start <= point)
        )


class TrackManager:
    """每轨独立监督任务，共享的只有场次时钟和系统声优先策略。"""

    def __init__(
        self,
        store: SQLiteWriter,
        epoch: Callable[[], str],
        notify: Callable[[], None],
        finalize: Callable[[m.TranscriptSegment], None],
        note_partial: Callable[[str], None],
        providers: ProviderRegistry,
    ) -> None:
        self.store = store
        self.epoch = epoch
        self.notify = notify
        self.finalize = finalize
        self.note_partial = note_partial
        self.providers = providers
        self.active: dict[m.TrackSource, _Run] = {}
        self._started = time.monotonic()
        self._tasks: set[asyncio.Task[None]] = set()
        self.close_timeout = 2.0
        # 每种瞬态只保留最近值。序号仅供在线订阅者使用，不写进提交游标。
        self.serial = 0
        self.latest: dict[tuple[str, str], tuple[int, m.EventEnvelope]] = {}

    def begin_session(self) -> None:
        """只在新会话首次提交后重置单调时钟。"""
        self._started = time.monotonic()
        self.latest.clear()

    def _ms(self) -> int:
        return int((time.monotonic() - self._started) * 1000)

    def plan_start(
        self,
        sid: str,
        payload: m.TrackStartPayload | m.TranscriptionPayload,
    ) -> m.TrackState:
        """只在命令事务登记意图；回执落库前绝不开麦或建连。"""
        source = payload.source
        if source in self.active:
            raise m.CommandError(m.ErrorCode.CONFLICT, "音轨已开启")
        if not self.providers.asr.status().configured:
            raise m.CommandError(
                m.ErrorCode.INVALID_ARGUMENT, "请先配置语音识别密钥", 400
            )
        state = m.TrackState(
            source=source,
            track_epoch=self.store.track(sid, source).track_epoch + 1,
            status="starting",
            level=0,
            device_id=payload.device_id,
        )
        self.store.change_track(self.epoch(), sid, state, self._ms())
        return state

    def start(
        self, sid: str, state: m.TrackState, mock: bool,
        package: m.InterviewPackage | None = None,
    ) -> None:
        """提交后异步启动，避免设备或云端超时阻塞命令入口。"""
        run = _Run(sid, state, mock)
        if package:
            # 稳定排序保留同类词原顺序，按实际 JSON 转义字节预留数组分隔符。
            terms = [item.term for item in package.glossary]
            terms.sort(key=lambda term: not any(c.isascii() and c.isalpha() for c in term))
            remaining = 4096
            for term in terms[:120]:
                cost = len(json.dumps(term)) + 2
                if cost <= remaining:
                    run.keywords.append(term)
                    remaining -= cost
        self.active[state.source] = run
        run.task = asyncio.create_task(self._supervise(run))
        self._tasks.add(run.task)
        run.task.add_done_callback(self._tasks.discard)

    def plan_stop(
        self,
        sid: str,
        source: m.TrackSource,
        epoch: str,
        reason: str | None = None,
    ) -> m.TrackState:
        """关闭立即推进代次；重复停止已关闭轨道不产生多余提交。"""
        run = self.active.get(source)
        if not run:
            return self.store.track(sid, source)
        if run.stopping and not run.confirmed:
            reason = _TAIL_GAP
        state = run.state.model_copy(
            update={
                "status": "stopped",
                "track_epoch": run.state.track_epoch + 1,
                "gap_reason": reason or run.state.gap_reason,
                "level": 0,
            }
        )
        self.store.change_track(epoch, sid, state, self._ms())
        return state

    def abort(self, source: m.TrackSource) -> AudioSource | None:
        """先撤销回调资格，再取消连接、重连延时和采集。"""
        run = self.active.pop(source, None)
        self._clear(source)
        if not run:
            return None
        run.disconnect()
        if run.task and not run.task.done():
            run.task.cancel()
        return run.capture

    async def drain(self, run: _Run) -> None:
        """给两路各自独立且有界的收尾窗口，紧停仍能抢占。"""
        if self.active.get(run.state.source) is not run or not run.task:
            return
        run.stopping = True
        if run.state.status != "running":
            run.confirmed = True
            run.disconnect()
            run.task.cancel()
            return
        if run.capture:
            run.capture.finish()
        done, _ = await asyncio.wait([run.task], timeout=self.close_timeout)
        if not done:
            run.disconnect()
            run.task.cancel()

    async def close(self) -> None:
        """进程退出不补发音频，也不把异常中断伪装成正常结束。"""
        for source in list(self.active):
            self.abort(source)
        await asyncio.gather(*self._tasks, return_exceptions=True)

    def _current(self, run: _Run, track_epoch: int) -> bool:
        return (
            self.active.get(run.state.source) is run
            and run.state.track_epoch == track_epoch
        )

    def _clear(self, source: m.TrackSource) -> None:
        for key in list(self.latest):
            if key[0] == source:
                del self.latest[key]

    def _transient(
        self, run: _Run, item: str, payload: m.TrackLevel | m.TranscriptSegment
    ) -> None:
        """临时句与电平互不覆盖；空标识专用于电平。"""
        self.serial += 1
        event = m.EventEnvelope.model_validate(
            {
                "type": "Transcript.Partial" if item else "Track.Level",
                "service_epoch": self.epoch(),
                "session_id": run.sid,
                "event_id": uuid4().hex,
                "occurred_at": now(),
                "payload": payload,
            }
        )
        self.latest[(run.state.source, item)] = (self.serial, event)
        self.notify()

    def _transition(
        self, run: _Run, status: m.TrackStatus, **fields: object
    ) -> None:
        """音轨状态和缺口与提交事件原子变更。"""
        state = run.state.model_copy(
            update={"status": status, "level": 0, **fields}
        )
        with self.store.transaction():
            self.store.change_track(self.epoch(), run.sid, state, self._ms())
        self._clear(state.source)
        run.partials.clear()
        run.state = state
        self.notify()

    def _fail(self, run: _Run, message: str, gap: str | None = None) -> None:
        self._transition(
            run, "error", error_message=message, gap_reason=gap or message
        )
        self.active.pop(run.state.source, None)
        run.disconnect()
        if run.task and run.task is not asyncio.current_task():
            run.task.cancel()

    async def _supervise(self, run: _Run) -> None:
        """断网仅重试本轨；配额、鉴权和设备失败不得进入无限重连。"""
        source = run.state.source
        if source == "mic":
            # 让同批命令先登记系统声；若麦克风已先占用唯一名额，下方主动让路。
            await asyncio.sleep(0.03)
            while (
                system := self.active.get("system")
            ) and system.state.status == "starting":
                await asyncio.sleep(0.01)
        attempt = 0
        yielded = False
        while not run.stopping and self.active.get(source) is run:
            # 在握手前清零，避免下一代建连失败时沿用上一代的稳定运行时长。
            run.sent_ms = 0
            try:
                await self._connect(run)
                return
            except DeviceError as exc:
                if not run.stopping:
                    self._fail(run, str(exc))
                return
            except AsrError as exc:
                if run.stopping:
                    return
                if (
                    exc.category == "quota"
                    and source == "system"
                    and not yielded
                    and (mic := self.active.get("mic"))
                ):
                    self._fail(mic, "语音识别并发数受限", _QUOTA_GAP)
                    yielded = True
                elif exc.category != "network":
                    gap = (
                        _QUOTA_GAP
                        if exc.category == "quota"
                        and source == "mic"
                        and "system" in self.active
                        else None
                    )
                    self._fail(run, str(exc), gap)
                    return
            except (
                InvalidURI,
                ValueError,
                TypeError,
                AttributeError,
                OverflowError,
            ):
                if not run.stopping:
                    self._fail(run, "语音识别响应格式错误")
                return
            except (WebSocketException, OSError):
                if run.stopping:
                    return
            # 只对本代已成功上行至少 30 秒的连接恢复预算，连续短断线仍封顶。
            if (
                run.state.status == "running"
                and run.sent_ms >= _STABLE_UPLOAD_MS
            ):
                attempt = 0
            if attempt >= len(_BACKOFF):
                self._fail(run, "语音识别重连失败")
                return
            self._transition(
                run,
                "reconnecting",
                track_epoch=run.state.track_epoch + 1,
                gap_reason="识别连接中断，正在重连",
            )
            await asyncio.sleep(_BACKOFF[attempt] * random.uniform(0.9, 1.1))
            attempt += 1

    async def _connect(self, run: _Run) -> None:
        """每个代次新建流，任何一个方向中断都取消另一方向。"""
        source, generation = run.state.source, run.state.track_epoch
        capture = (
            MockAudioSource(source)
            if run.mock
            else await asyncio.to_thread(
                PyAudioWPatchSource.select, source, run.state.device_id
            )
        )
        run.capture = capture
        adapter = DoubaoRealtimeAsrAdapter(self.providers.asr, keywords=run.keywords)
        run.adapter = adapter
        tasks: list[asyncio.Task[None]] = []
        try:
            await adapter.open()
            if adapter.keywords_degraded:
                run.keywords.clear()
            run.gaps.clear()
            try:
                async with asyncio.timeout(5):
                    await capture.start()
            except TimeoutError:
                raise DeviceError("音频设备启动超时") from None
            run.origin = self._ms()
            run.accepting = True
            self._transition(
                run,
                "running",
                device_id=capture.device.device_id,
                device_name=capture.device.name,
                gap_reason=None,
            )
            tasks = [
                asyncio.create_task(self._upload(run, capture, adapter)),
                asyncio.create_task(
                    adapter.receive(
                        lambda result: self.recognize(run, generation, result)
                    )
                ),
            ]
            await asyncio.gather(*tasks)
            run.confirmed = not run.partials
        finally:
            run.disconnect()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await capture.released()

    async def _upload(
        self, run: _Run, capture: AudioSource, adapter: AsrAdapter
    ) -> None:
        """按实时节奏上传，不在网络恢复后突发补发积压帧。"""
        loopback = capture.device.kind == "loopback"
        interval = FRAME_MS / 1000
        # 真实帧到达后留出额外一个 60 ms 宽限窗口，避免 Windows 线程调度
        # 抖动在连续语音中间误插静音帧；确认静音后再按 60 ms 稳定保活。
        silence_grace = interval * 2
        silence_due = time.monotonic() + silence_grace
        next_send = next_level = 0.0
        while True:
            if capture.failed.is_set():
                raise DeviceError("音频设备已断开")
            delay = next_send - time.monotonic()
            if delay > 0 and not run.stopping:
                await asyncio.sleep(min(delay, 0.01))
                continue
            # 先确认生产者已退出再判空，避免尾帧恰好在两次检查之间入队。
            finished = run.stopping and capture.finished
            frame, gap = capture.pipeline.pop()
            if frame is None:
                if finished:
                    break
                if (
                    not loopback
                    or run.stopping
                    or time.monotonic() < silence_due
                ):
                    await asyncio.sleep(0.01)
                    continue
                # WASAPI 不播放时可完全没有回调。保持音频时间推进，供云端
                # VAD 识别句尾；麦克风缺帧和停止收尾均不能用静音掩盖。
                pcm, level = _SILENCE_FRAME, 0.0
            else:
                if gap:
                    self._record_gap(run, *gap)
                # 收尾时空队列立即结束，已有的真实尾帧仍按原节奏发送。
                if delay > 0:
                    await asyncio.sleep(delay)
                pcm, level = frame.pcm, frame.level
            now_s = time.monotonic()
            if now_s >= next_level:
                next_level = now_s + 0.15
                run.state.level = level
                self._transient(
                    run,
                    "",
                    m.TrackLevel(
                        source=run.state.source,
                        track_epoch=run.state.track_epoch,
                        level=level,
                    ),
                )
            # 收到真实帧后重新给予宽限窗口；连续静音期间按 60 ms 稳定保活。
            silence_due = now_s + (interval if frame is None else silence_grace)
            next_send = (
                silence_due
                if frame is None
                else max(next_send, now_s - 0.01) + interval
            )
            await adapter.append(pcm)
            run.sent_ms += FRAME_MS
        await adapter.finish()

    def _record_gap(self, run: _Run, start: int, end: int) -> None:
        """队满丢帧不换代，单独记录缺口起止时间并通知订阅者。"""
        # 采集端的帧号不含保活静音，缺口起点必须按实际上行时间映射。
        gap_start = run.position(run.sent_ms)
        duration = end - start
        run.gaps.append((run.sent_ms, duration))
        state = run.state.model_copy(
            update={"gap_reason": "音频队列已满，丢弃旧帧"}
        )
        with self.store.transaction() as db:
            db.execute(
                "INSERT INTO track_intervals(interval_id, session_id, source, "
                "track_epoch, status, started_at_ms, ended_at_ms, gap_reason) "
                "VALUES (?, ?, ?, ?, 'gap', ?, ?, ?)",
                (
                    uuid4().hex,
                    run.sid,
                    state.source,
                    state.track_epoch,
                    gap_start,
                    gap_start + duration,
                    state.gap_reason,
                ),
            )
            db.execute(
                "UPDATE track_intervals SET gap_reason=? WHERE session_id=? "
                "AND source=? AND ended_at_ms IS NULL",
                (state.gap_reason, run.sid, state.source),
            )
            append_event(
                db, self.epoch(), run.sid, "Track.StateChanged", state.wire()
            )
        run.state = state
        self.notify()

    def recognize(
        self, run: _Run, generation: int, result: Recognition
    ) -> None:
        """按连接绑定来源，不依据回包或另一轨状态猜测说话人。"""
        if not self._current(run, generation) or not run.accepting:
            return
        source, item = run.state.source, result.item_id
        if self.store.db.execute(
            "SELECT 1 FROM segments WHERE session_id=? AND source=? "
            "AND track_epoch=? AND item_id=?",
            (run.sid, source, generation, item),
        ).fetchone():
            return
        previous = run.partials.get(item)
        start = (
            previous.start_ms
            if previous and result.start_ms is None
            else run.position(result.start_ms)
        )
        segment = m.TranscriptSegment(
            segment_id=previous.segment_id if previous else uuid4().hex,
            session_id=run.sid,
            source=source,
            track_epoch=generation,
            item_id=item,
            revision=1 if result.final else 0,
            start_ms=start,
            end_ms=max(start, run.position(result.end_ms)),
            text=result.text,
            is_final=result.final,
            occurred_at=now(),
        )
        if result.final:
            # 仅定稿进入协调器，去重、热词和副作用均由同一入口把关。
            self.finalize(segment)
            self.latest.pop((source, item), None)
            run.partials.pop(item, None)
            self.notify()
        else:
            # 临时字幕只延迟同场系统声的判题，不外发、不进入正式题干。
            if source == "system" and result.text.strip():
                self.note_partial(run.sid)
            if not previous and len(run.partials) >= 128:
                oldest = next(iter(run.partials))
                del run.partials[oldest]
                self.latest.pop((source, oldest), None)
            run.partials[item] = segment
            self._transient(run, item, segment)
