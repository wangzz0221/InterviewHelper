"""按冻结题目版本执行一次生成。异步检索、网络和 SQLite 提交互不持锁。"""

import json
import sqlite3
from collections.abc import Callable
from contextlib import aclosing

from shida_core import models as m
from shida_core.interview import coding, scheduler
from shida_core.interview.live import LiveAnswerBuffer
from shida_core.packages.manager import PackageManager
from shida_core.prompts import layers
from shida_core.providers.openai_llm import (
    NOT_CONFIGURED,
    GenerationError,
)
from shida_core.providers.registry import Capability, ProviderRegistry
from shida_core.storage.db import SQLiteWriter


def parent_text(db: sqlite3.Connection, sid: str, parent_id: str | None) -> str:
    """只追溯本场正式父题的题干，不把上题回答或单次指令带进下一题。"""
    # 连续追问的直接父题也可能只有“那线上呢”。有界回溯到最近的完整主干。
    stems = []
    for _ in range(4):
        if not parent_id:
            break
        row = db.execute(
            "SELECT text,kind,parent_question_id FROM task_details "
            "WHERE session_id=? AND question_id=? "
            "ORDER BY question_revision DESC LIMIT 1",
            (sid, parent_id),
        ).fetchone()
        if not row:
            break
        stems.append(row["text"][:512])
        if row["kind"] != "followup":
            break
        parent_id = row["parent_question_id"]
    return " ".join(reversed(stems))


def recent_conversation(db: sqlite3.Connection, sid: str, question_id: str) -> str:
    """按时间倒取近邻定稿，剔除本题原句，再按正序给模型；超长优先保留最近发言。"""
    rows = db.execute(
        "SELECT source,current_text FROM segments s WHERE session_id=? AND is_final=1 "
        "AND NOT EXISTS (SELECT 1 FROM question_segments q "
        "WHERE q.question_id=? AND q.segment_id=s.segment_id) "
        "ORDER BY start_ms DESC,s.rowid DESC LIMIT 12",
        (sid, question_id),
    )
    remaining = 1200
    lines = []
    for row in rows:
        role = "面试官: " if row["source"] == "system" else "候选人: "
        if remaining <= len(role):
            break
        line = role + row["current_text"][:remaining - len(role)]
        lines.append(line)
        remaining -= len(line) + 1
    return "\n".join(reversed(lines))


class AnswerEngine:
    """只为已提交的真实任务工作；每次发布均复核代次和完整流坐标。"""

    def __init__(
        self,
        store: SQLiteWriter,
        live: LiveAnswerBuffer,
        providers: ProviderRegistry,
        packages: PackageManager,
        current_epoch: Callable[[], str],
        notify: Callable[[], None],
    ) -> None:
        """复用协调器的连接、包管理器和事件唤醒入口，不另建写连接。"""
        self.store = store
        self.live = live
        self.providers = providers
        self.packages = packages
        self.current_epoch = current_epoch
        self.notify = notify

    async def generate(
        self, epoch: str, sid: str, task: m.TaskInfo, batch: m.VisualSubmission | None = None,
    ) -> None:
        """回答独占优先权而非翻译并发槽，检索、取消和异常都在作用域内。"""
        async with self.providers.answering():
            try:
                await self._generate(epoch, sid, task, batch)
            finally:
                if batch:
                    batch.images.clear()

    async def _generate(
        self,
        epoch: str,
        sid: str,
        task: m.TaskInfo,
        batch: m.VisualSubmission | None,
    ) -> None:
        """专稿直出优先；缺配置直接失败，不调用向量、语音或其它生成供应商。"""
        db = self.store.db
        row = db.execute(
            "SELECT * FROM task_details WHERE session_id=? AND task_id=? AND status='running'",
            (sid, task.task_id),
        ).fetchone()
        if not row or epoch != self.current_epoch():
            return
        version = self.store.info(sid).package_version_id
        visual = row["source_kind"] == "visual"
        llm = self.providers.model(Capability.VISION if visual else Capability.CHAT)
        package = None if row["kind"] == "coding" else self.packages.frozen(version)
        text = row["text"]
        parent = parent_text(db, sid, row["parent_question_id"])
        snapshot = json.loads(row["prompt_snapshot"])
        draft = (
            layers.introduction(text, package) if row["kind"] == "intro" else ""
        )
        status = m.TerminalStatus.COMPLETED
        error = None
        header = coding.StemFilter()
        # 防止兼容服务把请求体当正文回显。跨帧匹配真实图像前缀，不让整段编码进入存储。
        prefixes = {image.data_base64[:32] for image in batch.images} if batch else set()
        # 可能是回显开头的短后缀也暂缓交付，确认是普通文字后再放行。
        partials = {prefix[:n] for prefix in prefixes for n in range(1, len(prefix))}
        tail = ""

        def publish(delta: str) -> bool:
            """只有本次提交成功才递增本地片号；旧帧被拒绝时立刻停止读网。"""
            nonlocal task
            if epoch != self.current_epoch():
                return False
            if not scheduler.accept_frame(self.live, epoch, sid, task, delta):
                return False
            task = task.model_copy(update={"delta_seq": task.delta_seq + 1})
            self.notify()
            return True

        try:
            if row["kind"] == "coding":
                # 代码题不进入检索分支。视觉追问仍使用原能力槽，只发送文字。
                if visual:
                    grant = self.store.grant_active(sid, "vision_cloud", epoch)
                    if not grant or (batch and grant != batch.grant_version):
                        raise GenerationError("请重新确认本场视觉授权")
                if not llm.status().configured:
                    raise GenerationError("请先配置视觉模型" if visual else NOT_CONFIGURED)
                previous = db.execute(
                    "SELECT source_text FROM task_details WHERE session_id=? AND question_id=? "
                    "AND kind='coding' AND source_kind=? AND task_id!=? "
                    "ORDER BY question_revision DESC,attempt DESC LIMIT 1",
                    (sid, task.question_id if task.attempt > 1 else row["parent_question_id"],
                     row["source_kind"], task.task_id),
                ).fetchone()
                stem = row["extracted_stem"] or parent
                request = coding.messages(
                    (stem + "\n" + text).strip() if stem != text else text,
                    row["code_language"], snapshot.get("oneShotInstruction", ""),
                    batch.images if batch else [], previous[0] if previous else "",
                )
                db.execute("UPDATE answer_tasks SET outbound_stage='sending' WHERE task_id=?",
                           (task.task_id,))
                response = llm.stream_multimodal(request) if batch else llm.stream(request)
                async with aclosing(response) as stream:
                    async for delta in stream:
                        if prefixes:
                            combined = tail + delta
                            if any(prefix in combined for prefix in prefixes):
                                raise GenerationError("视觉服务异常回显图像，已停止接收")
                            boundary = len(combined)
                            for start in range(max(0, boundary - 31), boundary):
                                if combined[start:] in partials:
                                    boundary = start
                                    break
                            delta, tail = combined[:boundary], combined[boundary:]
                        visible = header.feed(delta)
                        if visible and not publish(visible):
                            return
                if tail and (visible := header.feed(tail)) and not publish(visible):
                    return
                if not task.delta_seq:
                    raise GenerationError("未收到代码题解答")
            elif draft:
                if not publish(draft):
                    return
            elif not llm.status().configured:
                raise GenerationError(NOT_CONFIGURED)
            else:
                # 追问只拼接父题主干；单次指令绝不参与检索、过滤和授权集合计算。
                hits = await self.packages.retriever.search(
                    (parent + " " + text).strip(),
                    self.store.session_scope(sid),
                    package_version_id=version,
                )
                if epoch != self.current_epoch():
                    return
                with self.store.transaction():
                    if scheduler.lookup(db, sid, task.task_id) != task:
                        return
                    if package and not self.packages.frozen(version):
                        raise GenerationError("面试包已删除，请重新选择资料")
                    self.store.record_evidence(task.answer_version_id, hits)
                    db.execute(
                        "UPDATE answer_tasks SET outbound_stage='sending' WHERE task_id=?",
                        (task.task_id,),
                    )
                # 直到上一步重新验证权限并提交快照之后，才允许向回答槽位发起一次请求。
                request = layers.messages(
                    text, snapshot, hits, package, parent,
                    conversation=recent_conversation(db, sid, task.question_id),
                )
                async with aclosing(llm.stream(request)) as stream:
                    async for delta in stream:
                        if not publish(delta):
                            return
        except GenerationError as exc:
            status, error = exc.status, str(exc)
        except m.CommandError:
            status, error = (
                m.TerminalStatus.FAILED,
                "资料范围已变化，请重新提问",
            )
        except (ValueError, RuntimeError, OSError, sqlite3.Error):
            status, error = (
                m.TerminalStatus.FAILED,
                "生成失败，请检查服务或资料配置",
            )
        # CancelledError 不在上述分支内：取消方先在事务内写终态，再中断网络。
        if epoch != self.current_epoch():
            return
        if scheduler.accept_frame(self.live, epoch, sid, task, None, status, error, header.stem):
            self.notify()
