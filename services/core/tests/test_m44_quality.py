"""离线检索评测。固定语料、答案锚点和题目，排除用户资料与模型下载的影响。"""

import asyncio
import statistics
import time
from pathlib import Path

from shida_core.rag.library import Library
from shida_core.rag.parsers import ImportDocument
from shida_core.storage.db import SQLiteWriter

DOCUMENTS = [
    ("面试题", "# 后端开发\n## Redis\n问：缓存穿透怎么处理？\n答：布隆过滤器。\n\n"
     "问：缓存雪崩怎么处理？\n答：错开过期时间。\n\n问：缓存击穿怎么处理？\n答：互斥锁。\n"
     "## MySQL\n问：什么是 MVCC？\n答：多版本并发控制。\n\n"
     "问：索引使用什么数据结构？\n答：B+ 树。\n"),
    ("笔记", "# EchoMind\n## 检索优化\n增加关键词召回。\n\n引入查询改写。\n"
     "### 实验\n| 版本 | Recall@5 |\n| --- | --- |\n| v2 | 89% |\n"
     "## 性能优化\nP99 延迟降至 40ms。\n"),
    ("项目二", "# 春风\n## 检索优化\n调整分词粒度。\n### 实验\n"
     "| 版本 | Recall@5 |\n| --- | --- |\n| v2 | 72% |\n"),
]
CASES = [
    ("Redis 缓存穿透", "布隆过滤器", "错开过期时间"),
    ("缓存雪崩", "错开过期时间", "互斥锁"),
    ("缓存击穿", "互斥锁", "布隆过滤器"),
    ("MVCC", "多版本并发控制", "B+ 树"),
    ("MySQL 索引使用什么数据结构？", "B+ 树", "多版本并发控制"),
    ("EchoMind 的 Recall@5", "89%", "72%"),
    ("春风的 Recall@5", "72%", "89%"),
    ("EchoMind P99", "40ms", "72%"),
    ("分词粒度", "调整分词粒度", "89%"),
    ("查询改写", "引入查询改写", "关键词召回"),
]


async def evaluate(library: Library) -> dict:
    """每题有一个答案锚点。完整性要求首条包含目标且不夹带另一知识点。"""
    ids = [(await library.ingest(ImportDocument(text=body, title=name))).version_id
           for name, body in DOCUMENTS]
    times, ranks = [], []
    clean = 0
    for _ in range(5):
        for query, target, unrelated in CASES:
            start = time.perf_counter()
            hits = await library.retriever.search(query, ids)
            times.append((time.perf_counter() - start) * 1000)
            rank = next((i for i, hit in enumerate(hits, 1) if target in hit.snippet), 0)
            ranks.append(rank)
            clean += int(rank == 1 and unrelated not in hits[0].snippet)
    return {
        "recall5": sum(bool(r) for r in ranks) / len(ranks),
        "mrr": statistics.mean(1 / r if r else 0 for r in ranks),
        "clean_first": clean / len(ranks),
        "p95_ms": round(statistics.quantiles(times, n=20, method="inclusive")[18], 3),
    }


def test_fts_quality(tmp_path: Path) -> None:
    """只约束固定语料的正确性，记录当前设备耗时，不用一次运行推断生产延迟。"""
    store = SQLiteWriter(tmp_path, "evaluation")
    try:
        result = asyncio.run(evaluate(Library(store, tmp_path)))
        print(result)
        assert result["recall5"] == 1 and result["mrr"] >= 0.9 and result["clean_first"] >= 0.9
    finally:
        store.db.close()
