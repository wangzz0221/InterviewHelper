"""独立于 HTTP 的问题版本状态机与可取消本地流。"""

import asyncio
import json
from collections.abc import Callable, Coroutine
import sqlite3
from uuid import uuid4

from shida_core import models as m
from shida_core.interview import coding
from shida_core.interview.detector import classify
from shida_core.interview.live import LiveAnswerBuffer
from shida_core.prompts import layers
from shida_core.storage.db import append_event, session_scope, task_info

QuestionCommand = m.AskCommand | m.EditCommand | m.RetryCommand

_SAMPLES = {
    m.ContentFormat.MARKDOWN: ["**先说结论**\n\n", "- 用版本号隔离回答。\n"],
    m.ContentFormat.HTML: [
        "<strong>先说结论</strong>",
        "<p>用版本号隔离回答。</p>",
    ],
    m.ContentFormat.TEXT: ["先说结论：", "用版本号隔离回答。"],
    m.ContentFormat.MIXED: [
        "**先说结论**\n\n",
        "<table><tr><th>策略</th><td>版本隔离</td></tr></table>\n\n",
        "```python\nprint('拾答')\n```",
    ],
}


def lookup(db: sqlite3.Connection, session_id: str, task_id: str) -> m.TaskInfo:
    """始终以会话和任务联合定位，不能跨场取消。"""
    row = db.execute(
        "SELECT * FROM task_details WHERE session_id=? AND task_id=?",
        (session_id, task_id),
    ).fetchone()
    if not row:
        raise m.CommandError(m.ErrorCode.NOT_FOUND, "回答任务不存在", 404)
    task = task_info(row)
    if task.status != "running":
        # 只在终包或终态查询时装配证据，不把长片段重复写入每个 delta。
        task.error_message = row["error_message"]
        task.prompt_snapshot = json.loads(row["prompt_snapshot"])
        allowed = set(session_scope(db, session_id))
        for record in db.execute(
            "SELECT * FROM evidence_uses WHERE answer_version_id=? ORDER BY citation_index",
            (task.answer_version_id,),
        ):
            fields = dict(record)
            fields.pop("answer_version_id")
            fields["revoked"] = fields["version_id"] not in allowed
            task.citations.append(m.Citation(**fields))
    return task


def finish(
    live: LiveAnswerBuffer,
    db: sqlite3.Connection,
    epoch: str,
    session_id: str,
    task: m.TaskInfo,
    status: m.TerminalStatus,
    error_message: str | None = None,
) -> m.TaskInfo:
    """仅运行中可转终态；旧引用即使迟到也不能重复发布终包。"""
    live.flush(task.task_id)
    changed = db.execute(
        "UPDATE answer_tasks SET status=?, outbound_stage="
        "CASE WHEN outbound_stage='none' THEN 'none' ELSE 'done' END WHERE task_id=? AND status='running'",
        (status, task.task_id),
    ).rowcount
    if not changed:
        return lookup(db, session_id, task.task_id)
    db.execute(
        "UPDATE answer_versions SET status=?, error_message=? WHERE answer_version_id=?",
        (status, error_message, task.answer_version_id),
    )
    coding.finalize(db, task.task_id)
    result = lookup(db, session_id, task.task_id)
    append_event(db, epoch, session_id, "Answer.Finished", result.wire())
    return result


def stop_running(
    live: LiveAnswerBuffer,
    db: sqlite3.Connection,
    epoch: str,
    session_id: str,
    question_id: str | None = None,
) -> list[str]:
    """改题或重答只替代该题；结束会话才取消全场任务。"""
    rows = db.execute(
        "SELECT * FROM task_details WHERE session_id=? AND status='running' "
        "AND (? IS NULL OR question_id=?)",
        (session_id, question_id, question_id),
    ).fetchall()
    status = (
        m.TerminalStatus.SUPERSEDED
        if question_id
        else m.TerminalStatus.CANCELLED
    )
    for row in rows:
        finish(live, db, epoch, session_id, task_info(row), status)
    return [row["task_id"] for row in rows]


def manual_busy(db: sqlite3.Connection, sid: str) -> bool:
    """手动和确认候选同属用户主动通道，自动任务不得抢占。"""
    return (
        db.execute(
            "SELECT 1 FROM task_details WHERE session_id=? AND status='running' "
            "AND trigger_source IN ('manual','candidate') LIMIT 1",
            (sid,),
        ).fetchone()
        is not None
    )


def supersede_auto(live: LiveAnswerBuffer, db: sqlite3.Connection, epoch: str, sid: str) -> list[str]:
    """和新题在同一事务内封存自动任务；校验失败一起回滚，提交前不取消协程。"""
    rows = db.execute(
        "SELECT * FROM task_details WHERE session_id=? AND status='running' "
        "AND trigger_source='auto'",
        (sid,),
    ).fetchall()
    for row in rows:
        finish(live, db, epoch, sid, task_info(row), m.TerminalStatus.SUPERSEDED)
    return [row["task_id"] for row in rows]


def submit(
    live: LiveAnswerBuffer,
    db: sqlite3.Connection,
    epoch: str,
    command: QuestionCommand,
    *,
    source: str = "manual",
    kind: m.QuestionKind | None = None,
    package: m.InterviewPackage | None = None,
    visual: bool = False,
    override: str = "",
) -> tuple[m.TaskInfo, list[str]]:
    """在命令事务中登记新版本和尝试，返回提交后才可停止的旧任务。"""
    sid = command.session_id
    payload = command.payload
    revision = attempt = 1
    version_id = uuid4().hex
    replaced = []
    content_format = payload.content_format
    inherited = None
    if isinstance(command, m.AskCommand):
        if source != "auto":
            replaced = supersede_auto(live, db, epoch, sid)
        qid = uuid4().hex
        detected = classify(
            command.payload.text, bool(payload.parent_question_id)
        )
        db.execute(
            "INSERT INTO questions(question_id,session_id,kind,trigger_source) VALUES (?,?,?,?)",
            (
                qid,
                sid,
                "intro" if detected == "intro" else kind or detected,
                source,
            ),
        )
        event = "Question.Asked"
    else:
        qid = command.payload.question_id
        previous = db.execute(
            "SELECT * FROM task_details WHERE session_id=? AND question_id=? "
            "ORDER BY question_revision DESC, attempt DESC LIMIT 1",
            (sid, qid),
        ).fetchone()
        if not previous:
            raise m.CommandError(m.ErrorCode.NOT_FOUND, "问题不存在", 404)
        if previous["source_kind"] == "visual":
            visual = True
        revision = previous["question_revision"]
        if command.expected_version not in (None, revision):
            raise m.CommandError(m.ErrorCode.CONFLICT, "题目已修订，请刷新快照")
        replaced = stop_running(live, db, epoch, sid, qid)
        if isinstance(command, m.RetryCommand) and previous["kind"] == "coding":
            # 先封存可能仍在内存里的最后几片。拒绝时外层事务连同封存操作一起回滚。
            if visual and not (
                previous["extracted_stem"].strip() or coding.previous_answer(live, sid, qid)
            ):
                raise m.CommandError(m.ErrorCode.CONFLICT, coding.RECAPTURE)
            inherited = previous
        # 编辑和重答是用户主动操作，不能让下一条自动句中断它们。
        db.execute(
            "UPDATE questions SET trigger_source='manual' WHERE question_id=?",
            (qid,),
        )
        if isinstance(command, m.EditCommand):
            db.execute(
                "UPDATE questions SET kind=? WHERE question_id=?",
                (
                    classify(
                        command.payload.text,
                        bool(
                            payload.parent_question_id
                            or previous["parent_question_id"]
                        ),
                    ),
                    qid,
                ),
            )
            revision += 1
            event = "Question.Edited"
        else:
            version_id = previous["question_version_id"]
            attempt = previous["attempt"] + 1
            content_format = content_format or previous["content_format"]
            event = "Answer.Retried"
    if payload.parent_question_id:
        # 父问题只能来自本场，沿父链检查，避免编辑时引入环。
        ancestor = payload.parent_question_id
        while ancestor:
            parent = db.execute(
                "SELECT parent_question_id FROM questions WHERE session_id=? AND question_id=?",
                (sid, ancestor),
            ).fetchone()
            if not parent or ancestor == qid:
                raise m.CommandError(
                    m.ErrorCode.INVALID_ARGUMENT, "父问题无效", 400
                )
            ancestor = parent[0]
        db.execute(
            "UPDATE questions SET parent_question_id=? WHERE question_id=?",
            (payload.parent_question_id, qid),
        )
    if payload.segment_ids is not None:
        db.execute("DELETE FROM question_segments WHERE question_id=?", (qid,))
        for segment in dict.fromkeys(payload.segment_ids):
            if not db.execute(
                "INSERT INTO question_segments SELECT ?,segment_id FROM segments "
                "WHERE session_id=? AND segment_id=? AND is_final=1",
                (qid, sid, segment),
            ).rowcount:
                raise m.CommandError(
                    m.ErrorCode.INVALID_ARGUMENT, "引用定稿无效", 400
                )
    if not isinstance(command, m.RetryCommand):
        db.execute(
            "INSERT INTO question_versions(question_version_id,question_id,"
            "question_revision,text) VALUES (?, ?, ?, ?)",
            (version_id, qid, revision, command.payload.text),
        )
    # 视觉追问可作为新题保留父链，继承题面但不继承图片和上次单次指令。
    stem = ""
    if payload.parent_question_id:
        parent = db.execute(
            "SELECT * FROM task_details WHERE session_id=? AND question_id=? "
            "ORDER BY question_revision DESC,attempt DESC LIMIT 1",
            (sid, payload.parent_question_id),
        ).fetchone()
        if parent and parent["kind"] == "coding":
            inherited = parent
            db.execute("UPDATE questions SET kind='coding' WHERE question_id=?", (qid,))
        if parent and parent["source_kind"] == "visual":
            stem = parent["extracted_stem"].strip() or coding.summary(
                coding.previous_answer(live, sid, payload.parent_question_id)
            )
            if not stem:
                raise m.CommandError(m.ErrorCode.CONFLICT, coding.RECAPTURE)
            visual = True
    if visual:
        db.execute("UPDATE questions SET source_kind='visual',kind='coding' WHERE question_id=?", (qid,))
        if isinstance(command, m.EditCommand):
            stem = command.payload.text
        if stem and not isinstance(command, m.RetryCommand):
            db.execute("UPDATE question_versions SET extracted_stem=? WHERE question_version_id=?",
                       (stem, version_id))
    aid, tid = uuid4().hex, uuid4().hex
    row = db.execute(
        "SELECT kind,text,extracted_stem FROM questions JOIN question_versions USING(question_id) "
        "WHERE question_version_id=?", (version_id,)
    ).fetchone()
    # 代码题不复制个人偏好或岗位提示词，快照仅保留实际使用的补充说明。
    instruction = payload.one_shot_instruction or ""
    if row["kind"] == "coding":
        prompt = {"oneShotInstruction": instruction}
    else:
        prompt = layers.merge(
            layers.read_layers(db), package.package_prompt if package else "", instruction
        )
    # 协议默认值不能区分省略 mock 和显式 {}。快照单独保留调度意图，
    # 不改变历史命令摘要，也不把此元数据作为提示词发给模型。
    prompt["requestMode"] = request_mode(payload)
    db.execute(
        "INSERT INTO answer_versions(answer_version_id, question_version_id, "
        "attempt, content_format, prompt_snapshot) VALUES (?, ?, ?, ?, ?)",
        (
            aid,
            version_id,
            attempt,
            content_format,
            json.dumps(prompt, ensure_ascii=False),
        ),
    )
    # 专稿直出、模拟及只登记请求均不经过外发队列。
    if row["kind"] == "coding":
        if isinstance(command, m.RetryCommand):
            override = command.payload.code_language or ""
        target, reason = coding.resolve(
            row["text"], override,
            payload.one_shot_instruction or "", package.code_language if package else "",
        )
        if inherited and inherited["code_language"] and (
            inherited["language_source"] == "problem" or reason in ("package", "default")
        ):
            target, reason = inherited["code_language"], inherited["language_source"]
        db.execute(
            "UPDATE answer_versions SET code_language=?,language_source=? WHERE answer_version_id=?",
            (target, reason, aid),
        )
    draft = row["kind"] == "intro" and layers.introduction(
        row["text"], package, live.store.self_intro()
    )
    stage = "queued" if not draft and prompt["requestMode"] == "generate" else "none"
    db.execute(
        "INSERT INTO answer_tasks(task_id, answer_version_id, outbound_stage) VALUES (?, ?, ?)",
        (tid, aid, stage),
    )
    task = lookup(db, sid, tid)
    append_event(db, epoch, sid, event, task.wire())
    return task, replaced


def request_mode(payload: m.AskPayload | m.RetryPayload) -> str:
    """显式模拟、只登记和正常生成是三种不同的计费意图。"""
    if "mock" not in payload.model_fields_set:
        return "generate"
    return "mock" if payload.mock is not None else "register"


def accept_frame(
    live: LiveAnswerBuffer,
    epoch: str,
    session_id: str,
    binding: m.TaskInfo,
    delta: str | None,
    status: m.TerminalStatus = m.TerminalStatus.COMPLETED,
    error: str | None = None,
) -> bool:
    """普通帧只比对内存坐标；终态与最后一段原文共同提交。"""
    if not live.matches(session_id, binding):
        return False
    if delta is not None:
        live.append(binding.task_id, delta)
    else:
        with live.store.transaction() as db:
            finish(live, db, epoch, session_id, binding, status, error)
        live.discard(binding.task_id)
    return True


class AnswerScheduler:
    """只持有临时协程句柄，所有帧由协调器重新验证并提交。"""

    def __init__(self) -> None:
        self._jobs: dict[str, asyncio.Task[None]] = {}

    def start(
        self,
        task: m.TaskInfo,
        mock: m.MockStream,
        publish: Callable[[m.TaskInfo, str | None], bool],
    ) -> None:
        """命令落库后异步运行，绝不阻塞受理回执。"""
        chunks = mock.chunks or _SAMPLES.get(
            task.content_format, _SAMPLES[m.ContentFormat.MIXED]
        )

        async def stream() -> None:
            """逐片等待，让取消、快照和其他问题有机会先执行。"""
            for index, chunk in enumerate(chunks):
                await asyncio.sleep(mock.delay_ms / 1000)
                if not publish(
                    task.model_copy(update={"delta_seq": index}), chunk
                ):
                    return
            publish(task.model_copy(update={"delta_seq": len(chunks)}), None)

        self.schedule(task, stream())

    def schedule(
        self, task: m.TaskInfo, stream: Coroutine[object, object, None]
    ) -> None:
        """模拟和真实流共用任务表，取消、抢占、停机均按原 taskId 精确回收。"""
        job = asyncio.create_task(stream)
        self._jobs[task.task_id] = job
        job.add_done_callback(lambda _: self._jobs.pop(task.task_id, None))

    def cancel(self, task_ids: list[str]) -> None:
        """数据库终态已提交，直接打断本地等待，不等下一片。"""
        for task_id in task_ids:
            if job := self._jobs.get(task_id):
                job.cancel()

    async def close(self) -> None:
        """服务退出时回收协程，不补发请求或伪造完成事件。"""
        jobs = list(self._jobs.values())
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
