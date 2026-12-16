"""在单个事件循环串行提交业务事务，提交成功后才通知订阅者和调度器。"""

import asyncio
import hashlib
import json
from collections.abc import AsyncIterator
from pathlib import Path
from uuid import uuid4

from shida_core import models as m
from shida_core.audio.manager import TrackManager
from shida_core.interview import scheduler
from shida_core.interview.detector import Detection, QuestionDetector, classify
from shida_core.interview.generation import AnswerEngine, parent_text
from shida_core.interview.translation import TranslationWorker
from shida_core.packages.manager import PackageManager, correct_hotwords
from shida_core.providers.openai_llm import (
    NOT_CONFIGURED,
    OpenAiCompatibleStreamAdapter,
)
from shida_core.rag.library import Library
from shida_core.storage.db import SQLiteWriter, append_event, now


class SessionCoordinator:
    """唯一业务写入口；同步事务内无 await，不会与其他命令或流帧交叉。"""

    def __init__(self, data_dir: Path) -> None:
        self.epoch = uuid4().hex
        self.store = SQLiteWriter(data_dir, self.epoch)
        self.scheduler = scheduler.AnswerScheduler()
        self.library = Library(self.store, data_dir)
        self.packages = PackageManager(self.store, self.library.retriever)
        self._changed = asyncio.Event()
        self.llm = OpenAiCompatibleStreamAdapter()
        self.answers = AnswerEngine(
            self.store, self.packages, lambda: self.epoch, self._notify
        )
        self.detector = QuestionDetector(self._detected)
        self.translator = TranslationWorker(
            self.store, lambda: self.epoch, self._notify
        )
        self.tracks = TrackManager(
            self.store, lambda: self.epoch, self._notify, self.finalize_segment,
            self.detector.note_partial,
        )
        self._draining: dict[str, str] = {}
        self._ending = False
        self._drain_lock = asyncio.Lock()

    def _notify(self) -> None:
        """广播仅用于唤醒；每个订阅者凭自己的游标读库，慢客户端不会堆积队列。"""
        self._changed.set()
        self._changed = asyncio.Event()

    async def close(self) -> None:
        """先回收所有生产者，再释放单写连接。"""
        self._ending = True
        await self.detector.close()
        await self.library.downloader.cancel()
        await self.translator.close()
        self.library.index.cancel_rebuild()
        if self.library.index.job:
            await asyncio.gather(self.library.index.job, return_exceptions=True)
        await self.tracks.close()
        await self.scheduler.close()
        self.store.db.close()

    def snapshot(self, session_id: str) -> m.Snapshot:
        """按同一提交点读取问题树与游标。"""
        with self.store.transaction(write=False):
            snapshot = self.store.snapshot(session_id, self.epoch)
            for track in snapshot.tracks:
                run = self.tracks.active.get(track.source)
                if (
                    run
                    and run.sid == session_id
                    and run.state.track_epoch == track.track_epoch
                ):
                    track.level = run.state.level
            return snapshot

    def _package_prompt(self, sid: str) -> str:
        """从启动时版本取得岗位指令，不能由问题载荷伪造版本。"""
        package = self.packages.frozen(self.store.info(sid).package_version_id)
        return package.package_prompt if package else ""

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
            self.translator.submit(segment, self.llm)

    async def _detected(self, detection: Detection) -> None:
        """自动通道无权抢占主动任务；后台候选只做本地预览，绝不排队自动重发。"""
        sid = detection.session_id
        info = self.store.info(sid)
        if (
            self._ending
            or info.status != "active"
            or info.trigger_mode != detection.mode
        ):
            return
        db = self.store.db
        last = db.execute(
            "SELECT question_id FROM questions WHERE session_id=? ORDER BY rowid DESC LIMIT 1",
            (sid,),
        ).fetchone()
        kind = classify(detection.text, bool(last))
        parent = last[0] if last and kind == "followup" else None
        epoch = self.epoch
        if (
            detection.mode == "auto"
            and not detection.candidate_only
            and not detection.blocked
            and not scheduler.manual_busy(db, sid)
        ):
            # 检查与登记之间没有 await，用户主动任务不可能在空隙中被覆盖。
            ask = m.AskCommand(
                type="Question.Ask",
                command_id=uuid4().hex,
                session_id=sid,
                payload=m.AskPayload(
                    text=detection.text,
                    parent_question_id=parent,
                    segment_ids=detection.segment_ids,
                ),
            )
            with self.store.transaction():
                task, _ = scheduler.submit(
                    db,
                    epoch,
                    ask,
                    source="auto",
                    kind=kind,
                    package_prompt=self._package_prompt(sid),
                )
            self.scheduler.schedule(
                task, self.answers.generate(epoch, sid, task, self.llm)
            )
        else:
            version = info.package_version_id
            generation = self.detector.generation
            query = (
                parent_text(db, sid, parent) + " " + detection.text
            ).strip()
            evidence = await self.library.retriever.search(
                query,
                self.store.session_scope(sid),
                package_version_id=version,
                local_only=True,
            )
            current = self.store.info(sid)
            if (
                self._ending
                or current.status != "active"
                or current.trigger_mode != detection.mode
                or epoch != self.epoch
                or generation != self.detector.generation
            ):
                return
            candidate = m.QuestionCandidate(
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
            with self.store.transaction():
                db.execute(
                    "INSERT INTO question_candidates(candidate_id,session_id,text,kind,"
                    "segment_ids,parent_question_id,status,evidence_preview,created_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (
                        candidate.candidate_id,
                        sid,
                        candidate.text,
                        kind,
                        json.dumps(candidate.segment_ids),
                        parent,
                        candidate.status,
                        json.dumps([c.wire() for c in evidence]),
                        candidate.created_at,
                    ),
                )
                append_event(
                    db, epoch, sid, "Candidate.Updated", candidate.wire()
                )
        self._notify()

    def _preflight(self, config: m.SessionConfig) -> m.Preflight:
        """只宣告已实现能力，禁止静默接受未支持的场景。"""
        blockers = []
        if config.package_id:
            self.packages.get(config.package_id)
        if config.scenario != "general":
            blockers.append("仅支持通用面试")
        if self.store.db.execute(
            "SELECT 1 FROM sessions WHERE status='active'"
        ).fetchone():
            blockers.append("已有活动会话")
        warnings = []
        if not self.tracks.config.status().configured:
            warnings.append("未配置语音识别密钥，仍可手动提问")
        if not self.llm.status().configured:
            warnings.append(NOT_CONFIGURED)
        return m.Preflight(
            capabilities=m.CAPABILITIES,
            blockers=blockers,
            warnings=warnings,
        )

    def _setup(self, cmd: m.SetupCommand) -> m.CommandReceipt:
        """预检不消耗会话序号；启动在事务内再次检查单活动约束。"""
        check = self._preflight(cmd.payload)
        if cmd.type == "Session.Preflight":
            return m.CommandReceipt(command_id=cmd.command_id, result=check)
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
            self.packages.get(config.package_id) if config.package_id else None
        )
        mode = config.trigger_mode or (
            package.default_trigger_mode if package else "auto"
        )
        self.store.db.execute(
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
        append_event(self.store.db, self.epoch, sid, "Session.Started", {})
        snapshot = self.store.snapshot(sid, self.epoch)
        return m.CommandReceipt(
            command_id=cmd.command_id,
            session_id=sid,
            committed_seq=snapshot.committed_seq,
            result=snapshot,
        )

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

    def _prior(self, cmd: m.Command, digest: str) -> m.CommandReceipt | None:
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
        saved = m.CommandReceipt.model_validate_json(prior["receipt"])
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

    def _candidate_command(
        self, cmd: m.ConfirmCommand | m.DismissCommand
    ) -> tuple[m.QuestionCandidate | m.TaskInfo, list[str]]:
        """条件更新只允许本场 pending 转移一次；候选、题目、事件和回执同事务。"""
        db = self.store.db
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
        candidate = self.store.candidate(row)
        append_event(
            db,
            self.epoch,
            cmd.session_id,
            "Candidate.Updated",
            candidate.wire(),
        )
        if isinstance(cmd, m.DismissCommand):
            return candidate, []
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
        return scheduler.submit(
            db,
            self.epoch,
            ask,
            source="candidate",
            kind=None
            if confirm and cmd.payload.edited_text and candidate.kind == "intro"
            else candidate.kind,
            package_prompt=self._package_prompt(cmd.session_id),
        )

    def execute(
        self, cmd: m.Command, *, drained: bool = False
    ) -> m.CommandReceipt:
        """业务、事件和回执共同提交或回滚；设备副作用只执行一次。"""
        digest = self._digest(cmd)
        epoch = self.epoch
        stops: list[str] = []
        reset_detection = reset_translation = False
        stop_tracks: list[m.TrackSource] = []
        start_track: m.TrackState | None = None
        with self.store.transaction() as db:
            prior = self._prior(cmd, digest)
            if prior:
                return prior

            if isinstance(cmd, m.SetupCommand):
                receipt = self._setup(cmd)
            else:
                sid = cmd.session_id
                self._validate_session(cmd, drained)
                result: (
                    m.SessionInfo
                    | m.TaskInfo
                    | m.TrackState
                    | m.TranscriptSegment
                    | m.TranslationState
                    | m.ModePayload
                    | m.QuestionCandidate
                )
                if isinstance(cmd, m.StopCommand):
                    emergency = cmd.type == "Session.EmergencyStop"
                    if emergency:
                        # 在新代次提交紧停，只有成功提交后才切换内存中的代次。
                        epoch = uuid4().hex
                    stop_tracks = list(self.tracks.active)
                    for source in stop_tracks:
                        self.tracks.plan_stop(sid, source, epoch)
                    stops = scheduler.stop_running(db, epoch, sid)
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
                    result = self.store.info(sid)
                elif isinstance(cmd, m.ModeCommand):
                    reset_detection = (
                        self.store.info(sid).trigger_mode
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
                elif isinstance(cmd, m.TranslationCommand):
                    previous = self.store.translation(sid)
                    db.execute(
                        "UPDATE sessions SET translation_enabled=?,"
                        "translation_lang=coalesce(?,translation_lang) WHERE session_id=?",
                        (cmd.payload.enabled, cmd.payload.target_language, sid),
                    )
                    result = self.store.translation(sid)
                    reset_translation = previous != result
                    append_event(
                        db,
                        epoch,
                        sid,
                        "Translation.StateChanged",
                        result.wire(),
                    )
                elif isinstance(cmd, (m.ConfirmCommand, m.DismissCommand)):
                    result, stops = self._candidate_command(cmd)
                elif isinstance(cmd, m.CorrectCommand):
                    result = self.store.correct(epoch, cmd)
                elif isinstance(
                    cmd,
                    (
                        m.TrackStartCommand,
                        m.TrackStopCommand,
                        m.TranscriptionCommand,
                    ),
                ):
                    if isinstance(cmd, m.TrackStopCommand) or (
                        isinstance(cmd, m.TranscriptionCommand)
                        and not cmd.payload.enabled
                    ):
                        stop_tracks = [cmd.payload.source]
                        lost = (
                            isinstance(cmd, m.TrackStopCommand)
                            and cmd.payload.reason == "device_lost"
                        )
                        result = self.tracks.plan_stop(
                            sid,
                            cmd.payload.source,
                            epoch,
                            "音频设备已断开" if lost else None,
                        )
                    else:
                        if self._ending:
                            raise m.CommandError(
                                m.ErrorCode.CONFLICT, "会话正在结束"
                            )
                        start_track = self.tracks.plan_start(sid, cmd.payload)
                        result = start_track
                elif isinstance(cmd, m.CancelCommand):
                    current = scheduler.lookup(db, sid, cmd.payload.task_id)
                    result = scheduler.finish(
                        db, epoch, sid, current, m.TerminalStatus.CANCELLED
                    )
                    stops = [current.task_id]
                else:
                    result, stops = scheduler.submit(
                        db, epoch, cmd, package_prompt=self._package_prompt(sid)
                    )
                receipt = m.CommandReceipt(
                    command_id=cmd.command_id,
                    session_id=sid,
                    result=result,
                    committed_seq=self.store.info(sid).committed_seq,
                )
            db.execute(
                "INSERT INTO command_receipts VALUES (?, ?, ?)",
                (
                    cmd.command_id,
                    digest,
                    receipt.model_dump_json(by_alias=True),
                ),
            )

        self.epoch = epoch
        if cmd.type == "Session.Start":
            self.tracks.begin_session()
        if isinstance(cmd, m.StopCommand) or cmd.type == "Session.Start":
            reset_translation = True
            self.detector.reset()
        elif reset_detection:
            self.detector.abort_pending()
        if reset_translation:
            self.translator.cancel()
        for source in stop_tracks:
            self.tracks.abort(source)
        if start_track:
            mock = (
                isinstance(cmd, m.TrackStartCommand) and cmd.payload.mock_mode
            )
            self.tracks.start(sid, start_track, mock)
        self.scheduler.cancel(stops)
        if isinstance(
            cmd, (m.AskCommand, m.EditCommand, m.RetryCommand, m.ConfirmCommand)
        ):
            self.detector.protect_manual()
            task = receipt.result
            assert isinstance(task, m.TaskInfo)
            # 保持历史摘要算法不变，只在首次受理后的调度分支检查字段是否显式传入。
            if (
                not isinstance(cmd, m.ConfirmCommand)
                and scheduler.request_mode(cmd.payload) != "generate"
            ):
                if cmd.payload.mock is not None:
                    self.scheduler.start(
                        task,
                        cmd.payload.mock,
                        lambda binding, delta: self.publish(
                            epoch, cmd.session_id, binding, delta
                        ),
                    )
            else:
                self.scheduler.schedule(
                    task,
                    self.answers.generate(
                        epoch, cmd.session_id, task, self.llm
                    ),
                )
        self._notify()
        return receipt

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
        with self.store.transaction() as db:
            accepted = scheduler.accept_frame(
                db, epoch, session_id, binding, delta
            )
        if accepted:
            self._notify()
        return accepted

    async def events(
        self, sid: str, cursor: int, epoch: str
    ) -> AsyncIterator[m.EventEnvelope]:
        """回放和实时订阅共用同一游标，先保存唤醒句柄再检查是否有新提交。"""
        serial = self.tracks.serial
        while True:
            wake = self._changed
            batch = (
                self.store.replay(sid, cursor, epoch)
                if epoch == self.epoch
                else None
            )
            if batch is None:
                yield m.EventEnvelope(
                    m.SnapshotNotice(
                        service_epoch=self.epoch,
                        event_id=uuid4().hex,
                        session_id=sid,
                        occurred_at=now(),
                        type="Snapshot.Required",
                        payload=m.SnapshotRequired(
                            reason="epochChanged"
                            if epoch != self.epoch
                            else "gap"
                        ),
                    )
                )
                return
            if not batch:
                # 持久事件先追平。每次只取一个仍有效的最近值，避免慢端在定稿后
                # 再发出此前排队的临时句，也不为各订阅者保留无限队列。
                pending = min(
                    (
                        (seq, event)
                        for seq, event in self.tracks.latest.values()
                        if seq > serial and event.root.session_id == sid
                    ),
                    default=None,
                )
                if pending:
                    serial, event = pending
                    yield event
                    continue
                await wake.wait()
            for event in batch:
                if epoch != self.epoch:
                    break
                yield event
                cursor += 1
