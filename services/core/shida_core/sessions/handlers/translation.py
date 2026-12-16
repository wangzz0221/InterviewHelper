"""翻译设置变更与任务重置计划。"""

from shida_core import models as m
from shida_core.sessions.effects import Context, PostCommit
from shida_core.storage.db import append_event


def handle(ctx: Context, cmd: m.TranslationCommand) -> tuple[m.TranslationState, PostCommit]:
    """相同设置不打断正在进行的翻译。"""
    sid, db, epoch = cmd.session_id, ctx.store.db, ctx.epoch
    previous = ctx.store.translation(sid)
    db.execute(
        "UPDATE sessions SET translation_enabled=?,"
        "translation_lang=coalesce(?,translation_lang) WHERE session_id=?",
        (cmd.payload.enabled, cmd.payload.target_language, sid),
    )
    result = ctx.store.translation(sid)
    reset_translation = previous != result
    append_event(
        db,
        epoch,
        sid,
        "Translation.StateChanged",
        result.wire(),
    )
    return result, PostCommit(reset_translation=reset_translation)
