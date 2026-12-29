"""会话历史按明示的标识集合删除，共享资料与岗位版本不属于会话。"""

import json

from shida_core import models as m
from shida_core.storage.db import SQLiteWriter

# 只拼接模块内固定 SQL 片段。标识列表始终作为单个 JSON 参数绑定，避免批量删除
# 触及 SQLite 参数数量限制，也不依赖临时表、外键级联或用户传入的表名。
_IDS = "SELECT value FROM json_each(?)"
_QUESTIONS = f"SELECT question_id FROM questions WHERE session_id IN ({_IDS})"
_VERSIONS = f"SELECT question_version_id FROM question_versions WHERE question_id IN ({_QUESTIONS})"
_ANSWERS = f"SELECT answer_version_id FROM answer_versions WHERE question_version_id IN ({_VERSIONS})"
_SEGMENTS = f"SELECT segment_id FROM segments WHERE session_id IN ({_IDS})"
_DELETE = (
    f"DELETE FROM capture_submissions WHERE session_id IN ({_IDS})",
    f"DELETE FROM question_candidates WHERE session_id IN ({_IDS})",
    f"DELETE FROM question_segments WHERE question_id IN ({_QUESTIONS})",
    f"DELETE FROM evidence_uses WHERE answer_version_id IN ({_ANSWERS})",
    f"DELETE FROM answer_tasks WHERE answer_version_id IN ({_ANSWERS})",
    f"DELETE FROM answer_versions WHERE question_version_id IN ({_VERSIONS})",
    f"DELETE FROM question_versions WHERE question_id IN ({_QUESTIONS})",
    f"DELETE FROM questions WHERE session_id IN ({_IDS})",
    f"DELETE FROM segment_revisions WHERE segment_id IN ({_SEGMENTS})",
    f"DELETE FROM segment_translations WHERE session_id IN ({_IDS})",
    f"DELETE FROM segments WHERE session_id IN ({_IDS})",
    f"DELETE FROM track_intervals WHERE session_id IN ({_IDS})",
    f"DELETE FROM session_grants WHERE session_id IN ({_IDS})",
    f"DELETE FROM session_events WHERE session_id IN ({_IDS})",
    f"DELETE FROM sessions WHERE session_id IN ({_IDS})",
)


def delete_sessions(store: SQLiteWriter, session_ids: list[str]) -> int:
    """整批校验后在同一事务删除，失效回执仅占住命令号，防止迟到重放重开会话。"""
    ids = list(dict.fromkeys(session_ids))
    if not ids:
        raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, "请选择面试记录", 400)
    params = (json.dumps(ids),)
    with store.transaction() as db:
        count = db.execute(
            "SELECT count(*) FROM sessions WHERE status IN ('ended','stopped','interrupted') "
            f"AND session_id IN ({_IDS})", params,
        ).fetchone()[0]
        if count != len(ids):
            raise m.CommandError(m.ErrorCode.CONFLICT, "记录已变化或包含进行中的会话")
        # 命令回执也可能含字幕、候选、引用和完整快照。清空摘要使旧命令必然冲突，
        # 留下合法的空 JSON 以兼容旧版启动时针对回执字段的迁移查询。
        db.execute(
            "UPDATE command_receipts SET digest='',receipt='{}' "
            f"WHERE json_extract(receipt,'$.sessionId') IN ({_IDS})", params,
        )
        for statement in _DELETE:
            db.execute(statement, params)
    return count
