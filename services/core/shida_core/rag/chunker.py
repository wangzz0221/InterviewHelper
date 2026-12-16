"""结构优先的切块器；偏移量按页间一个换行的解析正文计算，补写的表头不占原文偏移。"""

import hashlib
import re
from collections.abc import Callable, Iterator
from dataclasses import dataclass

from shida_core.rag.parsers import Parsed

TokenCount = Callable[[str], int]


@dataclass(frozen=True)
class Chunk:
    """连续的原文范围与检索时需要的定位信息。"""

    text: str
    title_path: str
    page_number: int | None
    char_start: int
    char_end: int

    @property
    def content_hash(self) -> str:
        """对实际入索引的文本计算哈希，不当作语义向量。"""
        return hashlib.sha256(self.text.encode()).hexdigest()


def _blocks(text: str) -> Iterator[tuple[int, int, str, str]]:
    """同一标题下合并短段落；围栏和表格独立，不将代码中的井号解析为标题。"""
    lines = text.splitlines(keepends=True)
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))
    titles: dict[int, str] = {}
    start = i = 0
    while i < len(lines):
        line = lines[i].strip()
        heading = re.match(r"^(#{1,9})\s+(.+)", line)
        fence = re.match(r"^(\x60{3,}|~{3,})", line)
        table = line.count("|") >= 2 or (
            "|" in line
            and i + 1 < len(lines)
            and re.match(r"^[\s|:-]+$", lines[i + 1])
        )
        project = re.match(r"^(?:项目(?:名称|经历)?[：:]|【项目)", line)
        if not (heading or fence or table or project):
            i += 1
            continue
        path = " / ".join(titles.values())
        if i > start:
            yield offsets[start], offsets[i], path, ""
        if heading or project:
            level = len(heading[1]) if heading else 10
            titles = {k: v for k, v in titles.items() if k < level}
            titles[level] = heading[2] if heading else line
            start = i
            i += 1
            continue
        start = i
        i += 1
        if fence:
            while i < len(lines):
                i += 1
                if lines[i - 1].strip().startswith(fence[1]):
                    break
        else:
            while i < len(lines) and "|" in lines[i]:
                i += 1
        yield offsets[start], offsets[i], path, lines[start] if table else ""
        start = i
    if start < len(lines):
        yield offsets[start], offsets[-1], " / ".join(titles.values()), ""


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


def chunk_document(
    parsed: Parsed, count: TokenCount | None = None
) -> Iterator[Chunk]:
    """正文优先在 350–650 字间断句，保留约 70 字上下文；表格按行重复表头。"""
    base = 0
    for number, text in parsed.pages:
        for first, stop, path, header in _blocks(text):
            start = first
            while start < stop:
                prefix = header if start > first else ""
                # 普通表格优先保留整行，超长单行才按预算续切。
                window = text[
                    start : min(stop, start + max(1, 650 - len(prefix)))
                ]
                if prefix and (
                    len(prefix) >= 650
                    or _fit(prefix + window[:1], count) <= len(prefix)
                ):
                    # 异常超长表头也要保证前进，标题路径仍可用于原文定位。
                    prefix = ""
                    window = text[start : min(stop, start + 650)]
                length = _fit(prefix + window, count) - len(prefix)
                if length <= 0:
                    raise ValueError("分词器无法容纳正文")
                end = start + length
                if end < stop:
                    if header:
                        boundary = text.rfind("\n", start, end)
                        if boundary >= start:
                            end = boundary + 1
                    else:
                        lower = start + min(350, length * 2 // 3)
                        boundary = max(
                            text.rfind(c, lower, end) for c in "\n。！？；"
                        )
                        if boundary >= lower:
                            end = boundary + 1
                if text[start:end].strip():
                    yield Chunk(
                        prefix + text[start:end],
                        path,
                        number,
                        base + start,
                        base + end,
                    )
                if end == stop:
                    break
                start = end if header else end - min(70, (end - start) // 3)
        base += len(text) + 1
