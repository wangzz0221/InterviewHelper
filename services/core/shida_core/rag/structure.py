"""原件的提取文字与结构分离。模型只标注边界，所有可读内容都取自本地。"""

import hashlib
import re
from dataclasses import dataclass

from shida_core import models as m
from shida_core.rag.parsers import Parsed

_HEADING = re.compile(r"^(#+)\s+(.+)")
_QUESTION = re.compile(
    r"^(?:问(?:题)?\s*\d*\s*[:：]|Q\s*\d*\s*[:：.、]|第\d+题[.、：:\s]|"
    r"(?:\d+[.、)）]\s*)?(?:什么是|为什么|如何|怎么|请介绍|简述|谈谈|解释一下))", re.I
)
_SECTION = re.compile(
    r"^(?:项目(?:名称|经历)?[：:]|【项目|(?:教育背景|工作经历|项目经历|实习经历|"
    r"个人技能|专业技能|技术栈|项目背景|项目职责|个人职责|技术难点|项目成果|"
    r".{1,40}(?:八股文|面试题))[：:]?$)"
)
_FENCE = re.compile(r"^(\x60{3,}|~{3,})")
_ROLES = frozenset(["p", "q", "continue", "code", "table"])


@dataclass(frozen=True)
class Unit:
    """基础单元由服务端冻结，存储左闭右开区间，模型无法指定任意字符偏移。"""

    start: int
    end: int
    page: int | None
    role: str
    locked: bool = False
    markdown: str | None = None


def _role(line: str, previous: str, kind: str) -> str:
    """只将明确的问句当作新题。答案中的数字列表不充当题号。"""
    match = _HEADING.match(line)
    value = match[2].strip() if match else line
    # 超长标题可能实际是网页粘贴的一整段，保留为可检索正文。
    if len(line) > 512:
        return "p"
    if len(value) <= 300 and (
        _QUESTION.match(value)
        or (value.endswith(("?", "？")) and not re.match(r"^(?:答|A)\s*[:：]", value))
    ):
        return "q"
    if match and kind == "qa" and len(match[1]) >= 2 and re.match(r"^\d+[.、)）]", value):
        return "q"
    if match:
        return f"h{len(match[1])}"
    if _SECTION.match(value):
        if value.rstrip("：:") in ("项目背景", "项目职责", "个人职责", "技术难点", "项目成果", "技术栈"):
            return "h3"
        return "h2" if re.match(r"^(?:项目(?:名称)?[：:]|【项目)", value) else "h1"
    if kind in ("resume", "project") and re.match(r"^(?:职责|难点|成果|背景|方案|指标)[：:]$", value):
        return "h3"
    if re.match(r"^\d+[.、)）]", value) and previous != "list":
        if re.search(r"如何|哪些|为什么|什么|怎么", value) or (
            kind == "qa" and re.search(r"区别|原理|介绍|机制|作用|实现", value)
        ):
            return "q"
    if not previous or previous in {"heading", "code", "table"}:
        return "p"
    return "continue"


def extract(parsed: Parsed, kind: str, *, infer: bool = True) -> tuple[str, list[Unit]]:
    """保留 CRLF 和空行，页间只插入一个约定换行。围栏和表格不让 AI 重解释。"""
    source = "\n".join(text for _, text in parsed.pages)
    units = []
    base = 0
    for page, text in parsed.pages:
        lines = text.splitlines(keepends=True)
        offsets = [base]
        for line in lines:
            offsets.append(offsets[-1] + len(line))
        i = 0
        previous = ""
        while i < len(lines):
            start = i
            line = lines[i].strip()
            i += 1
            if not line:
                previous = ""
                continue
            fence = _FENCE.match(line)
            # 简历的姓名、电话、邮箱常以竖线分隔，单行联系方式不能当作整张表锁定。
            table = (line.startswith("|") and line.endswith("|") and len(line) > 1) or (
                "|" in line and i < len(lines) and "|" in lines[i] and (
                    line.count("|") >= 2 or re.fullmatch(r"[\s|:-]+", lines[i])
                )
            )
            if fence:
                role = "code"
                while i < len(lines):
                    i += 1
                    if lines[i - 1].strip().startswith(fence[1]):
                        break
            elif table:
                role = "table"
                while i < len(lines) and "|" in lines[i]:
                    i += 1
            else:
                role = _role(line, previous, kind) if infer else "p"
            previous = "heading" if role.startswith("h") else role
            if line.endswith(("：", ":")):
                previous = "list"
            units.append(Unit(offsets[start], offsets[i], page, role, role in ("code", "table")))
        base += len(text) + 1
    return source, units


def assemble(
    source: str, units: list[Unit], labels: list[tuple[int, str]], revision: int, mode: str
) -> m.ReadingView:
    """检查编号、闭合范围与重建结果。把所有空白也算入校验，不清洗任何正文。"""
    if len(labels) != len(units):
        raise ValueError("标注不完整")
    nodes: list[m.ReadingNode] = []
    parents: dict[int, int] = {}
    question = None
    cursor = 0
    for number, (unit, (index, role)) in enumerate(zip(units, labels, strict=True)):
        gap = source[cursor:unit.start]
        if (type(index) is not int or number != index
                or (role not in _ROLES and not re.fullmatch(r"h[1-9][0-9]*", role))
                or not cursor <= unit.start < unit.end <= len(source) or gap.strip()
                or (unit.locked and role != unit.role)
                or (not unit.locked and role in ("code", "table"))):
            raise ValueError("标注位置无效")
        value = source[unit.start:unit.end]
        cursor = unit.end
        if role == "continue" and nodes and nodes[-1].kind == "paragraph" and (
            nodes[-1].page_number == unit.page
        ):
            nodes[-1].end = unit.end
            continue
        level = 0
        if role.startswith("h"):
            level = int(role[1:])
            while parents and next(reversed(parents)) >= level:
                parents.popitem()
            question = None
            kind = "heading"
        elif role == "q":
            kind = "question"
            question = None
        else:
            kind = role if unit.locked else "paragraph"
        if mode == "local" and kind in ("heading", "question") and len(value.strip()) > 512:
            raise ValueError("标题过长")
        parent = question if question is not None else next(reversed(parents.values()), None)
        if kind == "heading":
            parents[level] = len(nodes)
        elif kind == "question":
            question = len(nodes)
        nodes.append(m.ReadingNode(
            kind=kind, level=level, start=unit.start, end=unit.end, page_number=unit.page,
            parent=parent, text="", markdown=unit.markdown,
        ))
    if source[cursor:].strip():
        raise ValueError("缺少正文")
    digest = hashlib.sha256(source.encode()).hexdigest()
    for node in nodes:
        node.text = source[node.start:node.end]
    verify(source, nodes, digest)
    return m.ReadingView(source=source, digest=digest, nodes=nodes, mode=mode, revision=revision)


def verify(source: str, nodes: list[m.ReadingNode], digest: str) -> None:
    """按最终阅读节点重建原文。节点间只允许空白，父索引必须指向前文。"""
    parts = []
    cursor = 0
    for i, node in enumerate(nodes):
        gap = source[cursor:node.start]
        if (not cursor <= node.start < node.end <= len(source) or gap.strip()
                or (node.parent is not None and not 0 <= node.parent < i)
                or node.text != source[node.start:node.end]):
            raise ValueError("结构与提取正文不一致")
        parts.extend((gap, node.text))
        cursor = node.end
    if source[cursor:].strip():
        raise ValueError("结构缺少末尾正文")
    parts.append(source[cursor:])
    rebuilt = "".join(parts)
    if source != rebuilt or hashlib.sha256(rebuilt.encode()).hexdigest() != digest:
        raise ValueError("原文校验失败")


def local_view(parsed: Parsed, kind: str = "knowledge", revision: int = 1) -> m.ReadingView:
    """本机规则与模型标注复用同一校验入口。"""
    source, units = extract(parsed, kind)
    return assemble(source, units, [(i, u.role) for i, u in enumerate(units)], revision, "local")


def title(node: m.ReadingNode) -> str:
    """索引路径去掉 Markdown 语法标记，阅读视图仍然使用原文。"""
    return re.sub(r"^#+\s+", "", node.text.strip())
