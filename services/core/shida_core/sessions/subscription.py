"""订阅者独立维护提交游标和临时片号，优先交付结构事件。"""

from collections.abc import AsyncIterator
from typing import TYPE_CHECKING
from uuid import uuid4

from shida_core import models as m
from shida_core.interview.live import Offsets
from shida_core.storage.db import now

if TYPE_CHECKING:
    from shida_core.sessions.coordinator import SessionCoordinator


async def subscribe(
    core: "SessionCoordinator", sid: str, cursor: int, epoch: str, offsets: Offsets
) -> AsyncIterator[m.EventEnvelope]:
    """慢连接只保留每任务两个整数，终包抵达时从最终正文补齐未送部分。"""
    serial = core.tracks.serial
    while True:
        wake = core.changed
        batch = core.store.replay(sid, cursor, epoch) if epoch == core.epoch else None
        if batch is None:
            yield m.EventEnvelope(m.SnapshotNotice(
                service_epoch=core.epoch, event_id=uuid4().hex, session_id=sid,
                occurred_at=now(), type="Snapshot.Required",
                payload=m.SnapshotRequired(
                    reason="epochChanged" if epoch != core.epoch else "gap"
                ),
            ))
            return
        if batch:
            for event in batch:
                if epoch != core.epoch:
                    break
                item = event.root
                if isinstance(item, m.LegacyDeltaEvent):
                    # v3 已逐片持久化，不可在 Finished 前再补一次全文。
                    offsets.pop(item.payload.task_id, None)
                elif isinstance(item, m.TaskEvent):
                    task = item.payload
                    if item.type != "Answer.Finished":
                        offsets[task.task_id] = (0, 0)
                    elif task.task_id in offsets:
                        tail = core.live.delta(sid, epoch, offsets, task)
                        offsets.pop(task.task_id)
                        if tail:
                            yield tail
                            if epoch != core.epoch:
                                break
                yield event
                cursor += 1
            continue
        # 迭代期间不让出执行权，防止取消/替代修改正在遍历的运行表。
        delta = next((
            event for state in core.live.running.values()
            if state.sid == sid and (event := core.live.delta(sid, epoch, offsets, state.task))
        ), None)
        if delta:
            yield delta
            continue
        pending = min(
            ((seq, event) for seq, event in core.tracks.latest.values()
             if seq > serial and event.root.session_id == sid),
            default=None,
        )
        if pending:
            serial, event = pending
            yield event
        else:
            await wake.wait()
