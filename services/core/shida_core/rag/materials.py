"""将结构树投影成可重建的索引材料。索引文本与证据正文始终分开。"""

import json
import sqlite3
from dataclasses import dataclass
from uuid import uuid4

from shida_core import models as m
from shida_core.rag.chunker import Chunk, TokenCount, chunk_view
from shida_core.rag.fts import search_tokens
from shida_core.rag.structure import verify


@dataclass(frozen=True)
class Entry:
    """同一知识点只有首片携带问题向量，其余片段通过路径获得问题背景。"""

    key: str
    point: str
    chunk: Chunk
    question: str
    embedding: str
    terms: str
    outline: str


def prepare(view: m.ReadingView, count: TokenCount | None) -> list[Entry]:
    """在工作线程构造全文和向量输入，不占用单写事务。"""
    entries = []
    seen = set()
    group = uuid4().hex
    for chunk in chunk_view(view, count):
        path = chunk.title_path
        first = chunk.point not in seen
        seen.add(chunk.point)
        # 问题向量只编码原始问题。正文向量携带原始标题路径，供同名章节消歧。
        context = path + "\n" if path and not chunk.text.startswith(path) else ""
        entries.append(Entry(
            uuid4().hex, f"{group}-{chunk.point}", chunk, chunk.question if first else "",
            context + chunk.text, search_tokens(chunk.text), search_tokens(path),
        ))
    return entries


def discard(db: sqlite3.Connection, version: str) -> None:
    """FTS 虚表不支持外键级联，必须在删除普通行之前按同一集合清理。"""
    db.execute("DELETE FROM chunks_fts WHERE chunk_id IN "
               "(SELECT chunk_id FROM chunks WHERE version_id=?)", (version,))
    db.execute("DELETE FROM outline_fts WHERE chunk_id IN "
               "(SELECT chunk_id FROM chunks WHERE version_id=?)", (version,))


def publish(db: sqlite3.Connection, version: str, view: m.ReadingView, entries: list[Entry]) -> None:
    """事务内以同一版本替换结构与片段，历史引用保留独立快照。"""
    nodes = json.dumps([n.model_dump(exclude={"text"}) for n in view.nodes], separators=(",", ":"))
    db.execute("INSERT OR REPLACE INTO document_structures VALUES(?,?,?,?,?,?)",
               (version, view.revision, view.source, view.digest, nodes, view.mode))
    for ordinal, entry in enumerate(entries):
        c = entry.chunk
        db.execute("INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?)",
                   (entry.key, version, ordinal, c.title_path, c.page_number, c.text,
                    c.char_start, c.char_end, c.content_hash))
        db.execute("INSERT INTO chunk_context VALUES(?,?,?,?)",
                   (entry.key, entry.point, entry.question, entry.embedding))
        db.execute("INSERT INTO chunks_fts VALUES(?,?)", (entry.key, entry.terms))
        if entry.outline:
            db.execute("INSERT INTO outline_fts VALUES(?,?)", (entry.key, entry.outline))


def read(db: sqlite3.Connection, version: str) -> m.ReadingView | None:
    """原文仅存一份，读取时按位置重建节点投影。"""
    row = db.execute("SELECT * FROM document_structures WHERE version_id=?", (version,)).fetchone()
    if not row:
        return None
    source = row["source"]
    try:
        nodes = [
            m.ReadingNode(**item, text=source[item["start"]:item["end"]])
            for item in json.loads(row["nodes"])
        ]
        verify(source, nodes, row["digest"])
    except (KeyError, TypeError, ValueError):
        raise m.CommandError(m.ErrorCode.CONFLICT, "提取正文校验失败，请使用本地解析") from None
    return m.ReadingView(source=source, digest=row["digest"], nodes=nodes,
                         mode=row["mode"], revision=row["revision"])
