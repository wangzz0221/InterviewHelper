"""运行任务只保留未刷盘后缀；订阅者用片号、字符位置追赶，不复制帧队列。"""

import asyncio
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING
from uuid import uuid4

from shida_core import models as m
from shida_core.storage.db import now

if TYPE_CHECKING:
    from shida_core.storage.db import SQLiteWriter

Offsets = dict[str, tuple[int, int]]


@dataclass
class _Running:
    """刷盘计时从任务受理或上次成功提交开始，不能因逐片到达而推迟。"""

    sid: str
    task: m.TaskInfo
    last_flush: float
    persisted_len: int = 0
    persisted_seq: int = 0
    pending_text: str = ""
    timer: asyncio.TimerHandle | None = None

    @property
    def position(self) -> tuple[int, int]:
        """字符位置按 Python 码点计，避免切断非基本平面字符。"""
        return self.task.delta_seq, self.persisted_len + len(self.pending_text)


class LiveAnswerBuffer:
    """所有变更在单写者事件循环执行，终态事务提交前不销毁缓冲。"""

    def __init__(self, store: "SQLiteWriter") -> None:
        self.store = store
        self.running: dict[str, _Running] = {}

    def start(self, sid: str, task: m.TaskInfo) -> None:
        """仅新任务提交后登记，不从历史回执恢复。"""
        self.running[task.task_id] = _Running(sid, task.model_copy(), time.monotonic())

    def discard(self, tid: str) -> None:
        """终态提交或服务退出后取消计时，防止在关闭的库上刷盘。"""
        state = self.running.pop(tid, None)
        if state and state.timer:
            state.timer.cancel()

    def matches(self, sid: str, task: m.TaskInfo) -> bool:
        """全坐标含上一片号必须一致，拒绝重复、跳号和迟到的帧。"""
        state = self.running.get(task.task_id)
        return bool(state and state.sid == sid and state.task == task)

    def append(self, tid: str, delta: str) -> None:
        """只在阈值到达时写库；即使网络暂停，定时器仍会刷出最后一片。"""
        state = self.running[tid]
        state.pending_text += delta
        state.task.delta_seq += 1
        delay = state.last_flush + 0.3 - time.monotonic()
        if delay <= 0 or len(state.pending_text) >= 200:
            self._checkpoint(tid)
        elif not state.timer:
            state.timer = asyncio.get_running_loop().call_later(
                delay, self._checkpoint, tid
            )

    def flush(self, tid: str) -> None:
        """仅写入当前事务，回滚时内存与计时器仍完整。"""
        state = self.running.get(tid)
        if state and state.task.delta_seq != state.persisted_seq:
            self.store.db.execute(
                "UPDATE answer_versions SET source_text=source_text || ?, delta_seq=? "
                "WHERE answer_version_id=? AND status='running'",
                (state.pending_text, state.task.delta_seq, state.task.answer_version_id),
            )

    def _checkpoint(self, tid: str) -> None:
        """普通检查点提交成功后才推进已落盘边界，不生成持久事件。"""
        state = self.running[tid]
        with self.store.transaction() as db:
            self.flush(tid)
            db.execute(
                "UPDATE answer_tasks SET outbound_stage='streaming' "
                "WHERE task_id=? AND outbound_stage='sending'", (tid,)
            )
        state.persisted_len += len(state.pending_text)
        state.persisted_seq = state.task.delta_seq
        state.pending_text = ""
        state.last_flush = time.monotonic()
        if state.timer:
            state.timer.cancel()
            state.timer = None

    def overlay(self, snapshot: m.Snapshot) -> None:
        """快照正文只补未刷盘部分，片号与正文来自同一时点。"""
        for question in snapshot.questions:
            for version in question.versions:
                for answer in version.answers:
                    state = self.running.get(answer.task_id)
                    if state and answer.status == "running":
                        answer.source_text += state.pending_text
                        answer.delta_seq = state.task.delta_seq

    def positions(self, sid: str) -> Offsets:
        """握手前冻结本场起点，避免握手期间到达的帧被跳过。"""
        return {
            key: state.position for key, state in self.running.items()
            if state.sid == sid
        }

    def delta(
        self, sid: str, epoch: str, offsets: Offsets, task: m.TaskInfo
    ) -> m.EventEnvelope | None:
        """跨检查点的慢端只读缺少的磁盘后缀，终包前同样能补齐末帧。"""
        tid = task.task_id
        seq, length = offsets.get(tid, (0, 0))
        if seq >= task.delta_seq:
            return None
        state = self.running.get(tid)
        if state and length >= state.persisted_len:
            text = state.pending_text[length - state.persisted_len:]
        else:
            source = self.store.db.execute(
                "SELECT source_text FROM answer_versions WHERE answer_version_id=?",
                (task.answer_version_id,),
            ).fetchone()[0]
            text = source[length:] + (state.pending_text if state else "")
        offsets[tid] = task.delta_seq, length + len(text)
        payload = m.DeltaPayload(
            **task.model_dump(exclude={"status", "citations", "prompt_snapshot", "error_message"}),
            status="running", from_seq=seq + 1, delta=text,
        )
        return m.EventEnvelope(m.DeltaEvent(
            service_epoch=epoch, session_id=sid, event_id=uuid4().hex,
            occurred_at=now(), type="Answer.Delta", payload=payload,
        ))
