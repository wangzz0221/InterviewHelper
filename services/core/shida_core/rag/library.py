"""原件按内容寻址；全文、权限和向量成员使用同一 SQLite 单写者。"""

import asyncio
import hashlib
from pathlib import Path
from uuid import uuid4

from shida_core import models as m
from shida_core.providers.registry import ProviderRegistry
from shida_core.rag import materials
from shida_core.rag.organizer import Organizer
from shida_core.rag.structure import local_view
from shida_core.rag.downloader import ModelDownloader
from shida_core.rag.embeddings import EmbeddingAdapter, LocalOnnxBgeEmbedding
from shida_core.rag.index import VectorIndex
from shida_core.rag.parsers import ImportDocument, Parsed, parse
from shida_core.rag.retriever import Retriever
from shida_core.storage.db import SQLiteWriter, now


class Library:
    """原件、文档与版本身份分离；同一原件可以被不同岗位包共享。"""

    def __init__(
        self,
        store: SQLiteWriter,
        data_dir: Path,
        local: EmbeddingAdapter | None = None,
    ) -> None:
        self.store = store
        self.root = data_dir / "library"
        self.index = VectorIndex(store, local)
        self.downloader = ModelDownloader(self.index)
        self.providers = ProviderRegistry(self.index)
        self.retriever = Retriever(self.providers)
        self.organizer = Organizer(self)

    def documents(
        self, document_id: str | None = None
    ) -> list[m.DocumentSummary]:
        """状态根据当前可用代计算，扫描件警告优先于混合索引就绪。"""
        rows = self.store.db.execute(
            "SELECT d.document_id,d.title,d.file_name,d.doc_kind,d.cloud_consent,"
            "d.created_at,d.updated_at,v.version_id,v.char_count,v.parse_warning,"
            "coalesce(s.revision,0) AS structure_revision,coalesce(s.mode,'legacy') AS structure_mode,"
            "count(DISTINCT x.point_id) AS point_count,count(nullif(x.question,'')) AS question_count,"
            "CASE WHEN v.parse_status='fts_ready' AND count(c.chunk_id)>0 THEN "
            "CASE WHEN count(i.chunk_id)=count(c.chunk_id) THEN 'hybrid_ready' "
            "ELSE 'fts_ready' END "
            "ELSE v.parse_status END AS parse_status,count(c.chunk_id) AS chunk_count "
            "FROM documents d JOIN document_versions v USING(document_id) "
            "LEFT JOIN chunks c USING(version_id) LEFT JOIN index_members i "
            "ON i.chunk_id=c.chunk_id AND i.generation_id=? "
            "LEFT JOIN document_structures s ON s.version_id=v.version_id "
            "LEFT JOIN chunk_context x ON x.chunk_id=c.chunk_id "
            "WHERE d.deleted=0 AND (? IS NULL OR d.document_id=?) "
            "GROUP BY v.version_id ORDER BY d.created_at DESC",
            (self.index.active(), document_id, document_id),
        )
        result = [m.DocumentSummary(**dict(row)) for row in rows]
        for doc in result:
            if doc.parse_status == "fts_ready" and self.index.is_building(
                doc.version_id
            ):
                doc.parse_status = "indexing"
        return result

    def get(self, document_id: str) -> m.DocumentSummary:
        """删除后没有可读正文，历史审计通过独立证据表保留。"""
        rows = self.documents(document_id)
        if not rows:
            raise m.CommandError(m.ErrorCode.NOT_FOUND, "资料不存在", 404)
        return rows[0]

    def detail(self, document_id: str) -> dict:
        """按原文顺序预览，撤销后不能从预览重新取得分块。"""
        doc = self.get(document_id)
        chunks = (
            []
            if doc.parse_status == "revoked"
            else [
                m.DocumentChunk(**dict(row)).wire()
                for row in self.store.db.execute(
                    "SELECT chunk_id,version_id,ordinal,title_path,page_number,text,char_start,char_end "
                    "FROM chunks WHERE version_id=? ORDER BY ordinal",
                    (doc.version_id,),
                )
            ]
        )
        view = None if doc.parse_status == "revoked" else materials.read(self.store.db, doc.version_id)
        return {**doc.wire(), "chunks": chunks, **({"reading": view.wire()} if view else {})}

    def _prepare(
        self, request: ImportDocument
    ) -> tuple[Parsed, m.ReadingView, list[materials.Entry]]:
        """解析和分词不接触数据库，避免在解析 PDF 期间阻塞音频和取消命令。"""
        parsed = parse(request)
        local = self.index.local
        count = (
            local.count
            if isinstance(local, LocalOnnxBgeEmbedding) and local.ready
            else None
        )
        view = local_view(parsed, "qa" if request.doc_kind == "auto" else request.doc_kind)
        return parsed, view, materials.prepare(view, count)

    async def ingest(self, request: ImportDocument) -> m.DocumentSummary:
        """先解析成功再保存原件；导入和勾选授权均不会自动发送建库请求。"""
        parsed, view, chunks = await asyncio.to_thread(self._prepare, request)
        # 自动识别只能归入参考类，网页教程中的“我负责”绝不能自动成为个人履历。
        kind = request.doc_kind
        if kind == "auto":
            kind = "qa" if any(entry.question for entry in chunks) else "knowledge"
        digest = hashlib.sha256(parsed.raw).hexdigest()
        self.root.mkdir(exist_ok=True)
        path = self.root / digest
        created = not path.exists()
        doc_id, version, stamp = uuid4().hex, uuid4().hex, now()
        try:
            if created:
                path.write_bytes(parsed.raw)
            with self.store.transaction() as db:
                db.execute(
                    "INSERT INTO documents(document_id,title,file_name,doc_kind,cloud_consent,"
                    "created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
                    (
                        doc_id,
                        request.title.strip() or request.file_name,
                        request.file_name,
                        kind,
                        request.cloud_consent,
                        stamp,
                        stamp,
                    ),
                )
                db.execute(
                    "INSERT INTO document_versions VALUES(?,?,?,?,?,?)",
                    (
                        version,
                        doc_id,
                        digest,
                        sum(len(page) for _, page in parsed.pages),
                        "needs_review" if parsed.warning else "fts_ready",
                        parsed.warning,
                    ),
                )
                materials.publish(db, version, view, chunks)
        except Exception:
            if created:
                path.unlink(missing_ok=True)
            raise
        return self.get(doc_id)

    def consent(self, document_id: str, enabled: bool) -> m.DocumentSummary:
        """撤回云授权时保留全文和本机向量，删除该文档各云代成员。"""
        doc = self.get(document_id)
        if doc.parse_status == "revoked":
            raise m.CommandError(m.ErrorCode.CONFLICT, "资料已撤销")
        if doc.cloud_consent == enabled:
            return doc
        if self.index.adapter.fingerprint.mode == "cloud":
            self.index.cancel_rebuild()
        with self.store.transaction() as db:
            db.execute(
                "UPDATE documents SET cloud_consent=?,updated_at=? WHERE document_id=?",
                (enabled, now(), document_id),
            )
            if not enabled:
                db.execute(
                    "DELETE FROM index_members WHERE generation_id IN "
                    "(SELECT generation_id FROM index_generations WHERE mode='cloud') "
                    "AND chunk_id IN (SELECT chunk_id FROM chunks WHERE version_id=?)",
                    (doc.version_id,),
                )
        self.index.invalidate()
        return self.get(document_id)

    def revoke(self, document_id: str, *, delete: bool = False) -> None:
        """先停在途发送，再原子移除所有检索通道；删除时只释放最后一份原件。"""
        doc = self.get(document_id)
        self.index.cancel_rebuild()
        self.organizer.forget(document_id)
        with self.store.transaction() as db:
            db.execute(
                "UPDATE documents SET deleted=?,cloud_consent=0,updated_at=? WHERE document_id=?",
                (delete, now(), document_id),
            )
            digest = db.execute(
                "UPDATE document_versions SET parse_status='revoked' WHERE version_id=? "
                "RETURNING content_hash",
                (doc.version_id,),
            ).fetchone()[0]
            materials.discard(db, doc.version_id)
            db.execute("DELETE FROM document_structures WHERE version_id=?", (doc.version_id,))
            db.execute(
                "DELETE FROM index_members WHERE chunk_id IN "
                "(SELECT chunk_id FROM chunks WHERE version_id=?)",
                (doc.version_id,),
            )
            if delete:
                db.execute(
                    "DELETE FROM chunks WHERE version_id=?", (doc.version_id,)
                )
        self.index.invalidate()
        if (
            delete
            and not db.execute(
                "SELECT 1 FROM document_versions JOIN documents USING(document_id) "
                "WHERE content_hash=? AND deleted=0",
                (digest,),
            ).fetchone()
        ):
            (self.root / digest).unlink(missing_ok=True)

    def preview_rebuild(self, *, force: bool = False) -> dict:
        """只读清单与一次性确认标识，绝不在预览时向云端探测。"""
        return self.index.preview_rebuild(self.documents(), force=force)
