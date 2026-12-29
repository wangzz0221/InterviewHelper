"""手动、候选和自动提问共用同一受理与取消路径。"""

from shida_core import models as m
from shida_core.interview import scheduler
from shida_core.sessions.effects import Context, PostCommit


def handle(
    ctx: Context, cmd: scheduler.QuestionCommand | m.CancelCommand, *,
    source: str = "manual", kind: m.QuestionKind | None = None,
) -> tuple[m.TaskInfo, PostCommit]:
    """只规划新流，旧流缓冲在提交前可随数据库一起回滚。"""
    db, sid, epoch = ctx.store.db, cmd.session_id, ctx.epoch
    if isinstance(cmd, m.CancelCommand):
        current = scheduler.lookup(db, sid, cmd.payload.task_id)
        result = scheduler.finish(
            ctx.live, db, epoch, sid, current, m.TerminalStatus.CANCELLED
        )
        return result, PostCommit(cancel_tasks=[current.task_id])
    if ctx.ending:
        # 候选确认同样调用此入口。拒绝时外层事务会回滚候选状态和事件游标。
        raise m.CommandError(m.ErrorCode.SESSION_NOT_ACTIVE, "会话正在结束")
    task, stops = scheduler.submit(
        ctx.live, db, epoch, cmd, source=source, kind=kind,
        package=ctx.packages.frozen(ctx.store.info(sid).package_version_id),
    )
    mode = scheduler.request_mode(cmd.payload)
    return task, PostCommit(
        cancel_tasks=stops, register=task, protect_manual=source != "auto",
        start_mock=cmd.payload.mock if mode == "mock" else None,
        schedule_generation=mode == "generate",
    )
