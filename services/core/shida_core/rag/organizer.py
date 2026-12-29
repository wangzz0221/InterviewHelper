"""显式启动的资料整理。一次性预览保留在当前进程，重启不恢复任何收费调用。"""

import asyncio
import base64
import hashlib
import json
import re
import sqlite3
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import uuid4

from shida_core import models as m
from shida_core.providers.openai_llm import GenerationError, Timeouts
from shida_core.providers.registry import Capability
from shida_core.rag import markdown_layout, materials, structure
from shida_core.rag.embeddings import LocalOnnxBgeEmbedding, normalize
from shida_core.rag.parsers import ImportDocument, Parsed, parse
from shida_core.storage.db import now

if TYPE_CHECKING:
    from shida_core.rag.library import Library


class NoLayoutText(Exception):
    """扫描页或只有代码、表格的资料不能交给模型凭空生成正文。"""


class OrganizeRequest(m.WireModel):
    """模型位置只用于比对已配置槽位，不能用它指定请求目的地。"""

    command_id: m.Identifier
    version_id: m.Identifier
    revision: int
    use_ai: bool
    model: str = ""
    base_url: str = ""


@dataclass
class _Work:
    """冻结的输入与预览。数据和控制状态对渲染进程只读。"""

    doc: m.DocumentSummary
    request: OrganizeRequest
    job: m.StructureJob
    task: asyncio.Task | None = None
    parsed: Parsed | None = None


def _read(root: Path, digest: str, name: str) -> Parsed:
    """仅按受管原件摘要寻址，避免把数据库内容当作任意路径。"""
    if not re.fullmatch("[0-9a-f]{64}", digest):
        raise ValueError("原件摘要无效")
    raw = (root / digest).read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("原件已变化")
    return parse(ImportDocument(file_name=name, content_base64=base64.b64encode(raw).decode()))


class Organizer:
    """同一资料只能有一个待处理的整理任务，轮询与重复应用均不重复付费。"""

    def __init__(self, library: "Library") -> None:
        self.library = library
        self.jobs: dict[str, _Work] = {}
        self.receipts: dict[str, tuple[str, OrganizeRequest]] = {}

    def start(self, document_id: str, request: OrganizeRequest) -> dict:
        """冻结版本和用户看到的服务。重复 commandId 从不再次调用模型。"""
        key = request.command_id
        if key in self.receipts:
            if self.receipts[key] != (document_id, request):
                raise m.CommandError(m.ErrorCode.CONFLICT, "整理请求参数已变化")
            return self.get(document_id, key).job.wire()
        doc = self.library.get(document_id)
        if (doc.parse_status == "revoked" or doc.version_id != request.version_id
                or doc.structure_revision != request.revision):
            raise m.CommandError(m.ErrorCode.CONFLICT, "资料已变化，请刷新")
        if request.use_ai:
            if doc.file_name.lower().endswith(".md"):
                raise m.CommandError(m.ErrorCode.CONFLICT, "Markdown 已使用本地解析，无需外发")
            status = self.library.providers.model(Capability.CHAT).status()
            if (not status.configured or status.model != request.model
                    or status.base_url != request.base_url):
                raise m.CommandError(m.ErrorCode.CONFLICT, "回答模型已变化，请核对服务")
        prior = self.jobs.get(document_id)
        if prior and prior.job.status in ("working", "applying"):
            raise m.CommandError(m.ErrorCode.CONFLICT, "该资料正在处理")
        job = m.StructureJob(job_id=key, document_id=document_id, status="working")
        work = _Work(doc, request, job)
        self.receipts[key] = (document_id, request)
        self.jobs[document_id] = work
        work.task = asyncio.create_task(self._run(work, False))
        return job.wire()

    def get(self, document_id: str, key: str) -> _Work:
        """票据严格绑定文档，过期后不再返回对应原文。"""
        work = self.jobs.get(document_id)
        if not work or work.job.job_id != key:
            raise m.CommandError(m.ErrorCode.CONFLICT, "整理预览已失效")
        return work

    def act(self, document_id: str, key: str, action: str) -> dict:
        """取进度、取消和应用只操作既有任务，不能携带新的正文。"""
        work = self.get(document_id, key)
        job = work.job
        if action == "apply" and job.status == "preview":
            job.status = "applying"
            job.completed = job.total = 0
            work.task = asyncio.create_task(self._run(work, True))
        if action == "cancel" and job.status not in ("done", "failed", "cancelled"):
            self.forget(document_id)
            return job.wire()
        result = job.wire() if job.status == "preview" else job.model_dump(
            by_alias=True, exclude={"view"}, exclude_none=True
        )
        return result

    def forget(self, document_id: str) -> None:
        """撤销或删除时先关闭后续批次，并释放进程内原文。"""
        work = self.jobs.pop(document_id, None)
        if work:
            work.job.status = "cancelled"
            work.job.view = work.parsed = None
            if work.task and not work.task.done():
                work.task.cancel()

    async def close(self) -> None:
        """在关闭提供商及数据库前回收后台协程。"""
        tasks = [w.task for w in self.jobs.values() if w.task]
        for key in list(self.jobs):
            self.forget(key)
        await asyncio.gather(*tasks, return_exceptions=True)

    def _check(self, work: _Work) -> str:
        """每一批发送和最终发布前均检查当前文档、版本、撤销状态和结构代次。"""
        self.get(work.doc.document_id, work.job.job_id)
        row = self.library.store.db.execute(
            "SELECT v.content_hash,coalesce(s.revision,0) FROM document_versions v "
            "JOIN documents d USING(document_id) LEFT JOIN document_structures s USING(version_id) "
            "WHERE v.version_id=? AND d.document_id=? AND d.deleted=0 AND v.parse_status!='revoked'",
            (work.doc.version_id, work.doc.document_id),
        ).fetchone()
        if not row or row[1] != work.request.revision:
            raise m.CommandError(m.ErrorCode.CONFLICT, "资料已变化")
        return row[0]

    async def _run(self, work: _Work, apply: bool) -> None:
        """任务失败只发布固定提示，原件、已生效结构和旧代索引保持可用。"""
        job = work.job
        try:
            if apply:
                await self._apply(work)
                job.status = "done"
            else:
                job.view = await self._preview(work)
                self._check(work)
                job.status = "preview"
                return
        except asyncio.CancelledError:
            job.status = "cancelled"
        except NoLayoutText:
            job.status, job.message = "failed", "没有可排版的文字，已保留本地解析。扫描件请先转成文字。"
        except GenerationError:
            job.status, job.message = "failed", "回答服务未完成整理，请检查模型和网络。"
        except (ValueError, RecursionError):
            job.status = "failed"
            job.message = ("向量编码或原件校验失败，已保留原结构。" if apply else
                           "AI 排版未通过原文校验，已保留原结构。可重试或使用本地解析。")
        except (OSError, sqlite3.Error, RuntimeError, m.CommandError):
            job.status, job.message = "failed", "资料、服务或索引状态已变化，请刷新后重试。"
        work.parsed = job.view = None

    async def _preview(self, work: _Work) -> m.ReadingView:
        """按用户明确选择采用本地规则或模型排版，路径、摘要、内容校验始终在本机执行。"""
        request = work.request
        llm = self.library.providers.model(Capability.CHAT)
        parsed = await asyncio.to_thread(_read, self.library.root, self._check(work), work.doc.file_name)
        work.parsed = parsed
        source, units = await asyncio.to_thread(
            structure.extract, parsed, work.doc.doc_kind, infer=not request.use_ai
        )
        if not units:
            raise NoLayoutText()
        # 即使原件字节相同，解析器更新仍可能改变 PDF 的文字顺序。智能整理不擅自
        # 替换既有提取正文。新版解析必须先由用户通过本地预览确认。
        if request.use_ai:
            current = self.library.store.db.execute(
                "SELECT digest FROM document_structures WHERE version_id=?", (work.doc.version_id,)
            ).fetchone()
            if current and current[0] != hashlib.sha256(source.encode()).hexdigest():
                raise ValueError("提取正文已变化")
            parts = list(markdown_layout.batches(source, units))
            work.job.total = sum(not part.locked for part in parts)
            if not work.job.total:
                raise NoLayoutText()
            units = []
            headings: dict[int, str] = {}
            for part in parts:
                if part.locked:
                    units.append(part)
                    continue
                self._check(work)
                if (self.library.providers.model(Capability.CHAT) is not llm
                        or llm.status().model != request.model or llm.status().base_url != request.base_url):
                    raise m.CommandError(m.ErrorCode.CONFLICT, "回答服务已变化")
                # 给后续页传递上一页的章节语境，无需重复发送整份简历或本地规则判断。
                data = {"docKind": work.doc.doc_kind, "page": part.page,
                        "previousHeadings": list(headings.values())[-8:],
                        "text": source[part.start:part.end]}
                body = await llm.complete([
                    {"role": "system", "content": markdown_layout.INSTRUCTIONS},
                    {"role": "user", "content": json.dumps(data, ensure_ascii=False)},
                ], max_tokens=8192, timeouts=Timeouts(first=45, idle=25, total=120))
                self._check(work)
                if self.library.providers.model(Capability.CHAT) is not llm:
                    raise m.CommandError(m.ErrorCode.CONFLICT, "回答服务已变化")
                aligned = await asyncio.to_thread(markdown_layout.align, source, part, body)
                for item in aligned:
                    if item.role.startswith("h"):
                        level = int(item.role[1:])
                        while headings and next(reversed(headings)) >= level:
                            headings.popitem()
                        headings[level] = (item.markdown or "")[:160]
                units.extend(aligned)
                work.job.completed += 1
        labels = [(i, u.role) for i, u in enumerate(units)]
        return await asyncio.to_thread(
            structure.assemble, source, units, labels, request.revision + 1,
            "ai" if request.use_ai else "local",
        )

    async def _apply(self, work: _Work) -> None:
        """事务外准备本地向量，避免失败时留下半份新索引。云向量始终另走授权流程。"""
        index = self.library.index
        adapter = index.adapter
        view = work.job.view
        if view is None or index.building:
            raise m.CommandError(m.ErrorCode.CONFLICT, "请等待向量重建结束")
        await asyncio.to_thread(structure.verify, view.source, view.nodes, view.digest)
        counter = index.local.count if isinstance(index.local, LocalOnnxBgeEmbedding) and index.local.ready else None
        entries = await asyncio.to_thread(materials.prepare, view, counter)
        if not entries:
            raise ValueError("无可检索内容")
        vectors, questions = [], []
        fp = adapter.fingerprint
        if fp.mode == "local" and adapter.ready:
            work.job.total = len(entries)
            for entry in entries:
                self._check(work)
                if index.adapter is not adapter or index.building:
                    raise m.CommandError(m.ErrorCode.CONFLICT, "向量模型已变化")
                vector = normalize(await adapter.embed(entry.embedding), fp.dimension)
                vectors.append((entry.key, array("f", vector).tobytes()))
                if entry.question:
                    q = normalize(await adapter.embed(entry.question), fp.dimension)
                    questions.append((entry.key, array("f", q).tobytes()))
                work.job.completed += 1
                await asyncio.sleep(0)
        digest = self._check(work)
        raw = await asyncio.to_thread((self.library.root / digest).read_bytes)
        if hashlib.sha256(raw).hexdigest() != digest or not work.parsed or raw != work.parsed.raw:
            raise ValueError("原件变化")
        if index.adapter is not adapter or index.building:
            raise m.CommandError(m.ErrorCode.CONFLICT, "向量配置或索引已变化")
        version = work.doc.version_id
        self._check(work)
        index.cancel_rebuild()
        with self.library.store.transaction() as db:
            materials.discard(db, version)
            db.execute("DELETE FROM chunks WHERE version_id=?", (version,))
            materials.publish(db, version, view, entries)
            db.execute("UPDATE documents SET updated_at=? WHERE document_id=?", (now(), work.doc.document_id))
            if vectors:
                generation = index.active()
                if not generation:
                    generation = uuid4().hex
                    db.execute("INSERT INTO index_generations VALUES(?,?,?,?,?,?,?,'ready',?)",
                               (generation, *fp.key(), now()))
                db.executemany("INSERT INTO index_members VALUES(?,?,?)",
                               ((generation, *pair) for pair in vectors))
                db.executemany("INSERT INTO question_vectors VALUES(?,?,?)",
                               ((generation, *pair) for pair in questions))
        index.invalidate()
