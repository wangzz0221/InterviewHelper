"""命令通过已验证的模型类型分派，不接受动态模块名。"""

from shida_core import models as m
from shida_core.sessions.handlers import candidate, question, session, track, transcript, translation

HANDLERS = {
    m.SetupCommand: session.handle,
    m.StopCommand: session.handle,
    m.ModeCommand: session.handle,
    m.GrantCommand: session.handle,
    m.TrackStartCommand: track.handle,
    m.TrackStopCommand: track.handle,
    m.TranscriptionCommand: track.handle,
    m.CorrectCommand: transcript.handle,
    m.TranslationCommand: translation.handle,
    m.AskCommand: question.handle,
    m.EditCommand: question.handle,
    m.RetryCommand: question.handle,
    m.CancelCommand: question.handle,
    m.ConfirmCommand: candidate.handle,
    m.DismissCommand: candidate.handle,
}
