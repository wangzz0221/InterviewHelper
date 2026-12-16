"""判题的异步只读阶段：检索不跨事务，返回前复核会话与判题代次。"""

from typing import TYPE_CHECKING
from uuid import uuid4

from shida_core import models as m
from shida_core.interview import scheduler
from shida_core.interview.detector import Detection, classify
from shida_core.interview.generation import parent_text
from shida_core.storage.db import now

if TYPE_CHECKING:
    from shida_core.sessions.coordinator import SessionCoordinator


async def prepare(
    core: "SessionCoordinator", detection: Detection
) -> m.AskCommand | m.QuestionCandidate | None:
    """自动通道无权抢占主动任务；后台候选只做本地预览，绝不排队自动重发。"""
    sid = detection.session_id
    info = core.store.info(sid)
    if (
        core._ending
        or info.status != "active"
        or info.trigger_mode != detection.mode
    ):
        return
    db = core.store.db
    last = db.execute(
        "SELECT question_id,kind FROM questions WHERE session_id=? ORDER BY rowid DESC LIMIT 1",
        (sid,),
    ).fetchone()
    kind = classify(detection.text, bool(last))
    parent = last[0] if last and kind == "followup" else None
    epoch = core.epoch
    if (
        detection.mode == "auto"
        and not detection.candidate_only
        and not detection.blocked
        and not scheduler.manual_busy(db, sid)
    ):
        # 检查与登记之间没有 await，用户主动任务不可能在空隙中被覆盖。
        return m.AskCommand(
            type="Question.Ask",
            command_id=uuid4().hex,
            session_id=sid,
            payload=m.AskPayload(
                text=detection.text,
                parent_question_id=parent,
                segment_ids=detection.segment_ids,
            ),
        )
    version = info.package_version_id
    generation = core.detector.generation
    query = (
        parent_text(db, sid, parent) + " " + detection.text
    ).strip()
    skip = kind == "coding" or (parent and last["kind"] == "coding")
    evidence = [] if skip else await core.library.retriever.search(
        query,
        core.store.session_scope(sid),
        package_version_id=version,
        local_only=True,
    )
    current = core.store.info(sid)
    if (
        core._ending
        or current.status != "active"
        or current.trigger_mode != detection.mode
        or epoch != core.epoch
        or generation != core.detector.generation
    ):
        return
    return m.QuestionCandidate(
        candidate_id=uuid4().hex,
        session_id=sid,
        text=detection.text,
        kind=kind,
        segment_ids=detection.segment_ids,
        parent_question_id=parent,
        status="pending",
        evidence_preview=evidence,
        created_at=now(),
    )
