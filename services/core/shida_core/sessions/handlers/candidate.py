"""自动候选登记、确认与忽略。"""

import json

from shida_core import models as m
from shida_core.sessions.effects import Context, PostCommit
from shida_core.sessions.handlers import question
from shida_core.storage.db import append_event


def handle(
    ctx: Context, cmd: m.ConfirmCommand | m.DismissCommand | m.QuestionCandidate
) -> tuple[m.QuestionCandidate | m.TaskInfo, PostCommit]:
    """条件更新只允许本场 pending 转移一次；候选、题目、事件和回执同事务。"""
    db = ctx.store.db
    if isinstance(cmd, m.QuestionCandidate):
        candidate = cmd
        sid, epoch = cmd.session_id, ctx.epoch
        db.execute(
            "INSERT INTO question_candidates(candidate_id,session_id,text,kind,"
            "segment_ids,parent_question_id,status,evidence_preview,created_at) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            (
                candidate.candidate_id,
                sid,
                candidate.text,
                candidate.kind,
                json.dumps(candidate.segment_ids),
                candidate.parent_question_id,
                candidate.status,
                json.dumps([c.wire() for c in candidate.evidence_preview]),
                candidate.created_at,
            ),
        )
        append_event(
            db, epoch, sid, "Candidate.Updated", candidate.wire()
        )
        return candidate, PostCommit()
    confirm = isinstance(cmd, m.ConfirmCommand)
    row = db.execute(
        "UPDATE question_candidates SET status=?,text=coalesce(?,text) "
        "WHERE candidate_id=? AND session_id=? AND status='pending' RETURNING *",
        (
            "confirmed" if confirm else "dismissed",
            cmd.payload.edited_text if confirm else None,
            cmd.payload.candidate_id,
            cmd.session_id,
        ),
    ).fetchone()
    if not row:
        raise m.CommandError(m.ErrorCode.CONFLICT, "候选不存在或已处理")
    candidate = ctx.store.candidate(row)
    append_event(
        db,
        ctx.epoch,
        cmd.session_id,
        "Candidate.Updated",
        candidate.wire(),
    )
    if isinstance(cmd, m.DismissCommand):
        return candidate, PostCommit()
    ask = m.AskCommand(
        type="Question.Ask",
        command_id=cmd.command_id,
        session_id=cmd.session_id,
        payload=m.AskPayload(
            text=candidate.text,
            parent_question_id=candidate.parent_question_id,
            segment_ids=candidate.segment_ids,
            one_shot_instruction=cmd.payload.one_shot_instruction,
        ),
    )
    return question.handle(
        ctx, ask, source="candidate",
        kind=None if cmd.payload.edited_text and candidate.kind == "intro" else candidate.kind,
    )
