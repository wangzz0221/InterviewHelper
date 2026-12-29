"""结构优先的切块器；偏移量按页间一个换行的解析正文计算，补写的表头不占原文偏移。"""

import hashlib
from collections.abc import Callable, Iterator
from dataclasses import dataclass

from shida_core import models as m
from shida_core.rag.parsers import Parsed
from shida_core.rag.structure import local_view, title

TokenCount = Callable[[str], int]


@dataclass(frozen=True)
class Chunk:
    """连续的原文范围与检索时需要的定位信息。"""

    text: str
    title_path: str
    page_number: int | None
    char_start: int
    char_end: int
    point: int = 0
    question: str = ""

    @property
    def content_hash(self) -> str:
        """对实际入索引的文本计算哈希，不当作语义向量。"""
        return hashlib.sha256(self.text.encode()).hexdigest()


def _fit(text: str, count: TokenCount | None) -> int:
    """二分检查真实编码长度，不能依赖 tokenizer 默认截断后的长度。"""
    if not count or count(text) <= 480:
        return len(text)
    lo, hi = 0, len(text)
    while lo + 1 < hi:
        mid = (lo + hi) // 2
        if count(text[:mid]) <= 480:
            lo = mid
        else:
            hi = mid
    return lo


def _split(
    text: str, start: int, stop: int, table: bool, count: TokenCount | None
) -> Iterator[tuple[int, int, str]]:
    """只切超长自然单元。优先按段、句和行断开，连续无断点的长串才留重叠。"""
    header = text[start:stop].split("\n", 1)[0] + "\n" if table else ""
    first = start
    while start < stop:
        prefix = header if start > first and len(header) < 650 else ""
        if prefix and _fit(prefix + text[start], count) <= len(prefix):
            prefix = ""
        window = text[start:min(stop, start + 650 - len(prefix))]
        length = _fit(prefix + window, count) - len(prefix)
        if length <= 0:
            raise ValueError("分词器无法容纳正文")
        end = start + length
        overlap = 0
        if end < stop:
            boundary = text.rfind("\n", start, end)
            if boundary < start and not table:
                boundary = max(text.rfind(c, start, end) for c in "。！？；.!?;")
            if boundary >= start:
                end = boundary + 1
            elif not table:
                overlap = min(70, length // 3)
        if text[start:end].strip():
            yield start, end, prefix
        start = end - overlap


def chunk_view(view: m.ReadingView, count: TokenCount | None = None) -> Iterator[Chunk]:
    """按问答、段落和结构块建立知识点。问答太长才拆，子块共享问题编号。"""
    nodes = view.nodes
    source = view.source
    i = 0
    while i < len(nodes):
        node = nodes[i]
        point = i
        i += 1
        if node.kind == "heading":
            continue
        end = node.end
        if node.parent is not None and nodes[node.parent].kind == "question":
            point = node.parent
        question = title(nodes[point]) if nodes[point].kind == "question" else ""
        parent = nodes[point].parent
        path = []
        while parent is not None:
            path.append(title(nodes[parent]))
            parent = nodes[parent].parent
        if question:
            # 问题与答案优先同块。独立表格或代码、跨页证据保留各自的精确范围。
            while (i < len(nodes) and nodes[i].parent == point
                   and node.kind in ("question", "paragraph")
                   and nodes[i].kind == "paragraph" and nodes[i].page_number == node.page_number):
                following = nodes[i].end
                if following - node.start > 650:
                    break
                candidate = source[node.start:following]
                if _fit(candidate, count) < len(candidate):
                    break
                end = following
                i += 1
            # 过长答案由子段承载，问题进入其路径，避免仅问题挤掉答案。
            if node.kind == "question" and end == node.end and i < len(nodes) and nodes[i].parent == point:
                continue
        heading = " / ".join([*reversed(path), *([question] if question else [])])
        for left, right, prefix in _split(source, node.start, end, node.kind == "table", count):
            yield Chunk(prefix + source[left:right], heading, node.page_number, left, right,
                        point, question)


def chunk_document(parsed: Parsed, count: TokenCount | None = None) -> Iterator[Chunk]:
    """保留原有解析入口，使用和资料导入一致的结构识别。"""
    yield from chunk_view(local_view(parsed), count)
