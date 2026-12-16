"""字幕修订不重新触发判题或翻译。"""

from shida_core import models as m
from shida_core.sessions.effects import Context, PostCommit


def handle(ctx: Context, cmd: m.CorrectCommand) -> tuple[m.TranscriptSegment, PostCommit]:
    """修订事件与回执使用同一事务。"""
    return ctx.store.correct(ctx.epoch, cmd), PostCommit()
