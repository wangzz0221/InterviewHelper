"""SQLite 单写连接、版本化迁移、启动恢复和一致性读模型。"""

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from shida_core import models as m

_SCHEMA_V1 = """
BEGIN IMMEDIATE;
CREATE TABLE schema_migrations(
    version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE sessions(
    session_id TEXT PRIMARY KEY, scenario TEXT NOT NULL, status TEXT NOT NULL,
    started_at TEXT NOT NULL, ended_at TEXT, committed_seq INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX one_active_session ON sessions(status) WHERE status='active';
CREATE TABLE questions(
    question_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions
);
CREATE INDEX questions_by_session ON questions(session_id);
CREATE TABLE question_versions(
    question_version_id TEXT PRIMARY KEY, question_id TEXT NOT NULL REFERENCES questions,
    question_revision INTEGER NOT NULL, text TEXT NOT NULL,
    UNIQUE(question_id, question_revision)
);
CREATE TABLE answer_versions(
    answer_version_id TEXT PRIMARY KEY,
    question_version_id TEXT NOT NULL REFERENCES question_versions,
    attempt INTEGER NOT NULL, content_format TEXT NOT NULL,
    source_text TEXT NOT NULL DEFAULT '', delta_seq INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'running', UNIQUE(question_version_id, attempt)
);
CREATE TABLE answer_tasks(
    task_id TEXT PRIMARY KEY,
    answer_version_id TEXT NOT NULL UNIQUE REFERENCES answer_versions,
    status TEXT NOT NULL DEFAULT 'running'
);
CREATE TABLE command_receipts(
    command_id TEXT PRIMARY KEY, digest TEXT NOT NULL, receipt TEXT NOT NULL
);
CREATE TABLE session_events(
    session_id TEXT NOT NULL REFERENCES sessions, committed_seq INTEGER NOT NULL,
    service_epoch TEXT NOT NULL, event_id TEXT NOT NULL UNIQUE, occurred_at TEXT NOT NULL,
    type TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(session_id, committed_seq)
);
CREATE VIEW task_details AS
    SELECT q.session_id, q.rowid AS ordinal, q.question_id,
           v.question_version_id, v.question_revision, v.text,
           a.answer_version_id, a.attempt, a.content_format, a.source_text,
           a.delta_seq, t.task_id, t.status
    FROM questions q JOIN question_versions v USING(question_id)
    JOIN answer_versions a USING(question_version_id)
    JOIN answer_tasks t USING(answer_version_id);
CREATE VIEW session_details AS
    SELECT s.*, (SELECT count(*) FROM questions q WHERE q.session_id=s.session_id)
        AS question_count FROM sessions s;
INSERT INTO schema_migrations(version) VALUES (1);
COMMIT;
"""

_MIGRATE_V2 = """
BEGIN IMMEDIATE;
CREATE TABLE track_intervals(
    interval_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions,
    source TEXT NOT NULL, track_epoch INTEGER NOT NULL,
    device_id TEXT, device_name TEXT, status TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, gap_reason TEXT,
    error_message TEXT
);
CREATE UNIQUE INDEX active_track ON track_intervals(session_id, source)
    WHERE ended_at_ms IS NULL;
CREATE INDEX intervals_by_track ON track_intervals(session_id, source);
CREATE TABLE segments(
    segment_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions,
    source TEXT NOT NULL, track_epoch INTEGER NOT NULL, item_id TEXT NOT NULL,
    start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
    raw_text TEXT NOT NULL, current_text TEXT NOT NULL, revision INTEGER NOT NULL,
    is_final INTEGER NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(session_id, source, track_epoch, item_id)
);
CREATE INDEX segments_by_time ON segments(session_id, start_ms);
CREATE TABLE segment_revisions(
    revision_id TEXT PRIMARY KEY, segment_id TEXT NOT NULL REFERENCES segments,
    revision INTEGER NOT NULL, text TEXT NOT NULL, editor TEXT NOT NULL,
    created_at TEXT NOT NULL, UNIQUE(segment_id, revision)
);
-- 老启动回执也必须能按新契约重放，不能从已经变化的会话重新生成。
UPDATE command_receipts SET receipt=json_set(
    receipt, '$.result.tracks', json('[]'), '$.result.segments', json('[]')
) WHERE json_type(receipt, '$.result.questions')='array';
INSERT INTO schema_migrations(version) VALUES (2);
COMMIT;
"""


# 只追加列，历史会话不会被隐式绑定到任何包。回执迁移和 DDL 共用一个
# 事务，最后才写版本号；中断时 SQLite 可回滚全部变更，不留下半个 v3。
_SESSION_VIEW = """
DROP VIEW IF EXISTS session_details;
CREATE VIEW session_details AS
    SELECT s.session_id, s.scenario, s.status, s.started_at, s.ended_at,
           s.committed_seq, s.package_id, s.package_version_id, s.package_name,
           s.trigger_mode, s.use_all_documents, (SELECT count(*) FROM questions q WHERE q.session_id=s.session_id)
           AS question_count FROM sessions s;
"""
_MIGRATE_V3 = """
BEGIN IMMEDIATE;
ALTER TABLE sessions ADD COLUMN package_id TEXT;
ALTER TABLE sessions ADD COLUMN use_all_documents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN package_version_id TEXT;
ALTER TABLE sessions ADD COLUMN package_name TEXT;
ALTER TABLE sessions ADD COLUMN trigger_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE sessions ADD COLUMN translation_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN translation_lang TEXT NOT NULL DEFAULT 'zh-CN';
ALTER TABLE questions ADD COLUMN parent_question_id TEXT REFERENCES questions;
ALTER TABLE questions ADD COLUMN kind TEXT NOT NULL DEFAULT 'general';
ALTER TABLE questions ADD COLUMN trigger_source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE answer_versions ADD COLUMN error_message TEXT;
ALTER TABLE answer_versions ADD COLUMN prompt_snapshot TEXT NOT NULL DEFAULT '{}';
CREATE TABLE question_segments(
    question_id TEXT NOT NULL REFERENCES questions,
    segment_id TEXT NOT NULL REFERENCES segments,
    PRIMARY KEY(question_id, segment_id)
);
DROP VIEW task_details;
CREATE VIEW task_details AS
    SELECT q.session_id, q.rowid AS ordinal, q.question_id, q.parent_question_id,
           q.kind, q.trigger_source, v.question_version_id, v.question_revision, v.text,
           a.answer_version_id, a.attempt, a.content_format, a.source_text,
           a.error_message, a.prompt_snapshot, a.delta_seq, t.task_id, t.status
    FROM questions q JOIN question_versions v USING(question_id)
    JOIN answer_versions a USING(question_version_id)
    JOIN answer_tasks t USING(answer_version_id);
""" + _SESSION_VIEW + """

CREATE TABLE documents(
    document_id TEXT PRIMARY KEY, title TEXT NOT NULL, file_name TEXT NOT NULL,
    doc_kind TEXT NOT NULL, cloud_consent INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE document_versions(
    version_id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents,
    content_hash TEXT NOT NULL, char_count INTEGER NOT NULL,
    parse_status TEXT NOT NULL, parse_warning TEXT
);
CREATE INDEX versions_by_document ON document_versions(document_id);
CREATE TABLE chunks(
    chunk_id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES document_versions,
    ordinal INTEGER NOT NULL, title_path TEXT NOT NULL, page_number INTEGER,
    text TEXT NOT NULL, char_start INTEGER NOT NULL, char_end INTEGER NOT NULL,
    content_hash TEXT NOT NULL, UNIQUE(version_id, ordinal)
);
CREATE VIRTUAL TABLE chunks_fts USING fts5(chunk_id UNINDEXED, search_tokens);
CREATE TABLE index_generations(
    generation_id TEXT PRIMARY KEY, mode TEXT NOT NULL, provider TEXT NOT NULL,
    model TEXT NOT NULL, dimension INTEGER NOT NULL, normalize INTEGER NOT NULL,
    query_prefix TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE index_members(
    generation_id TEXT NOT NULL REFERENCES index_generations,
    chunk_id TEXT NOT NULL REFERENCES chunks ON DELETE CASCADE,
    vector_blob BLOB NOT NULL, PRIMARY KEY(generation_id, chunk_id)
);
CREATE INDEX members_by_chunk ON index_members(chunk_id);
CREATE TABLE packages(
    package_id TEXT PRIMARY KEY, current_version_id TEXT, deleted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE package_versions(
    version_id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES packages,
    revision INTEGER NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(package_id, revision)
);
CREATE TABLE source_bindings(
    package_version_id TEXT NOT NULL REFERENCES package_versions,
    document_version_id TEXT NOT NULL REFERENCES document_versions,
    PRIMARY KEY(package_version_id, document_version_id)
);
-- 冻结的是可见范围上界，而不是永久授权。解绑立即收窄范围，新绑定不扩大旧会话。
CREATE VIEW effective_bindings AS
    SELECT b.package_version_id, b.document_version_id
    FROM source_bindings b JOIN package_versions pv ON pv.version_id=b.package_version_id
    JOIN packages p ON p.package_id=pv.package_id
    JOIN source_bindings live ON live.package_version_id=p.current_version_id
        AND live.document_version_id=b.document_version_id
    JOIN document_versions v ON v.version_id=b.document_version_id
    JOIN documents d USING(document_id)
    WHERE p.deleted=0 AND d.deleted=0 AND v.parse_status!='revoked';
-- 删除原件或分块也不能破坏旧答案的引用快照，因此这里不对 chunks 设级联删除。
CREATE TABLE evidence_uses(
    answer_version_id TEXT NOT NULL REFERENCES answer_versions, citation_index INTEGER NOT NULL,
    chunk_id TEXT NOT NULL, document_id TEXT NOT NULL, version_id TEXT NOT NULL,
    document_title TEXT NOT NULL, doc_kind TEXT NOT NULL, title_path TEXT NOT NULL,
    page_number INTEGER, snippet TEXT NOT NULL, channel TEXT NOT NULL, score REAL NOT NULL,
    conflict_note TEXT, PRIMARY KEY(answer_version_id, citation_index)
);
CREATE TABLE question_candidates(
    candidate_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions,
    text TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'general',
    segment_ids TEXT NOT NULL DEFAULT '[]', parent_question_id TEXT REFERENCES questions,
    status TEXT NOT NULL DEFAULT 'pending', evidence_preview TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX candidates_by_session ON question_candidates(session_id);
CREATE TABLE segment_translations(
    segment_id TEXT NOT NULL REFERENCES segments, session_id TEXT NOT NULL REFERENCES sessions,
    target_language TEXT NOT NULL, translated_text TEXT NOT NULL,
    PRIMARY KEY(segment_id, target_language)
);
CREATE TABLE prompt_settings(
    id INTEGER PRIMARY KEY CHECK(id=1), global_pref TEXT NOT NULL DEFAULT '',
    scenario_template TEXT NOT NULL DEFAULT '', output_language TEXT NOT NULL DEFAULT 'zh-CN',
    short_summary_first INTEGER NOT NULL DEFAULT 1
);
INSERT INTO prompt_settings(id) VALUES(1);
"""


_MIGRATE_V4 = """
BEGIN IMMEDIATE;
CREATE TABLE session_grants(
    session_id TEXT NOT NULL REFERENCES sessions,
    capability TEXT NOT NULL CHECK(capability IN ('vision_cloud','semantic_judge_cloud')),
    grant_version INTEGER NOT NULL, service_epoch TEXT NOT NULL,
    granted_at TEXT NOT NULL, revoked_at TEXT,
    PRIMARY KEY(session_id, capability, grant_version)
);
ALTER TABLE answer_tasks ADD COLUMN outbound_stage TEXT NOT NULL DEFAULT 'none'
    CHECK(outbound_stage IN ('none','queued','sending','streaming','done'));
UPDATE answer_tasks SET outbound_stage='done' WHERE status!='running';
UPDATE command_receipts SET receipt=json_set(receipt,'$.result.grants',json('[]'))
    WHERE json_type(receipt,'$.result.questions')='array';
INSERT INTO schema_migrations(version) VALUES (4);
COMMIT;
"""


_MIGRATE_V5 = """
BEGIN IMMEDIATE;
ALTER TABLE questions ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'text'
    CHECK(source_kind IN ('text','visual'));
ALTER TABLE question_versions ADD COLUMN extracted_stem TEXT NOT NULL DEFAULT '';
ALTER TABLE answer_versions ADD COLUMN code_language TEXT NOT NULL DEFAULT '';
ALTER TABLE answer_versions ADD COLUMN language_source TEXT NOT NULL DEFAULT '';
CREATE TABLE capture_submissions(
    session_id TEXT NOT NULL REFERENCES sessions, batch_id TEXT NOT NULL,
    command_id TEXT NOT NULL UNIQUE, question_id TEXT NOT NULL REFERENCES questions,
    task_id TEXT NOT NULL REFERENCES answer_tasks, grant_version INTEGER NOT NULL,
    image_count INTEGER NOT NULL CHECK(image_count BETWEEN 1 AND 4),
    total_bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(session_id, batch_id)
);
DROP VIEW task_details;
CREATE VIEW task_details AS
    SELECT q.session_id, q.rowid AS ordinal, q.question_id, q.parent_question_id,
           q.kind, q.trigger_source, q.source_kind, v.question_version_id,
           v.question_revision, v.text, v.extracted_stem, a.answer_version_id,
           a.attempt, a.content_format, a.source_text, a.code_language, a.language_source,
           a.error_message, a.prompt_snapshot, a.delta_seq, t.task_id, t.status
    FROM questions q JOIN question_versions v USING(question_id)
    JOIN answer_versions a USING(question_version_id)
    JOIN answer_tasks t USING(answer_version_id);
INSERT INTO schema_migrations(version) VALUES (5);
COMMIT;
"""


_MIGRATE_V6 = """
BEGIN IMMEDIATE;
-- 原件和面试包绑定不随整理改变。结构修订与历史证据快照分别保存。
CREATE TABLE document_structures(
    version_id TEXT PRIMARY KEY REFERENCES document_versions ON DELETE CASCADE,
    revision INTEGER NOT NULL, source TEXT NOT NULL, digest TEXT NOT NULL,
    nodes TEXT NOT NULL, mode TEXT NOT NULL
);
CREATE TABLE chunk_context(
    chunk_id TEXT PRIMARY KEY REFERENCES chunks ON DELETE CASCADE,
    point_id TEXT NOT NULL, question TEXT NOT NULL, embedding_text TEXT NOT NULL
);
CREATE INDEX point_members ON chunk_context(point_id);
CREATE VIRTUAL TABLE outline_fts USING fts5(chunk_id UNINDEXED, search_tokens);
CREATE TABLE question_vectors(
    generation_id TEXT NOT NULL, chunk_id TEXT NOT NULL, vector_blob BLOB NOT NULL,
    PRIMARY KEY(generation_id,chunk_id),
    FOREIGN KEY(generation_id,chunk_id) REFERENCES index_members ON DELETE CASCADE
);
INSERT INTO schema_migrations(version) VALUES(6);
COMMIT;
"""


def now() -> str:
    """事件和会话统一使用带时区的 UTC 时间。"""
    return datetime.now(UTC).isoformat()


def task_info(row: sqlite3.Row) -> m.TaskInfo:
    """只选择流坐标，禁止将问题或完整原文重复写入事件。"""
    # 流帧只投影版本坐标，不能反复广播正文、提示词或证据。
    return m.TaskInfo(
        **{
            key: row[key]
            for key, field in m.TaskInfo.model_fields.items()
            if field.is_required()
        }
    )


def segment_info(row: sqlite3.Row) -> m.TranscriptSegment:
    """公开当前文本，原始识别仅供修订历史使用。"""
    return m.TranscriptSegment(
        segment_id=row["segment_id"],
        session_id=row["session_id"],
        source=row["source"],
        track_epoch=row["track_epoch"],
        item_id=row["item_id"],
        start_ms=row["start_ms"],
        end_ms=row["end_ms"],
        text=row["current_text"],
        revision=row["revision"],
        is_final=bool(row["is_final"]),
        occurred_at=row["created_at"],
    )


def append_event(
    db: sqlite3.Connection,
    epoch: str,
    session_id: str,
    kind: str,
    payload: dict,
) -> None:
    """与业务变更同事务推进游标，失败时不留下空号。"""
    seq = db.execute(
        "UPDATE sessions SET committed_seq=committed_seq+1 "
        "WHERE session_id=? RETURNING committed_seq",
        (session_id,),
    ).fetchone()[0]
    db.execute(
        "INSERT INTO session_events VALUES (?, ?, ?, ?, ?, ?, ?)",
        (session_id, seq, epoch, uuid4().hex, now(), kind, json.dumps(payload)),
    )


def session_scope(db: sqlite3.Connection, session_id: str) -> list[str]:
    """读者与调度器共用同一范围。包存在时永远优先按冻结版本与当前授权交集。"""
    row = db.execute(
        "SELECT package_version_id,use_all_documents FROM sessions WHERE session_id=?",
        (session_id,),
    ).fetchone()
    if not row:
        return []
    if row[0] is not None:
        return _bindings(db, row[0])
    if not row[1]:
        return []
    return [
        r[0] for r in db.execute(
            "SELECT version_id FROM document_versions JOIN documents USING(document_id) "
            "WHERE parse_status!='revoked' AND deleted=0"
        )
    ]


def _bindings(db: sqlite3.Connection, version: str | None) -> list[str]:
    """只读取仍在有效视图中的文档版本。"""
    return [
        r[0] for r in db.execute(
            "SELECT document_version_id FROM effective_bindings WHERE package_version_id=?",
            (version,),
        )
    ]


class SQLiteWriter:
    """只在所属事件循环上使用；不跨线程共享连接或在事务内让出执行权。"""

    def __init__(self, data_dir: Path, epoch: str) -> None:
        data_dir.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(
            data_dir / "shida.sqlite", isolation_level=None
        )
        self.db.row_factory = sqlite3.Row
        try:
            # 独占本地库，避免第二个实例把仍在运行的会话误判为异常退出。
            self.db.execute("PRAGMA locking_mode=EXCLUSIVE")
            self.db.execute("PRAGMA journal_mode=WAL")
            self.db.execute("PRAGMA foreign_keys=ON")
            self._migrate()
            with self.transaction():
                # 兼容已迁移至 v6 的数据库，个人稿与默认规则独立于会话和面试包版本。
                self.db.execute(
                    "CREATE TABLE IF NOT EXISTS user_profile("
                    "id INTEGER PRIMARY KEY CHECK(id=1), self_intro TEXT NOT NULL DEFAULT '', "
                    "answer_rules TEXT)"
                )
                profile_columns = {
                    row["name"] for row in self.db.execute("PRAGMA table_info(user_profile)")
                }
                if "answer_rules" not in profile_columns:
                    self.db.execute("ALTER TABLE user_profile ADD COLUMN answer_rules TEXT")
                self._recover(epoch)
        except BaseException:
            self.db.close()
            raise

    def self_intro(self) -> str:
        """未设置时返回空稿，读取不触发写入。"""
        row = self.db.execute("SELECT self_intro FROM user_profile WHERE id=1").fetchone()
        return row["self_intro"] if row else ""

    def set_self_intro(self, text: str) -> None:
        """以单条原子语句保存原文，保留 Markdown 缩进和换行。"""
        self.db.execute(
            "INSERT INTO user_profile(id, self_intro) VALUES(1, ?) "
            "ON CONFLICT(id) DO UPDATE SET self_intro=excluded.self_intro",
            (text,),
        )

    def answer_rules(self) -> str | None:
        """返回用户自定义默认规则；未自定义或已恢复默认时返回 None。"""
        row = self.db.execute("SELECT answer_rules FROM user_profile WHERE id=1").fetchone()
        return row["answer_rules"] if row and row["answer_rules"] is not None else None

    def set_answer_rules(self, rules: str | None) -> None:
        """保存自定义默认规则，传 None 表示恢复系统默认。"""
        self.db.execute(
            "INSERT INTO user_profile(id, answer_rules) VALUES(1, ?) "
            "ON CONFLICT(id) DO UPDATE SET answer_rules=excluded.answer_rules",
            (rules,),
        )

    def _migrate(self) -> None:
        """先检查版本，再执行静态迁移脚本，禁止旧程序写入新版库。"""
        exists = self.db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
        ).fetchone()
        if not exists:
            self.db.executescript(_SCHEMA_V1)
        version = self.db.execute(
            "SELECT max(version) FROM schema_migrations"
        ).fetchone()[0]
        if version == 1:
            self.db.executescript(_MIGRATE_V2)
            version = 2
        if version == 2:
            with self.db:
                self.db.executescript(_MIGRATE_V3)
                # 只能补默认字段，不能拿今天的快照代替启动时的游标、问题或任务状态。
                # 联合模型也会递归补齐旧快照内每个 Answer 的 citations。
                rows = self.db.execute(
                    "SELECT command_id, receipt FROM command_receipts WHERE "
                    "json_type(receipt,'$.result.questionCount') IS NOT NULL OR "
                    "json_type(receipt,'$.result.taskId') IS NOT NULL"
                )
                for row in rows:
                    receipt = m.CommandReceipt.model_validate_json(
                        row["receipt"], strict=True
                    )
                    self.db.execute(
                        "UPDATE command_receipts SET receipt=? WHERE command_id=?",
                        (
                            receipt.model_dump_json(by_alias=True),
                            row["command_id"],
                        ),
                    )
                self.db.execute(
                    "INSERT INTO schema_migrations(version) VALUES (3)"
                )
            version = 3
        if 3 <= version <= m.SCHEMA_VERSION:
            # M3.1 保持 v3 版本号。旧 v3 不会走 v2 脚本，因此按实际列补丁升级。
            # DDL、视图和旧回执同事务提交，不能改变摘要，也不能以当前快照替换旧回执。
            columns = {r["name"] for r in self.db.execute("PRAGMA table_info(sessions)")}
            view = {r["name"] for r in self.db.execute("PRAGMA table_info(session_details)")}
            with self.db:
                if "use_all_documents" not in columns:
                    self.db.executescript(
                        "BEGIN IMMEDIATE; ALTER TABLE sessions ADD COLUMN "
                        "use_all_documents INTEGER NOT NULL DEFAULT 0;" + _SESSION_VIEW
                    )
                elif "use_all_documents" not in view:
                    self.db.executescript("BEGIN IMMEDIATE;" + _SESSION_VIEW)
                self.db.execute(
                    "UPDATE command_receipts SET receipt=json_set(receipt,"
                    "'$.result.useAllDocuments',json('false')) "
                    "WHERE json_type(receipt,'$.result.questionCount') IS NOT NULL "
                    "AND json_type(receipt,'$.result.useAllDocuments') IS NULL"
                )

            if version == 3:
                self.db.executescript(_MIGRATE_V4)
            if version < 5:
                self.db.executescript(_MIGRATE_V5)
            if version < 6:
                self.db.executescript(_MIGRATE_V6)
        elif version != m.SCHEMA_VERSION:
            raise RuntimeError("不支持的数据库版本")

    def set_grant(self, sid: str, payload: m.GrantPayload, epoch: str) -> m.GrantResult:
        """撤销保留最后版本，重新授权递增，旧的在途复核不能误用新授权。"""
        cap = payload.capability
        version = self.db.execute(
            "SELECT coalesce(max(grant_version),0) FROM session_grants "
            "WHERE session_id=? AND capability=?", (sid, cap)
        ).fetchone()[0]
        stamp = now()
        self.db.execute(
            "UPDATE session_grants SET revoked_at=? WHERE session_id=? "
            "AND capability=? AND revoked_at IS NULL", (stamp, sid, cap)
        )
        if payload.enabled:
            version += 1
            self.db.execute(
                "INSERT INTO session_grants VALUES(?,?,?,?,?,NULL)",
                (sid, cap, version, epoch, stamp),
            )
        elif cap == "vision_cloud" and version == 0:
            # 首次操作就是撤销时也要留下记录，否则会被误判为从未设置的默认许可。
            self.db.execute(
                "INSERT OR IGNORE INTO session_grants VALUES(?,?,?,?,?,?)",
                (sid, cap, 0, epoch, stamp, stamp),
            )
        return m.GrantResult(capability=cap, grant_version=version, active=payload.enabled)

    def vision_allowed(self, sid: str, epoch: str, version: int = 0) -> bool:
        """活动场次默认允许。显式撤销优先，旧客户端指定正版本时仍校验版本。"""
        row = self.db.execute(
            "SELECT g.grant_version, g.revoked_at FROM sessions s "
            "LEFT JOIN session_grants g ON s.session_id=g.session_id "
            "AND g.capability='vision_cloud' AND g.service_epoch=? "
            "WHERE s.session_id=? AND s.status='active' ORDER BY g.grant_version DESC LIMIT 1",
            (epoch, sid),
        ).fetchone()
        return bool(row and row["revoked_at"] is None and (
            row["grant_version"] is None or version == 0 or version == row["grant_version"]
        ))

    def grant_active(
        self, sid: str, capability: m.GrantCapability, epoch: str
    ) -> int | None:
        """仅活动场次的本代次未撤销授权可通过外发复核。"""
        return self.db.execute(
            "SELECT max(grant_version) FROM session_grants JOIN sessions USING(session_id) "
            "WHERE session_id=? AND capability=? AND service_epoch=? "
            "AND revoked_at IS NULL AND status='active'",
            (sid, capability, epoch),
        ).fetchone()[0]

    @contextmanager
    def transaction(
        self, *, write: bool = True
    ) -> Iterator[sqlite3.Connection]:
        """显式开启读事务，确保即使多次查询也只看到一个提交点。"""
        with self.db:
            self.db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield self.db

    def _recover(self, epoch: str) -> None:
        """仅封存遗留状态，不向调度器提交任务；重复启动不重复封存。"""
        # 构建中的成员从未对读者可见；只封存该代，上一代 ready 可继续服务。
        self.db.execute(
            "UPDATE index_generations SET status='interrupted' WHERE status='building'"
        )
        # 崩溃时无法推测实际录音结束点，以下界封存，绝不把离线时间算作录音。
        self.db.execute(
            "UPDATE track_intervals SET status='interrupted', "
            "ended_at_ms=MAX(started_at_ms, COALESCE((SELECT MAX(end_ms) "
            "FROM segments s WHERE s.session_id=track_intervals.session_id "
            "AND s.source=track_intervals.source), 0)), gap_reason='服务中断' "
            "WHERE ended_at_ms IS NULL"
        )
        affected = self.db.execute(
            "SELECT session_id FROM sessions WHERE status='active' UNION "
            "SELECT session_id FROM task_details WHERE status='running'"
        ).fetchall()
        self.db.execute(
            "UPDATE sessions SET status='interrupted', ended_at=? WHERE status='active'",
            (now(),),
        )
        # 必须在封存阶段前读取外发意图，不能把不确定的消费说成未发出。
        self.db.execute(
            "UPDATE answer_versions SET status='interrupted', error_message=CASE "
            "WHEN answer_version_id IN (SELECT answer_version_id FROM answer_tasks "
            "WHERE outbound_stage IN ('sending','streaming')) THEN ? ELSE ? END "
            "WHERE status='running'",
            ("外发结果未知，可能已产生费用", "服务重启，请求未发出"),
        )
        self.db.execute(
            "UPDATE answer_tasks SET status='interrupted', outbound_stage="
            "CASE WHEN outbound_stage='none' THEN 'none' ELSE 'done' END "
            "WHERE status='running'"
        )
        for row in affected:
            append_event(self.db, epoch, row[0], "Session.Interrupted", {})

    def sessions(self) -> list[m.SessionInfo]:
        """按开始时间倒序列出本地历史。"""
        return [
            m.SessionInfo(**dict(row))
            for row in self.db.execute(
                "SELECT * FROM session_details ORDER BY started_at DESC"
            )
        ]

    def info(self, session_id: str) -> m.SessionInfo:
        """读取单场摘要和当前提交游标。"""
        row = self.db.execute(
            "SELECT * FROM session_details WHERE session_id=?", (session_id,)
        ).fetchone()
        if not row:
            raise m.CommandError(m.ErrorCode.NOT_FOUND, "会话不存在", 404)
        return m.SessionInfo(**dict(row))

    def translation(self, sid: str) -> m.TranslationState:
        """翻译开关与语言保存在本场，重启不据此恢复任务。"""
        row = self.db.execute(
            "SELECT translation_enabled, translation_lang FROM sessions WHERE session_id=?",
            (sid,),
        ).fetchone()
        return m.TranslationState(enabled=bool(row[0]), target_language=row[1])

    def scope(self, package_version_id: str | None) -> list[str]:
        """无包即无绑定，不把空集合解释成所有资料。"""
        return _bindings(self.db, package_version_id)

    def session_scope(self, session_id: str) -> list[str]:
        """自由练习需显式授权，撤销或删除后下一次读取立即失效。"""
        return session_scope(self.db, session_id)

    def record_evidence(
        self, answer_version_id: str, citations: list[m.Citation]
    ) -> None:
        """在调用方事务中校验最终入模集合，冻结四层来源与当时的冲突提示。"""
        row = self.db.execute(
            "SELECT s.session_id FROM task_details t JOIN sessions s USING(session_id) "
            "WHERE t.answer_version_id=? AND t.status='running' AND s.status='active'",
            (answer_version_id,),
        ).fetchone()
        if not row:
            raise m.CommandError(m.ErrorCode.CONFLICT, "回答任务已失效")
        allowed = set(self.session_scope(row[0]))
        for item in citations:
            if item.version_id not in allowed:
                raise m.CommandError(m.ErrorCode.CONFLICT, "资料已撤销或不属于本场")
            # 异步检索与组装之间可能撤销；不能仅信任传入的文档 ID 或片段正文。
            inserted = self.db.execute(
                "INSERT INTO evidence_uses SELECT ?,?,c.chunk_id,d.document_id,v.version_id,"
                "d.title,d.doc_kind,c.title_path,c.page_number,c.text,?,?,? FROM chunks c "
                "JOIN document_versions v USING(version_id) JOIN documents d USING(document_id) "
                "WHERE c.chunk_id=? AND v.version_id=? "
                "AND d.document_id=? AND c.text=?",
                (
                    answer_version_id,
                    item.citation_index,
                    item.channel,
                    item.score,
                    item.conflict_note,
                    item.chunk_id,
                    item.version_id,
                    item.document_id,
                    item.snippet,
                ),
            )
            if not inserted.rowcount:
                raise m.CommandError(
                    m.ErrorCode.CONFLICT, "资料已撤销或不属于本场"
                )

    def candidate(
        self, row: sqlite3.Row, *, allowed: set[str] | None = None
    ) -> m.QuestionCandidate:
        """预览和历史事件都要重新校验权限，不能复用撤销前的片段。"""
        data = dict(row)
        data["segment_ids"] = json.loads(data["segment_ids"])
        if allowed is None:
            allowed = set(self.session_scope(data["session_id"]))
        data["evidence_preview"] = [
            item
            for item in json.loads(data["evidence_preview"])
            if item["versionId"] in allowed
        ]
        return m.QuestionCandidate(**data)

    def snapshot(self, session_id: str, epoch: str) -> m.Snapshot:
        """在调用方读写事务中按题、修订、尝试顺序构造完整问题树。"""
        info = self.info(session_id)
        allowed = set(self.session_scope(session_id))
        evidence: dict[str, list[m.Citation]] = {}
        for record in self.db.execute(
            "SELECT e.* FROM evidence_uses e JOIN task_details t USING(answer_version_id) "
            "WHERE t.session_id=? ORDER BY e.citation_index",
            (session_id,),
        ):
            item = dict(record)
            aid = item.pop("answer_version_id")
            evidence.setdefault(aid, []).append(
                m.Citation(**item, revoked=item["version_id"] not in allowed)
            )
        questions: list[m.Question] = []
        rows = self.db.execute(
            "SELECT * FROM task_details WHERE session_id=? "
            "ORDER BY ordinal, question_revision, attempt",
            (session_id,),
        )
        for row in rows:
            if not questions or questions[-1].question_id != row["question_id"]:
                questions.append(
                    m.Question(
                        question_id=row["question_id"],
                        versions=[],
                        parent_question_id=row["parent_question_id"],
                        kind=row["kind"],
                        source_kind=row["source_kind"],
                        trigger_source=row["trigger_source"],
                    )
                )
            versions = questions[-1].versions
            if (
                not versions
                or versions[-1].question_revision != row["question_revision"]
            ):
                versions.append(
                    m.QuestionVersion(
                        question_version_id=row["question_version_id"],
                        question_revision=row["question_revision"],
                        text=row["text"],
                        extracted_stem=row["extracted_stem"],
                        answers=[],
                    )
                )
            versions[-1].answers.append(
                m.Answer(
                    **task_info(row).model_dump(exclude_unset=True),
                    citations=evidence.get(row["answer_version_id"], []),
                    error_message=row["error_message"],
                    prompt_snapshot=json.loads(row["prompt_snapshot"]),
                    code_language=row["code_language"],
                    language_source=row["language_source"],
                    source_text=row["source_text"],
                )
            )
        segments = self.db.execute(
            "SELECT * FROM segments WHERE session_id=? AND is_final=1 "
            "ORDER BY start_ms, rowid",
            (session_id,),
        )
        return m.Snapshot(
            **info.model_dump(),
            service_epoch=epoch,
            questions=questions,
            grants=[
                m.GrantResult(capability=cap, grant_version=version, active=True)
                for cap in ("vision_cloud", "semantic_judge_cloud")
                if (version := self.grant_active(session_id, cap, epoch)) is not None
            ],
            tracks=[self.track(session_id, src) for src in ("system", "mic")],
            segments=[segment_info(row) for row in segments],
            translation=self.translation(session_id),
            translations=dict(
                self.db.execute(
                    "SELECT st.segment_id, st.translated_text FROM segment_translations st "
                    "JOIN sessions s USING(session_id) WHERE st.session_id=? "
                    "AND st.target_language=s.translation_lang",
                    (session_id,),
                )
            ),
            candidates=[
                self.candidate(r, allowed=allowed)
                for r in self.db.execute(
                    "SELECT * FROM question_candidates WHERE session_id=? ORDER BY rowid",
                    (session_id,),
                )
            ],
        )

    def track(self, sid: str, source: m.TrackSource) -> m.TrackState:
        """从最新区间恢复状态；离线快照不沿用瞬态电平。"""
        row = self.db.execute(
            "SELECT * FROM track_intervals WHERE session_id=? AND source=? "
            "AND status!='gap' ORDER BY rowid DESC LIMIT 1",
            (sid, source),
        ).fetchone()
        if not row:
            return m.TrackState(
                source=source, track_epoch=0, status="idle", level=0
            )
        return m.TrackState(
            source=source,
            track_epoch=row["track_epoch"],
            level=0,
            status="stopped"
            if row["status"] == "interrupted"
            else row["status"],
            device_id=row["device_id"],
            device_name=row["device_name"],
            gap_reason=row["gap_reason"],
            error_message=row["error_message"],
        )

    def change_track(
        self, epoch: str, sid: str, state: m.TrackState, at_ms: int
    ) -> None:
        """在同一事务内闭合上一区间并广播新状态，重连等待本身就是缺口区间。"""
        self.db.execute(
            "UPDATE track_intervals SET ended_at_ms=? WHERE session_id=? "
            "AND source=? AND ended_at_ms IS NULL",
            (at_ms, sid, state.source),
        )
        end = at_ms if state.status in ("stopped", "error") else None
        self.db.execute(
            "INSERT INTO track_intervals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                uuid4().hex,
                sid,
                state.source,
                state.track_epoch,
                state.device_id,
                state.device_name,
                state.status,
                at_ms,
                end,
                state.gap_reason,
                state.error_message,
            ),
        )
        append_event(self.db, epoch, sid, "Track.StateChanged", state.wire())

    def finalize(
        self,
        epoch: str,
        segment: m.TranscriptSegment,
        raw_text: str | None = None,
    ) -> bool:
        """唯一键只拦截同路同代次的重复定稿，不覆盖后续人工修订。"""
        inserted = self.db.execute(
            "INSERT INTO segments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?) "
            "ON CONFLICT(session_id, source, track_epoch, item_id) DO NOTHING",
            (
                segment.segment_id,
                segment.session_id,
                segment.source,
                segment.track_epoch,
                segment.item_id,
                segment.start_ms,
                segment.end_ms,
                segment.text if raw_text is None else raw_text,
                segment.text,
                segment.occurred_at,
            ),
        )
        if not inserted.rowcount:
            return False
        # 保留识别原文，修订 1 即首次对外展示的纠错结果，人工修改从 2 递增。
        self._revision(
            segment,
            "hotword"
            if raw_text is not None and raw_text != segment.text
            else "asr",
        )
        append_event(
            self.db,
            epoch,
            segment.session_id,
            "Transcript.Finalized",
            segment.wire(),
        )
        return True

    def _revision(self, segment: m.TranscriptSegment, editor: str) -> None:
        """保留原始识别和每次人工编辑的独立版本。"""
        self.db.execute(
            "INSERT INTO segment_revisions VALUES (?, ?, ?, ?, ?, ?)",
            (
                uuid4().hex,
                segment.segment_id,
                segment.revision,
                segment.text,
                editor,
                now(),
            ),
        )

    def correct(self, epoch: str, cmd: m.CorrectCommand) -> m.TranscriptSegment:
        """用场次和修订号共同约束写入，避免跨场编辑或丢失更新。"""
        payload = cmd.payload
        row = self.db.execute(
            "SELECT * FROM segments WHERE session_id=? AND segment_id=? AND is_final=1",
            (cmd.session_id, payload.segment_id),
        ).fetchone()
        if not row:
            raise m.CommandError(m.ErrorCode.NOT_FOUND, "定稿不存在", 404)
        if row["revision"] != payload.expected_revision:
            raise m.CommandError(m.ErrorCode.CONFLICT, "字幕已修订，请刷新快照")
        updated = self.db.execute(
            "UPDATE segments SET current_text=?, revision=revision+1 "
            "WHERE session_id=? AND segment_id=? RETURNING *",
            (payload.text, cmd.session_id, payload.segment_id),
        ).fetchone()
        segment = segment_info(updated)
        # 旧译文属于修订前的原句，修订不能沿用旧结果，也不得自动触发付费重译。
        self.db.execute(
            "DELETE FROM segment_translations WHERE session_id=? AND segment_id=?",
            (cmd.session_id, payload.segment_id),
        )
        self._revision(segment, "user")
        append_event(
            self.db,
            epoch,
            cmd.session_id,
            "Transcript.Corrected",
            segment.wire(),
        )
        return segment

    def replay(
        self, session_id: str, cursor: int, epoch: str
    ) -> list[m.EventEnvelope] | None:
        """分批读取连续事件，游标超前、代次变化或任何缺号均要求快照。"""
        head = self.info(session_id).committed_seq
        if cursor < 0 or cursor > head:
            return None
        rows = self.db.execute(
            "SELECT * FROM session_events WHERE session_id=? AND committed_seq>? "
            "ORDER BY committed_seq LIMIT 128",
            (session_id, cursor),
        )
        batch = []
        allowed = None
        for row in rows:
            cursor += 1
            if row["committed_seq"] != cursor or row["service_epoch"] != epoch:
                return None
            data = dict(row)
            data["payload"] = json.loads(data["payload"])
            if data["type"] == "Answer.Finished" and data["payload"].get(
                "citations"
            ):
                if allowed is None:
                    allowed = set(self.session_scope(session_id))
                for citation in data["payload"]["citations"]:
                    citation["revoked"] = citation["versionId"] not in allowed
            if data["type"] == "Candidate.Updated":
                if allowed is None:
                    allowed = set(self.session_scope(session_id))
                data["payload"]["evidencePreview"] = [
                    item
                    for item in data["payload"]["evidencePreview"]
                    if item["versionId"] in allowed
                ]
            if data["type"] == "Answer.Delta":
                # 仅回放允许持久增量；保留历史游标，避免后续事件被误判为断号。
                data["payload"].setdefault("fromSeq", data["payload"]["deltaSeq"])
                batch.append(m.EventEnvelope(m.LegacyDeltaEvent.model_validate(data)))
            else:
                batch.append(m.EventEnvelope.model_validate(data))
        if len(batch) < 128 and cursor != head:
            return None
        return batch
