"""图像只存在于一次受理和推理中，数据库仅保存摘要及批次坐标。"""

import base64
import binascii

from shida_core import models as m
from shida_core.interview import scheduler
from shida_core.providers.registry import Capability
from shida_core.sessions.effects import Context, PostCommit
from shida_core.storage.db import now


def validate_images(images: list[m.VisualImage]) -> int:
    """严格解码并核对声明类型，逐张释放解码副本，限制整批内存。"""
    total = 0
    for image in images:
        try:
            data = base64.b64decode(image.data_base64, validate=True)
        except (ValueError, binascii.Error):
            data = b""
        magic = b"\x89PNG\r\n\x1a\n" if image.mime_type == "image/png" else b"\xff\xd8\xff"
        if not data.startswith(magic) or len(data) <= len(magic):
            raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, "截图格式无效", 400)
        total += len(data)
        del data
        if total > 18 << 20:
            raise m.CommandError(m.ErrorCode.PAYLOAD_TOO_LARGE, "截图总量超过 18 MiB", 413)
    return total


def accept(ctx: Context, batch: m.VisualSubmission) -> tuple[m.TaskInfo, PostCommit]:
    """校验通过后才允许抢占，提交失败时旧任务仍可继续生成。"""
    sid, db = batch.session_id, ctx.store.db
    info = ctx.store.info(sid)
    if ctx.ending or info.status != "active":
        raise m.CommandError(m.ErrorCode.SESSION_NOT_ACTIVE, "会话已结束")
    if ctx.store.grant_active(sid, "vision_cloud", ctx.epoch) != batch.grant_version:
        raise m.CommandError(m.ErrorCode.UNAUTHORIZED, "请重新确认本场视觉授权", 403)
    if not ctx.providers.model(Capability.VISION).status().configured:
        raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, "请先配置视觉模型", 400)
    total = validate_images(batch.images)
    busy = scheduler.manual_busy(db, sid)
    if busy and not batch.replace_running_manual:
        raise m.CommandError(m.ErrorCode.MANUAL_BUSY, "上一题生成中")
    stops = []
    if busy:
        # 混合运行时先区分自动和主动任务的终态，不能把自动任务记成用户取消。
        stops = scheduler.supersede_auto(ctx.live, db, ctx.epoch, sid)
        stops.extend(scheduler.stop_running(ctx.live, db, ctx.epoch, sid))
    command = m.AskCommand(
        type="Question.Ask", command_id=batch.command_id, session_id=sid,
        payload=m.AskPayload(
            text=f"截图解题（{len(batch.images)} 张）",
            one_shot_instruction=batch.note.strip() or None,
            content_format=m.ContentFormat.MARKDOWN,
        ),
    )
    task, replaced = scheduler.submit(
        ctx.live, db, ctx.epoch, command, kind="coding",
        package=ctx.packages.frozen(info.package_version_id),
        visual=True, override=batch.code_language_override,
    )
    db.execute(
        "INSERT INTO capture_submissions VALUES (?,?,?,?,?,?,?,?,?)",
        (sid, batch.batch_id, batch.command_id, task.question_id, task.task_id,
         batch.grant_version, len(batch.images), total, now()),
    )
    return task, PostCommit(
        cancel_tasks=stops + replaced, register=task, protect_manual=True,
        schedule_generation=True, visual=batch,
    )
