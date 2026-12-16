"""以真实旧表和旧算法生成回执，验证升级、幂等、恢复及四类新增命令。"""

import asyncio
import hashlib
import json
import sqlite3
from pathlib import Path

import pytest
from conftest import send, snapshot
from fastapi.testclient import TestClient

from shida_core import models as m
from shida_core.sessions.coordinator import SessionCoordinator
from shida_core.storage.db import (
    _MIGRATE_V2,
    _SCHEMA_V1,
    SQLiteWriter,
    append_event,
)


@pytest.mark.parametrize("version", [1, 2])
def test_legacy_receipts(tmp_path: Path, version: int) -> None:
    """回放必须命中旧摘要，不能因新增默认字段重新启动已结束的会话。"""
    db = sqlite3.connect(tmp_path / "shida.sqlite")
    db.executescript(_SCHEMA_V1)
    if version == 2:
        db.executescript(_MIGRATE_V2)
    head = {
        "sessionId": "s",
        "scenario": "general",
        "startedAt": "old",
        "status": "ended",
        "questionCount": 1,
        "committedSeq": 3,
    }
    start = dict(
        head,
        status="active",
        serviceEpoch="original",
        questions=[],
        questionCount=0,
        committedSeq=1,
    )
    if version == 2:
        start.update(tracks=[], segments=[])
    task = {
        "questionId": "q",
        "questionVersionId": "v",
        "questionRevision": 1,
        "answerVersionId": "a",
        "taskId": "t",
        "attempt": 1,
        "deltaSeq": 0,
        "contentFormat": "auto",
        "status": "running",
    }
    cases = [
        ("Session.Start", {"scenario": "general"}, start),
        (
            "Question.Ask",
            {"text": "原题", "content_format": "auto", "mock": None},
            task,
        ),
        ("Session.End", {}, head),
    ]
    with db:
        db.execute(
            "INSERT INTO sessions VALUES('s','general','ended','old','end',3)"
        )
        for seq, (kind, payload, result) in enumerate(cases, 1):
            data = {"type": kind, "payload": payload}
            if seq != 1:
                data.update(session_id="s", expected_version=None)
            canonical = json.dumps(data, sort_keys=True, separators=(",", ":"))
            receipt = {
                "commandId": kind,
                "result": result,
                "code": "OK",
                "sessionId": "s",
                "committedSeq": seq,
            }
            db.execute(
                "INSERT INTO command_receipts VALUES(?,?,?)",
                (
                    kind,
                    hashlib.sha256(canonical.encode()).hexdigest(),
                    json.dumps(receipt),
                ),
            )
    db.close()
    core = SessionCoordinator(tmp_path)
    try:
        for kind, payload, result in cases:
            data = {"command_id": kind, "type": kind, "payload": payload}
            if kind != "Session.Start":
                data["session_id"] = "s"
            receipt = core.execute(m.CommandEnvelope.model_validate(data).root)
            saved = core.store.db.execute(
                "SELECT receipt FROM command_receipts WHERE command_id=?",
                (kind,),
            ).fetchone()[0]
            assert (
                m.CommandReceipt.model_validate_json(saved, strict=True)
                == receipt
            )
            upgraded = json.loads(saved)["result"]
            if kind == "Question.Ask":
                assert (
                    upgraded["citations"] == []
                    and upgraded["status"] == "running"
                )
            else:
                assert upgraded["triggerMode"] == "auto"
            if kind == "Session.Start":
                assert (
                    upgraded["translations"] == {}
                    and upgraded["candidates"] == []
                )
                assert (
                    not upgraded["translation"]["enabled"]
                    and upgraded["serviceEpoch"] == "original"
                )
        with pytest.raises(m.CommandError, match="其他参数"):
            core.execute(
                m.SetupCommand(
                    type="Session.Start",
                    command_id="Session.Start",
                    payload=m.SessionConfig(trigger_mode="semi"),
                )
            )
        assert core.store.info("s").status == "ended"
        assert not core.store.db.execute("PRAGMA foreign_key_check").fetchall()
    finally:
        asyncio.run(core.close())


def test_recover_generation(tmp_path: Path) -> None:
    """REC-01：两次重启只封存未完成的一代，不联络服务端。"""
    store = SQLiteWriter(tmp_path, "a")
    for status in ("ready", "building"):
        store.db.execute(
            "INSERT INTO index_generations VALUES(?,'cloud','endpoint','model',2,1,'',?,'t')",
            (status, status),
        )
    store.db.close()
    for epoch in ("b", "c"):
        store = SQLiteWriter(tmp_path, epoch)
        assert dict(
            store.db.execute(
                "SELECT generation_id,status FROM index_generations"
            )
        ) == {
            "ready": "ready",
            "building": "interrupted",
        }
        assert {
            r[0] for r in store.db.execute("SELECT name FROM sqlite_master")
        } >= {
            "documents",
            "document_versions",
            "chunks",
            "chunks_fts",
            "index_generations",
            "index_members",
            "packages",
            "package_versions",
            "source_bindings",
            "evidence_uses",
            "question_candidates",
            "segment_translations",
            "prompt_settings",
            "question_segments",
        }
        store.db.close()


def test_mode_translation_candidates(client: TestClient, sid: str) -> None:
    """四类命令经过真正的单写者，事件能顺序重放，候选不可重复转移。"""
    assert snapshot(client, sid)["triggerMode"] == "auto"
    mode = send(
        client,
        "Session.SetMode",
        sid,
        {"triggerMode": "semi"},
        commandId="mode",
    )
    assert (
        send(
            client,
            "Session.SetMode",
            sid,
            {"triggerMode": "semi"},
            commandId="mode",
        )
        == mode
    )
    send(
        client,
        "Session.SetMode",
        sid,
        {"triggerMode": "manual"},
        409,
        commandId="mode",
    )
    send(
        client,
        "Translation.SetEnabled",
        sid,
        {"enabled": True, "targetLanguage": "en-US"},
    )
    core = client.app.state.core

    def seed() -> None:
        """此处只模拟后续判题与翻译工作器的写入。"""
        with core.store.transaction() as db:
            segment = m.TranscriptSegment(
                segment_id="seg",
                session_id=sid,
                source="system",
                track_epoch=1,
                item_id="i",
                revision=1,
                start_ms=0,
                end_ms=10,
                text="原句",
                is_final=True,
                occurred_at="t",
            )
            core.store.finalize(core.epoch, segment)
            translation = m.SegmentTranslation(
                segment_id="seg",
                session_id=sid,
                target_language="en-US",
                translated_text="text",
            )
            db.execute(
                "INSERT INTO segment_translations VALUES(?,?,?,?)",
                ("seg", sid, "en-US", "text"),
            )
            append_event(
                db, core.epoch, sid, "Transcript.Translated", translation.wire()
            )
            for name in ("yes", "no"):
                db.execute(
                    "INSERT INTO question_candidates(candidate_id,session_id,text,kind,segment_ids) "
                    "VALUES(?,?,?,'project',?)",
                    (name, sid, "原题", json.dumps(["seg"])),
                )

    client.portal.call(seed)
    send(client, "Question.Dismiss", sid, {"candidateId": "no"})
    send(client, "Question.Confirm", sid, {"candidateId": "no"}, 409)
    payload = {
        "candidateId": "yes",
        "editedText": "改题",
        "oneShotInstruction": "精简",
    }
    receipt = send(client, "Question.Confirm", sid, payload, commandId="yes")
    assert (
        send(client, "Question.Confirm", sid, payload, commandId="yes")
        == receipt
    )
    state = snapshot(client, sid)
    assert state["triggerMode"] == "semi" and state["translations"] == {
        "seg": "text"
    }
    assert [c["status"] for c in state["candidates"]] == [
        "confirmed",
        "dismissed",
    ]
    (question,) = state["questions"]
    assert (
        question["triggerSource"] == "candidate"
        and question["kind"] == "project"
    )
    (version,) = question["versions"]
    assert version["text"] == "改题"
    prompt = version["answers"][0]["promptSnapshot"]
    assert prompt["oneShotInstruction"] == prompt["oneshot"] == "精简"
    assert "精简" in prompt["effective"]
    assert {"global", "scenario", "package"} <= prompt.keys()
    events = client.portal.call(core.store.replay, sid, 1, core.epoch)
    assert [e.root.type for e in events[:7]] == [
        "Session.ModeChanged",
        "Translation.StateChanged",
        "Transcript.Finalized",
        "Transcript.Translated",
        "Candidate.Updated",
        "Candidate.Updated",
        "Question.Asked",
    ]
    assert [e.root.committed_seq for e in events] == list(
        range(2, len(events) + 2)
    )
    assert (
        client.portal.call(
            lambda: core.store.db.execute(
                "SELECT segment_id FROM question_segments"
            ).fetchone()[0]
        )
        == "seg"
    )
    send(client, "Translation.SetEnabled", sid, {"enabled": False})
    assert not snapshot(client, sid)["translation"]["enabled"]
