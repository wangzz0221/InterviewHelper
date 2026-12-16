"""先按授权范围召回，再做双路去重、五项融合和指标冲突标注。"""

import json
import re
import sqlite3
from array import array
from collections import Counter, defaultdict
from decimal import Decimal
from heapq import nlargest
from math import fsum

import httpx

from shida_core import models as m
from shida_core.rag import fts
from shida_core.rag.embeddings import normalize
from shida_core.rag.index import VectorIndex

_METRIC = re.compile(
    r"(准确率|正确率|召回率|recall(?:@\d+|@k)?|accuracy|qps|p99(?:延迟)?|延迟|时延|吞吐量)"
    r"[ \t|:=：，提升高达到为至了约下降低优化从增加平均值是耗时]*"
    r"([+-]?\d+(?:\.\d+)?)\s*(个百分点|%|％|毫秒|秒|ms|s|qps|次/秒)?",
    re.IGNORECASE,
)
_NAMES = {
    "accuracy": "准确率",
    "recall": "召回率",
    "时延": "延迟",
    "p99延迟": "p99",
}


def mark_conflicts(items: list[m.Citation]) -> None:
    """数值、量纲分开比较，保留来源及原值，绝不把百分比换算成百分点。"""
    metrics = defaultdict(list)
    for item in items:
        # Markdown/DOCX 表常把指标写在列头、数值写在下一行，按列配对，
        # 避免把其它列的样本数或基线值误记到当前指标名下。
        lines = [line for line in item.snippet.splitlines() if "|" in line]
        text = item.snippet
        if len(lines) > 1:
            header = lines[0].strip("|").split("|")
            for line in lines[1:]:
                for name, value in zip(header, line.strip("|").split("|")):
                    if re.fullmatch(
                        r"\s*[+-]?\d+(?:\.\d+)?\s*(?:个百分点|[%％]|毫秒|秒|ms|s|qps)?\s*",
                        value,
                        re.IGNORECASE,
                    ):
                        text += "\n" + name + "：" + value
        for match in _METRIC.finditer(text):
            key, value, unit = match.groups()
            key = _NAMES.get(key.lower(), key.lower())
            metrics[key].append(
                (item, Decimal(value), (unit or "").lower().replace("％", "%"))
            )
    for key, records in metrics.items():
        if len({item.chunk_id for item, _, _ in records}) < 2:
            continue
        if len({(v, unit) for _, v, unit in records}) > 1:
            note = (
                key
                + " 数值或单位冲突，请核验："
                + "；".join(
                    f"[{item.citation_index}] {item.document_title} {v}{unit}"
                    for item, v, unit in records
                )
            )
            for item in {r[0].chunk_id: r[0] for r in records}.values():
                item.conflict_note = (
                    item.conflict_note + "；" if item.conflict_note else ""
                ) + note


_SCOPE = """
    JOIN document_versions v ON v.version_id=c.version_id
    JOIN documents d ON d.document_id=v.document_id
    WHERE c.version_id IN (SELECT value FROM json_each(?))
      AND v.parse_status!='revoked' AND d.deleted=0
"""


def _rank(rows: list[tuple[str, float]]) -> dict[str, tuple[int, float]]:
    """两路名次从 1 开始，缺席的路不产生排名补偿。"""
    return {key: (rank, score) for rank, (key, score) in enumerate(rows, 1)}


def _coverage(terms: set[str], text: str) -> float:
    """技术词和二元短语权重高于单字，避免常用汉字覆盖率虚高。"""
    words = fts.keywords(text)
    return sum(1 + (len(t) > 1) for t in terms & words) / max(
        1, sum(1 + (len(t) > 1) for t in terms)
    )


def _similar(row: sqlite3.Row, others: list[sqlite3.Row]) -> bool:
    """同版本相邻片段才做近重复判断，保留不同来源的冲突证据。"""
    for other in others:
        if row["version_id"] != other["version_id"]:
            continue
        if row["content_hash"] == other["content_hash"]:
            return True
        if abs(row["ordinal"] - other["ordinal"]) == 1:
            shared = min(row["char_end"], other["char_end"]) - max(
                row["char_start"], other["char_start"]
            )
            if shared > 0.75 * min(len(row["text"]), len(other["text"])):
                return True
    return False


class Retriever:
    """只有明确指定的资料版本才能进入任一通道，空集合绝不退回全库。"""

    def __init__(self, index: VectorIndex) -> None:
        self.index = index
        self.store = index.store

    async def search(
        self,
        query: str,
        version_ids: list[str],
        *,
        package_version_id: str | None = None,
        limit: int = 5,
        local_only: bool = False,
    ) -> list[m.Citation]:
        """向量请求前检查是否存在授权成员，请求返回后重新读取实时绑定和激活代。"""
        db = self.store.db
        allowed = set(version_ids)
        if package_version_id is not None:
            allowed.intersection_update(self.store.scope(package_version_id))
        if not allowed or not query.strip():
            return []
        adapter = self.index.adapter
        fp = adapter.fingerprint
        active = self.index.active()
        vector = []
        members = (
            "SELECT i.chunk_id,i.vector_blob FROM index_members i JOIN chunks c USING(chunk_id) "
            + _SCOPE
            + " AND i.generation_id=? AND (?='local' OR d.cloud_consent=1)"
        )
        if (
            active
            and not (local_only and fp.mode == "cloud")
            and db.execute(
                members + " LIMIT 1",
                (json.dumps(sorted(allowed)), active, fp.mode),
            ).fetchone()
        ):
            try:
                vector = normalize(
                    await adapter.embed(query, query=True), fp.dimension
                )
            except (httpx.HTTPError, ValueError, RuntimeError, OSError):
                # 单次云端失败不改投其他供应商，也不影响全文查询。
                vector = []
        if package_version_id is not None:
            allowed.intersection_update(self.store.scope(package_version_id))
        scope = json.dumps(sorted(allowed))
        semantic = {}
        if (
            vector
            and active == self.index.active()
            and adapter is self.index.adapter
        ):

            def similarity(blob: bytes) -> float:
                """同代归一化向量点积即余弦，负值不得成为正证据。"""
                values = array("f", blob)
                if len(values) != fp.dimension:
                    return 0.0
                return max(
                    0.0, min(1.0, fsum(x * y for x, y in zip(vector, values)))
                )

            scored = (
                (key, similarity(blob))
                for key, blob in db.execute(members, (scope, active, fp.mode))
            )
            semantic = _rank(
                nlargest(
                    24, (r for r in scored if r[1] > 0), key=lambda r: r[1]
                )
            )
        terms = fts.keywords(query)
        lexical = {}
        if terms:
            # SQLite BM25 越小越相关；在权限过滤后的 Top-24 内翻转并按峰值归一化。
            hits = db.execute(
                "SELECT c.chunk_id,-bm25(chunks_fts) AS relevance FROM chunks_fts "
                "JOIN chunks c ON c.chunk_id=chunks_fts.chunk_id "
                + _SCOPE
                + " AND chunks_fts MATCH ? ORDER BY relevance DESC LIMIT 24",
                (scope, fts.match_expression(terms)),
            ).fetchall()
            lexical = _rank([(key, score / hits[0][1]) for key, score in hits])
        rows = db.execute(
            "SELECT c.*,d.document_id,d.title,d.doc_kind FROM chunks c "
            + _SCOPE
            + " AND c.chunk_id IN (SELECT value FROM json_each(?))",
            (scope, json.dumps(sorted(semantic.keys() | lexical.keys()))),
        )
        candidates = []
        for row in rows:
            key = row["chunk_id"]
            vr, cosine = semantic.get(key, (0, 0))
            fr, bm25 = lexical.get(key, (0, 0))
            # 五项仅用于排序，不能解释成事实置信度。缺一路的分数与 RRF 都是零。
            rrf = min(0.04, sum(1 / (60 + rank) for rank in (vr, fr) if rank))
            score = (
                0.42 * cosine
                + 0.26 * bm25
                + 0.20 * _coverage(terms, row["text"])
                + 0.08 * _coverage(terms, row["title_path"])
                + rrf
            )
            channel = "hybrid" if vr and fr else "vector" if vr else "fts"
            candidates.append((score, channel, row))
        selected = []
        counts = Counter()
        result = []
        for score, channel, row in sorted(candidates, key=lambda r: -r[0]):
            if counts[row["document_id"]] >= 3 or _similar(row, selected):
                continue
            selected.append(row)
            counts[row["document_id"]] += 1
            result.append(
                m.Citation(
                    citation_index=len(result) + 1,
                    chunk_id=row["chunk_id"],
                    document_id=row["document_id"],
                    version_id=row["version_id"],
                    document_title=row["title"],
                    doc_kind=row["doc_kind"],
                    title_path=row["title_path"],
                    page_number=row["page_number"],
                    snippet=row["text"],
                    channel=channel,
                    score=score,
                )
            )
            if len(result) >= min(5, max(3, limit)):
                break
        mark_conflicts(result)
        return result
