"""向量代次与两步授权；只有事件循环中的 SQLite 单写连接能发布完成的一代。"""

import asyncio
import json
import sqlite3
from array import array
from collections.abc import Callable
from dataclasses import replace
from uuid import uuid4

import httpx

from shida_core import models as m
from shida_core.rag.embeddings import (
    CloudOpenAiEmbedding,
    EmbeddingAdapter,
    EmbeddingConfig,
    LocalOnnxBgeEmbedding,
    normalize,
)
from shida_core.storage.db import SQLiteWriter, now


class VectorIndex:
    """模型、预览票据和构建任务均为进程内状态，重启绝不续发云请求。"""

    def __init__(
        self, store: SQLiteWriter, local: EmbeddingAdapter | None = None
    ) -> None:
        self.store = store
        self.invalidate: Callable[[], None] = lambda: None
        self.local = local or LocalOnnxBgeEmbedding()
        self.adapter = self.local
        self.cloud: CloudOpenAiEmbedding | None = None
        self._retired: list[CloudOpenAiEmbedding] = []
        self.job: asyncio.Task[None] | None = None
        self.building: str | None = None
        self._ticket: str | None = None
        self._versions: list[str] = []
        self._building_versions: set[str] = set()

    def is_building(self, version_id: str) -> bool:
        """未勾选云授权和预览后新增的资料不应误显示为建库中。"""
        return version_id in self._building_versions

    async def configure_async(self, config: EmbeddingConfig) -> None:
        """路由加载大模型时让出事件循环；SQLite 和状态切换始终回到原线程执行。"""
        local = None
        if config.local_model_dir is not None:
            local = await asyncio.to_thread(
                LocalOnnxBgeEmbedding, config.local_model_dir or None
            )
        self.configure(config, local=local)
        await self._drain()

    async def _drain(self) -> None:
        """同步换配置时先停止旧端点出站，在下一次异步切换或退出时释放连接。"""
        while self._retired:
            await self._retired.pop().aclose()

    async def aclose(self) -> None:
        """退出时停止重建并回收所有向量连接。"""
        self.cancel_rebuild()
        if self.cloud:
            await self.cloud.aclose()
        await self._drain()

    def configure(
        self, config: EmbeddingConfig, *, local: LocalOnnxBgeEmbedding | None = None
    ) -> None:
        """先校验新配置再替换，端点切换必须重输密钥；不触发重建。"""
        cloud = CloudOpenAiEmbedding(config) if config.mode == "cloud" else None
        if config.local_model_dir is not None and local is None:
            local = LocalOnnxBgeEmbedding(config.local_model_dir or None)
        self.cancel_rebuild()
        if local is not None:
            self.local = local
        if self.cloud:
            self.cloud.retire()
            self._retired.append(self.cloud)
        self.cloud = cloud
        self.adapter = cloud or self.local
        self.invalidate()
        if cloud and not cloud.fingerprint.dimension:
            # 不发探测请求。只从同一端点同一模型上次已完成的代读取维度，
            # 查询实际返回的维度仍须再次校验。
            row = self.store.db.execute(
                "SELECT dimension FROM index_generations WHERE mode='cloud' AND provider=? "
                "AND model=? AND status='ready' ORDER BY rowid DESC LIMIT 1",
                (cloud.endpoint, cloud.fingerprint.model),
            ).fetchone()
            if row:
                cloud.fingerprint = replace(cloud.fingerprint, dimension=row[0])

    def active(self) -> str | None:
        """所有条件都在取成员以前验证；新模型未建好时仅使用全文。"""
        if not self.adapter.ready:
            return None
        row = self.store.db.execute(
            "SELECT generation_id FROM index_generations WHERE mode=? AND provider=? "
            "AND model=? AND dimension=? AND normalize=? AND query_prefix=? "
            "AND status='ready' ORDER BY rowid DESC LIMIT 1",
            self.adapter.fingerprint.key(),
        ).fetchone()
        return row[0] if row else None

    def status(self) -> m.EmbeddingProviderStatus:
        """只统计可用代的有效成员，不把在建、旧模型或已撤销块算成就绪。"""
        active = self.active()
        mode = self.adapter.fingerprint.mode
        total, indexed = self.store.db.execute(
            "SELECT count(*),count(i.chunk_id) FROM chunks c JOIN document_versions v "
            "USING(version_id) JOIN documents d USING(document_id) LEFT JOIN index_members i "
            "ON i.chunk_id=c.chunk_id AND i.generation_id=? "
            "WHERE v.parse_status!='revoked' AND d.deleted=0 AND (?='local' OR d.cloud_consent=1)",
            (active, mode),
        ).fetchone()
        return m.EmbeddingProviderStatus(
            mode=mode,
            active_retrieval_mode=mode + "_hybrid" if indexed else "fts_only",
            local_model_dir=str(getattr(self.local, "directory", "")),
            local_model_ready=self.local.ready,
            local_status_message=getattr(
                self.local, "message", "已注入本地模型"
            ),
            cloud_configured=self.cloud is not None,
            cloud_endpoint=self.cloud.endpoint if self.cloud else "",
            cloud_model=self.cloud.fingerprint.model if self.cloud else "",
            masked_key=self.cloud.masked_key if self.cloud else None,
            index_generation_id=active,
            indexed_chunk_count=indexed,
            pending_chunk_count=total - indexed,
        )

    def preview_rebuild(self, documents: list[m.DocumentSummary]) -> dict:
        """第一步：冻结清单和目的地，仅估算，不请求云模型（包括维度探测）。"""
        self._ticket = uuid4().hex
        live = [d for d in documents if d.parse_status != "revoked"]
        cloud = self.adapter.fingerprint.mode == "cloud"
        selected = [d for d in live if not cloud or d.cloud_consent]
        self._versions = [d.version_id for d in selected]
        # 重叠上下文、重复表头也会计费，应按实际将发送的分块估算，而非原文件长度。
        estimated, requests = self.store.db.execute(
            "SELECT coalesce(sum(length(coalesce(x.embedding_text,c.text)) + "
            "length(coalesce(x.question,''))),0),count(*)+count(nullif(x.question,'')) "
            "FROM chunks c LEFT JOIN chunk_context x USING(chunk_id) "
            "WHERE c.version_id IN (SELECT value FROM json_each(?))",
            (json.dumps(self._versions),),
        ).fetchone()
        return {
            "previewId": self._ticket,
            "mode": self.adapter.fingerprint.mode,
            "provider": self.adapter.fingerprint.provider,
            "model": self.adapter.fingerprint.model,
            "documents": [d.wire() for d in live],
            "authorizedDocuments": [d.wire() for d in live if d.cloud_consent],
            "localOnlyDocuments": [
                d.wire() for d in live if not d.cloud_consent
            ],
            "estimatedChars": estimated,
            "estimatedChunks": requests,
            "warning": "将向所选服务发送授权分块，可能产生费用"
            if cloud
            else "仅本机处理",
        }

    def rebuild_index(self, preview_id: str | None = None) -> str:
        """第二步：一次性票据确认，集合只能缩小，不能因预览后新增文档而扩大。"""
        if self.building:
            raise m.CommandError(m.ErrorCode.CONFLICT, "已有索引正在构建")
        adapter = self.adapter
        fp = adapter.fingerprint
        if not adapter.ready:
            raise m.CommandError(
                m.ErrorCode.CONFLICT, "本地模型未就绪，仅全文检索"
            )
        if fp.mode == "cloud" and (
            not preview_id or preview_id != self._ticket
        ):
            raise m.CommandError(
                m.ErrorCode.CONFLICT, "请先预览并确认本次云端重建"
            )
        versions = (
            self._versions
            if fp.mode == "cloud"
            else [
                row[0]
                for row in self.store.db.execute(
                    "SELECT version_id FROM document_versions WHERE parse_status!='revoked'"
                )
            ]
        )
        self._ticket = None
        if not versions:
            raise m.CommandError(m.ErrorCode.CONFLICT, "没有可建库的授权资料")
        generation = uuid4().hex
        self.store.db.execute(
            "INSERT INTO index_generations VALUES (?,?,?,?,?,?,?,'building',?)",
            (generation, *fp.key(), now()),
        )
        self.building = generation
        self._building_versions = set(versions)
        self.job = asyncio.create_task(
            self._build(generation, adapter, versions)
        )
        return generation

    def cancel_rebuild(self) -> None:
        """同步关闭发送闸门，并中断正在等待的 HTTP；已发出的字节无法撤回。"""
        self._ticket = None
        if self.building and self.job:
            self.job.cancel()
            self._end(self.building, "cancelled")

    def _collect(self) -> None:
        """保留代次审计记录，由外键级联删除对应问题向量。"""
        self.store.db.execute(
            "DELETE FROM index_members WHERE generation_id IN "
            "(SELECT generation_id FROM index_generations WHERE status NOT IN ('ready','building'))"
        )

    def _end(self, generation: str, status: str) -> None:
        """迟到的任务不能发布索引，也不能清除后继任务的句柄。"""
        if generation != self.building:
            return
        with self.store.transaction():
            self.store.db.execute(
                "UPDATE index_generations SET status=? WHERE generation_id=? AND status='building'",
                (status, generation),
            )
            self._collect()
        self.building = None
        self._building_versions.clear()

    async def _build(
        self, generation: str, adapter: EmbeddingAdapter, versions: list[str]
    ) -> None:
        """逐块重验授权；不跨 await 持有读游标或写事务，整代成功后一次性切换。"""
        db = self.store.db
        fp = adapter.fingerprint
        processed = 0
        try:
            cloud = isinstance(adapter, CloudOpenAiEmbedding)
            cursor = 0
            scope = json.dumps(versions)
            while True:
                await asyncio.sleep(0)
                if self.building != generation:
                    return
                # 批量跨文档填满 16 块，但只能从预览冻结集合与实时授权的交集中取。
                rows = db.execute(
                    "SELECT c.rowid,c.chunk_id,coalesce(x.embedding_text,c.text),x.question "
                    "FROM chunks c NOT INDEXED CROSS JOIN document_versions v USING(version_id) "
                    "CROSS JOIN documents d USING(document_id) LEFT JOIN chunk_context x USING(chunk_id) "
                    "WHERE c.version_id IN (SELECT value FROM json_each(?)) AND c.rowid>? "
                    "AND v.parse_status!='revoked' AND d.deleted=0 AND (?=0 OR d.cloud_consent=1) "
                    "ORDER BY c.rowid LIMIT ?",
                    (scope, cursor, cloud, 16 if cloud else 64),
                ).fetchall()
                if not rows:
                    break
                # 问题和正文分别编码，仍以 16 条输入为云端上限，避免超出预览范围。
                inputs = []
                batch = []
                for row in rows:
                    if cloud and len(inputs) + 1 + bool(row[3]) > 16:
                        break
                    batch.append(row)
                    inputs.append(row[2])
                    if row[3]:
                        inputs.append(row[3])
                rows = batch
                cursor = rows[-1][0]
                if isinstance(adapter, CloudOpenAiEmbedding):
                    vectors = await adapter.embed_batch(inputs)
                else:
                    vectors = [await adapter.embed(text) for text in inputs]
                if generation != self.building:
                    return
                # 网络等待不持锁。即使传输层吞掉取消，也要在写成员前再次逐块验权。
                ids = [row[1] for row in rows]
                count = db.execute(
                    "SELECT count(*) FROM chunks JOIN document_versions USING(version_id) "
                    "JOIN documents USING(document_id) WHERE chunk_id IN "
                    "(SELECT value FROM json_each(?)) AND deleted=0 AND parse_status!='revoked' "
                    "AND (?=0 OR cloud_consent=1)",
                    (json.dumps(ids), cloud),
                ).fetchone()[0]
                if count != len(ids):
                    raise ValueError("建库授权已变化")
                if len(vectors) != len(inputs):
                    raise ValueError("向量数量不符")
                with self.store.transaction():
                    output = iter(vectors)
                    for row in rows:
                        chunk_id = row[1]
                        vector = normalize(next(output), fp.dimension)
                        if not fp.dimension:
                            fp = replace(fp, dimension=len(vector))
                        db.execute(
                            "INSERT INTO index_members VALUES(?,?,?)",
                            (generation, chunk_id, array("f", vector).tobytes()),
                        )
                        if row[3]:
                            question = normalize(next(output), fp.dimension)
                            db.execute(
                                "INSERT INTO question_vectors VALUES(?,?,?)",
                                (generation, chunk_id, array("f", question).tobytes()),
                            )
                        processed += 1
            if not processed:
                raise ValueError("无可用分块")
            with self.store.transaction():
                db.execute(
                    "UPDATE index_generations SET status='superseded' WHERE mode=? AND "
                    "provider=? AND model=? AND dimension=? AND normalize=? AND query_prefix=? "
                    "AND status='ready'",
                    fp.key(),
                )
                db.execute(
                    "UPDATE index_generations SET dimension=?,status='ready' "
                    "WHERE generation_id=? AND status='building'",
                    (fp.dimension, generation),
                )
                self._collect()
            adapter.fingerprint = fp
            self.invalidate()
            self.building = None
            self._building_versions.clear()
        except asyncio.CancelledError:
            self._end(generation, "cancelled")
        except (
            httpx.HTTPError,
            ValueError,
            RuntimeError,
            OSError,
            sqlite3.Error,
        ):
            # 不拼接底层网络报错或资料内容，失败代绝不替代上一代。
            self._end(generation, "failed")
