"""会话生命周期、模式和授权的事务内处理。"""

from uuid import uuid4

from shida_core import models as m
from shida_core.interview import scheduler
from shida_core.providers.openai_llm import NOT_CONFIGURED
from shida_core.providers.registry import Capability
from shida_core.sessions.effects import Context, PostCommit
from shida_core.storage.db import append_event, now


def _preflight(ctx: Context, config: m.SessionConfig) -> m.Preflight:
    """只宣告已实现能力，禁止静默接受未支持的场景。"""
    blockers = []
    if config.ephemeral:
        blockers.append("当前版本不支持临时会话，普通会话会保存在本机")
    if config.package_id:
        ctx.packages.get(config.package_id)
    if config.scenario != "general":
        blockers.append("仅支持通用面试")
    if ctx.store.db.execute(
        "SELECT 1 FROM sessions WHERE status='active'"
    ).fetchone():
        blockers.append("已有活动会话")
    warnings = []
    if not ctx.providers.asr.status().configured:
        warnings.append("未配置语音识别密钥，仍可手动提问")
    if not ctx.providers.model(Capability.CHAT).status().configured:
        warnings.append(NOT_CONFIGURED)
    return m.Preflight(
        capabilities=m.CAPABILITIES,
        blockers=blockers,
        warnings=warnings,
    )


def _setup(ctx: Context, cmd: m.SetupCommand) -> tuple[m.Preflight | m.Snapshot, PostCommit]:
    """预检不消耗会话序号；启动在事务内再次检查单活动约束。"""
    check = _preflight(ctx, cmd.payload)
    if cmd.type == "Session.Preflight":
        return check, PostCommit()
    if cmd.payload.ephemeral:
        # 回执与会话正文都会持久化，拒绝请求以免把临时意图降级为永久存储。
        raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, "当前版本不支持临时会话", 400)
    if cmd.payload.scenario != "general":
        raise m.CommandError(
            m.ErrorCode.INVALID_ARGUMENT, "不支持的场景", 400
        )
    if check.blockers:
        raise m.CommandError(m.ErrorCode.CONFLICT, "已有活动会话")
    sid = uuid4().hex
    # 包名、版本和默认模式在启动事务内冻结，读取资料仍须通过实时权限交集。
    config = cmd.payload
    package = (
        ctx.packages.get(config.package_id) if config.package_id else None
    )
    mode = config.trigger_mode or (
        package.default_trigger_mode if package else "auto"
    )
    ctx.store.db.execute(
        "INSERT INTO sessions(session_id,scenario,status,started_at,package_id,"
        "package_version_id,package_name,trigger_mode,use_all_documents) VALUES (?,?,'active',?,?,?,?,?,?)",
        (
            sid,
            config.scenario,
            now(),
            config.package_id,
            package.version_id if package else None,
            package.name if package else None,
            mode,
            config.use_all_documents,
        ),
    )
    append_event(ctx.store.db, ctx.epoch, sid, "Session.Started", {})
    snapshot = ctx.store.snapshot(sid, ctx.epoch)
    return snapshot, PostCommit(
        begin_session=True, reset_detection="reset", reset_translation=True
    )


def handle(
    ctx: Context, cmd: m.SetupCommand | m.StopCommand | m.ModeCommand | m.GrantCommand
) -> tuple[m.Preflight | m.SessionInfo | m.ModePayload | m.GrantResult, PostCommit]:
    """紧停的终态事件使用新代次，但提交前仍保留旧代次和所有运行句柄。"""
    if isinstance(cmd, m.SetupCommand):
        return _setup(ctx, cmd)
    sid, epoch, db = cmd.session_id, ctx.epoch, ctx.store.db
    if isinstance(cmd, m.StopCommand):
        emergency = cmd.type == "Session.EmergencyStop"
        if emergency:
            # 在新代次提交紧停，只有成功提交后才切换内存中的代次。
            epoch = uuid4().hex
        stop_tracks = list(ctx.tracks.active)
        for source in stop_tracks:
            ctx.tracks.plan_stop(sid, source, epoch)
        stops = scheduler.stop_running(ctx.live, db, epoch, sid)
        db.execute(
            "UPDATE sessions SET status=?, ended_at=?,translation_enabled=0 WHERE session_id=?",
            ("stopped" if emergency else "ended", now(), sid),
        )
        kind = (
            "Session.EmergencyStopped"
            if emergency
            else "Session.Ended"
        )
        append_event(db, epoch, sid, kind, {})
        return ctx.store.info(sid), PostCommit(
            cancel_tasks=stops, stop_tracks=stop_tracks,
            new_epoch=epoch if emergency else None,
            reset_detection="reset", reset_translation=True,
        )
    if isinstance(cmd, m.GrantCommand):
        return ctx.store.set_grant(sid, cmd.payload, epoch), PostCommit()
    reset_detection = (
        ctx.store.info(sid).trigger_mode
        != cmd.payload.trigger_mode
    )
    db.execute(
        "UPDATE sessions SET trigger_mode=? WHERE session_id=?",
        (cmd.payload.trigger_mode, sid),
    )
    result = cmd.payload
    append_event(
        db, epoch, sid, "Session.ModeChanged", result.wire()
    )
    return result, PostCommit(reset_detection="abort_pending" if reset_detection else "none")
