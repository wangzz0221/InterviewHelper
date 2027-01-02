"""在单个事件循环串行提交业务事务，提交成功后才通知订阅者和调度器。"""

import asyncio
import hashlib
import json
from collections.abc import AsyncIterator
from pathlib import Path
from uuid import uuid4

from shida_core import models as m
from shida_core.audio.manager import TrackManager
from shida_core.interview import scheduler, visual
from shida_core.interview.detector import Detection, QuestionDetector
from shida_core.interview.generation import AnswerEngine
from shida_core.interview.live import LiveAnswerBuffer
from shida_core.interview.translation import TranslationWorker
from shida_core.packages.manager import PackageManager, correct_hotwords
from shida_core.providers.openai_llm import OpenAiCompatibleStreamAdapter
from shida_core.providers.registry import Capability
from shida_core.rag.library import Library
from shida_core.sessions.detection import prepare
from shida_core.sessions.effects import Context, PostCommit
from shida_core.sessions.handlers import HANDLERS, candidate, question
from shida_core.sessions.subscription import subscribe
from shida_core.storage.db import SQLiteWriter


class SessionCoordinator:
    """唯一业务写入口；同步事务内无 await，不会与其他命令或流帧交叉。"""

    def __init__(self, data_dir: Path) -> None:
        self.epoch = uuid4().hex
        self.store = SQLiteWriter(data_dir, self.epoch)
        self.live = LiveAnswerBuffer(self.store)
        self.scheduler = scheduler.AnswerScheduler()
        self.library = Library(self.store, data_dir)
        self.packages = PackageManager(self.store, self.library.retriever)
        self.changed = asyncio.Event()
        self.providers = self.library.providers
        self.answers = AnswerEngine(
            self.store, self.live, self.providers, self.packages,
            lambda: self.epoch, self._notify, lambda: self._ending,
        )
        self.detector = QuestionDetector(self._detected)
        self.translator = TranslationWorker(
            self.store, self.providers, lambda: self.epoch, self._notify
        )
        self.tracks = TrackManager(
            self.store, lambda: self.epoch, self._notify, self.finalize_segment,
            self.detector.note_partial, self.providers,
        )
        self._draining: dict[str, str] = {}
        self._ending = False
        self._drain_lock = asyncio.Lock()

    @property
    def llm(self) -> OpenAiCompatibleStreamAdapter:
        """保留只读回答槽入口，配置替换统一经过注册表。"""
        return self.providers.model(Capability.CHAT)

    def _notify(self) -> None:
        """广播仅用于唤醒；每个订阅者凭自己的游标读库，慢客户端不会堆积队列。"""
        self.changed.set()
        self.changed = asyncio.Event()

    async def close(self) -> None:
        """先回收所有生产者，再释放单写连接。"""
        self._ending = True
        await self.detector.close()
        await self.library.downloader.cancel()
        await self.library.organizer.close()
        await self.translator.close()
        self.library.index.cancel_rebuild()
        if self.library.index.job:
            await asyncio.gather(self.library.index.job, return_exceptions=True)
        await self.tracks.close()
        await self.scheduler.close()
        await self.providers.aclose()
        for tid in list(self.live.running):
            self.live.discard(tid)
        self.store.db.close()

    def snapshot(self, session_id: str) -> m.Snapshot:
        """按同一提交点读取问题树与游标。"""
        with self.store.transaction(write=False):
            snapshot = self.store.snapshot(session_id, self.epoch)
            self.live.overlay(snapshot)
            for track in snapshot.tracks:
                run = self.tracks.active.get(track.source)
                if (
                    run
                    and run.sid == session_id
                    and run.state.track_epoch == track.track_epoch
                ):
                    track.level = run.state.level
            return snapshot

    def finalize_segment(self, segment: m.TranscriptSegment) -> None:
        """双轨首次定稿的唯一入口。先落库去重，提交成功后才启动判题与翻译。"""
        sid = segment.session_id
        info = self.store.info(sid)
        if info.status != "active" or not segment.is_final:
            return
        package = self.packages.frozen(info.package_version_id)
        raw = segment.text
        if package:
            corrected, _ = correct_hotwords(raw, package.hotwords)
            segment = segment.model_copy(update={"text": corrected})
        with self.store.transaction():
            if not self.store.finalize(self.epoch, segment, raw):
                return
        self._notify()
        # 正常结束仍允许最后一条字幕归档，但不能再据此发起收费请求。
        if not self._ending:
            self.detector.feed(
                segment,
                info.trigger_mode,
                scheduler.manual_busy(self.store.db, sid),
            )
            self.translator.submit(segment, package)

    def _context(self) -> Context:
        """事务内读取同一代次，处理器不直接操作协程。"""
        return Context(self.store, self.epoch, self.live, self.tracks,
                       self.packages, self.providers, self._ending)

    async def _detected(self, detection: Detection) -> None:
        """判题只在异步预览完成后打开事务，复用正式受理和提交路径。"""
        command = await prepare(self, detection)
        if command is None:
            return
        with self.store.transaction():
            if isinstance(command, m.AskCommand):
                _, effects = question.handle(self._context(), command, source="auto")
            else:
                _, effects = candidate.handle(self._context(), command)
        self._apply(command.session_id, effects)

    @staticmethod
    def _digest(cmd: m.Command) -> str:
        """按规范化默认值和键序生成摘要，不含传输凭据。"""
        data = cmd.model_dump(mode="json", exclude={"command_id"})
        # v1/v2 将 mock=null 等旧字段纳入摘要。只去掉新增且为空的字段，
        # 不能全局 exclude_none，否则同一条历史命令重播会误判为异参复用。
        for key in (
            "package_id",
            "trigger_mode",
            "ephemeral",
            "parent_question_id",
            "one_shot_instruction",
            "segment_ids",
            "code_language",
        ):
            if data["payload"].get(key) is None:
                data["payload"].pop(key, None)
        # false 等价于历史请求未提供该字段；显式开启则必须改变摘要。
        if data["payload"].get("use_all_documents") is False:
            data["payload"].pop("use_all_documents")
        canonical = json.dumps(
            data,
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(canonical.encode()).hexdigest()

    def _prior(self, cmd: m.Command | m.VisualSubmission, digest: str) -> m.CommandReceipt | None:
        """先去重再碰设备；正在等待尾句的标识同样禁止异参复用。"""
        prior = self.store.db.execute(
            "SELECT digest, receipt FROM command_receipts WHERE command_id=?",
            (cmd.command_id,),
        ).fetchone()
        if (prior and prior["digest"] != digest) or (
            self._draining.get(cmd.command_id, digest) != digest
        ):
            raise m.CommandError(m.ErrorCode.CONFLICT, "命令标识已用于其他参数")
        if not prior:
            return None
        saved = self._read_receipt(prior["receipt"])
        if isinstance(cmd, (m.AskCommand, m.EditCommand, m.RetryCommand)):
            # 旧库没有调度标记，仍按原摘要重放。新库即使摘要相同也禁止在
            # 同一个 commandId 下把显式默认模拟改成收费生成，反向同理。
            assert isinstance(saved.result, m.TaskInfo)
            row = self.store.db.execute(
                "SELECT json_extract(prompt_snapshot,'$.requestMode') "
                "FROM answer_versions WHERE answer_version_id=?",
                (saved.result.answer_version_id,),
            ).fetchone()
            if row and row[0] and row[0] != scheduler.request_mode(cmd.payload):
                raise m.CommandError(m.ErrorCode.CONFLICT, "命令调度方式不一致")
        return saved

    def _read_receipt(self, raw: str) -> m.CommandReceipt:
        """幂等重放保留原始身份和游标，但不能绕过回执产生之后的资料撤销。"""
        receipt = m.CommandReceipt.model_validate_json(raw)
        result = receipt.result
        if receipt.session_id and isinstance(result, (m.TaskInfo, m.QuestionCandidate)):
            # 多数受理回执只含流坐标，避免一次幂等重放就遍历全库授权。
            items = result.citations if isinstance(result, m.TaskInfo) else result.evidence_preview
            if not items:
                return receipt
            allowed = set(self.store.session_scope(receipt.session_id))
            if isinstance(result, m.TaskInfo):
                for item in result.citations:
                    if item.version_id not in allowed:
                        item.redact()
            else:
                result.evidence_preview = [
                    item for item in result.evidence_preview if item.version_id in allowed
                ]
        return receipt

    def receipt(self, command_id: str) -> m.CommandReceipt:
        """回执保持原始提交号，不重放任何副作用。"""
        row = self.store.db.execute(
            "SELECT receipt FROM command_receipts WHERE command_id=?", (command_id,)
        ).fetchone()
        if not row or row[0] == "{}":
            raise m.CommandError(m.ErrorCode.NOT_FOUND, "命令回执不存在", 404)
        return self._read_receipt(row[0])

    def submit_visual(self, batch: m.VisualSubmission) -> m.CommandReceipt:
        """两重去重均在抢占之前完成，图像只通过提交后计划交给协程。"""
        digest = hashlib.sha256(batch.model_dump_json().encode()).hexdigest()
        sid = batch.session_id
        with self.store.transaction() as db:
            if prior := self._prior(batch, digest):
                return prior
            saved = db.execute(
                "SELECT command_id FROM capture_submissions WHERE session_id=? AND batch_id=?",
                (sid, batch.batch_id),
            ).fetchone()
            plan = None
            if saved:
                result = self.receipt(saved[0])
            else:
                task, plan = visual.accept(self._context(), batch)
                result = m.CommandReceipt(
                    command_id=batch.command_id, session_id=sid, result=task,
                    committed_seq=self.store.info(sid).committed_seq,
                )
            db.execute(
                "INSERT INTO command_receipts VALUES (?,?,?)",
                (batch.command_id, digest, result.model_dump_json(by_alias=True)),
            )
        if plan:
            self._apply(sid, plan)
        return result

    def _validate_session(self, cmd: m.SessionCommand, drained: bool) -> None:
        """仅收尾命令在等待前检查游标，尾句本身也可能推进提交号。"""
        info = self.store.info(cmd.session_id)
        if info.status != "active" and not isinstance(cmd, m.CancelCommand):
            raise m.CommandError(m.ErrorCode.SESSION_NOT_ACTIVE, "会话已结束")
        if (
            not drained
            and not isinstance(cmd, (m.EditCommand, m.RetryCommand))
            and cmd.expected_version not in (None, info.committed_seq)
            and not (
                isinstance(cmd, m.StopCommand)
                and cmd.type == "Session.EmergencyStop"
            )
        ):
            raise m.CommandError(m.ErrorCode.CONFLICT, "会话已更新，请刷新快照")

    async def dispatch(self, cmd: m.Command) -> m.CommandReceipt:
        """网络等待不持有 SQLite 事务，紧停和关闭本人转写绕过收尾锁。"""
        if cmd.type == "Session.End" or isinstance(cmd, m.TrackStopCommand):
            async with self._drain_lock:
                digest = self._digest(cmd)
                prior = self._prior(cmd, digest)
                if prior:
                    return prior
                self._validate_session(cmd, False)
                self._draining[cmd.command_id] = digest
                self._ending = cmd.type == "Session.End"
                if self._ending:
                    # 在等待声卡尾句前先关闭判题、翻译闸门，不能等 drain 超时。
                    self.detector.reset()
                    self.translator.cancel()
                sources = (
                    [cmd.payload.source]
                    if isinstance(cmd, m.TrackStopCommand)
                    else list(self.tracks.active)
                )
                owners = {src: self.tracks.active.get(src) for src in sources}
                try:
                    await asyncio.gather(
                        *(
                            self.tracks.drain(run)
                            for run in owners.values()
                            if run
                        )
                    )
                    # 等待期间用户可以快捷关闭并再次开启本人转写，旧停止命令
                    # 不能切断新开的连接，即便新旧命令都未指定会话游标。
                    if any(
                        src in self.tracks.active
                        and self.tracks.active[src] is not owner
                        for src, owner in owners.items()
                    ):
                        raise m.CommandError(
                            m.ErrorCode.CONFLICT, "音轨已重新开启"
                        )
                    return self.execute(cmd, drained=True)
                finally:
                    del self._draining[cmd.command_id]
                    self._ending = False

        # 关闭本人转写时先同步切断采集与连接，再有界等待驱动释放。
        mic = self.tracks.active.get("mic")
        receipt = self.execute(cmd)
        if (
            isinstance(cmd, m.TranscriptionCommand)
            and not cmd.payload.enabled
            and mic
            and mic.capture
            and mic.capture.stopped.is_set()
        ):
            await mic.capture.released()
        return receipt

    def execute(
        self, cmd: m.Command, *, drained: bool = False
    ) -> m.CommandReceipt:
        """业务、事件和回执共同提交或回滚；设备副作用只执行一次。"""
        digest = self._digest(cmd)
        with self.store.transaction() as db:
            prior = self._prior(cmd, digest)
            if prior:
                return prior
            if isinstance(cmd, m.SessionCommand):
                self._validate_session(cmd, drained)
            result, effects = HANDLERS[type(cmd)](self._context(), cmd)
            sid = cmd.session_id if isinstance(cmd, m.SessionCommand) else (
                result.session_id if isinstance(result, m.Snapshot) else None
            )
            receipt = m.CommandReceipt(
                command_id=cmd.command_id, session_id=sid, result=result,
                committed_seq=self.store.info(sid).committed_seq if sid else None,
            )
            db.execute(
                "INSERT INTO command_receipts VALUES (?, ?, ?)",
                (
                    cmd.command_id,
                    digest,
                    receipt.model_dump_json(by_alias=True),
                ),
            )
        self._apply(sid, effects)
        return receipt

    def _apply(self, sid: str | None, plan: PostCommit) -> None:
        """先切代和关闭旧入口，再启停设备，最后回收旧任务并启动新流。"""
        if plan.new_epoch:
            self.epoch = plan.new_epoch
        if plan.reset_detection == "reset":
            self.detector.reset()
        elif plan.reset_detection == "abort_pending":
            self.detector.abort_pending()
        if plan.reset_translation:
            self.translator.cancel()
        if plan.begin_session:
            self.tracks.begin_session()
        for source in plan.stop_tracks:
            self.tracks.abort(source)
        if plan.start_track:
            assert sid
            package = self.packages.frozen(self.store.info(sid).package_version_id)
            self.tracks.start(sid, plan.start_track, plan.track_mock, package)
        for tid in plan.cancel_tasks:
            self.live.discard(tid)
        self.scheduler.cancel(plan.cancel_tasks)
        if plan.protect_manual:
            self.detector.protect_manual()
        if task := plan.register:
            assert sid
            epoch = self.epoch
            self.live.start(sid, task)
            if plan.start_mock:
                self.scheduler.start(
                    task, plan.start_mock,
                    lambda binding, delta: self.publish(epoch, sid, binding, delta),
                )
            elif plan.schedule_generation:
                self.scheduler.schedule(task, self.answers.generate(epoch, sid, task, plan.visual))
        self._notify()

    def publish(
        self,
        epoch: str,
        session_id: str,
        binding: m.TaskInfo,
        delta: str | None,
    ) -> bool:
        """先按服务代次隔离，再在事务内按任务坐标和终态隔离。"""
        if epoch != self.epoch:
            return False
        accepted = scheduler.accept_frame(self.live, epoch, session_id, binding, delta)
        if accepted:
            self._notify()
        return accepted

    def events(
        self, sid: str, cursor: int, epoch: str
    ) -> AsyncIterator[m.EventEnvelope]:
        """在握手前捕获起点；已在回放范围内的任务由创建事件重置起点。"""
        return subscribe(self, sid, cursor, epoch, self.live.positions(sid))
