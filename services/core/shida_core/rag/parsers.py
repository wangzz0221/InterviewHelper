"""纯字节解析器；不接受文件路径，不访问外部链接，不调用云端 OCR。"""

import base64
import re
from dataclasses import dataclass
from io import BytesIO
from pathlib import PureWindowsPath
from typing import Literal
from zipfile import ZipFile

from shida_core import models as m

MAX_SIZE = 20 * 1024 * 1024
SPARSE = "部分或全部页面文字稀少（扫描页待核验/需本地 OCR）"


class ImportDocument(m.WireModel):
    """文本和 base64 二选一；文件名只用于展示和选择解析器。"""

    file_name: str = "粘贴.txt"
    title: str = ""
    doc_kind: m.DocKind | Literal["auto"] = "knowledge"
    text: str | None = None
    content_base64: str | None = None
    cloud_consent: bool = False
    bind_package_id: m.Identifier | None = None


@dataclass(frozen=True)
class Parsed:
    """页号仅对 PDF 有意义，扫描空页仍保留页序。"""

    raw: bytes
    pages: list[tuple[int | None, str]]
    warning: str | None = None


def _docx(raw: bytes) -> str:
    """按正文顺序读取段落和表格，样式转换为本地 Markdown 结构。"""
    from docx import Document
    from docx.table import Table

    with ZipFile(BytesIO(raw)) as archive:
        # 限制压缩包膨胀；拒绝宏与实体声明。普通超链接只读其显示文字。
        if sum(item.file_size for item in archive.infolist()) > MAX_SIZE * 5:
            raise ValueError
        for name in archive.namelist():
            if name.lower().endswith("vbaproject.bin"):
                raise ValueError
            if name.endswith(
                (".xml", ".rels")
            ) and b"<!DOCTYPE" in archive.read(name):
                raise ValueError
    lines = []
    for block in Document(BytesIO(raw)).iter_inner_content():
        if isinstance(block, Table):
            lines.append("")
            for row in block.rows:
                cells = [
                    cell.text.replace("\n", " ").strip() for cell in row.cells
                ]
                lines.append("| " + " | ".join(cells) + " |")
            lines.append("")
        else:
            style = block.style.name if block.style else ""
            heading = re.match(
                r"(?:Heading|标题)\s*([1-9])", style, re.IGNORECASE
            )
            prefix = ""
            if heading:
                prefix = "#" * int(heading[1]) + " "
            elif style == "Title":
                prefix = "# "
            elif style.startswith("List") or block._p.xpath("./w:pPr/w:numPr"):
                prefix = "- "
            lines.append(prefix + block.text)
    return "\n".join(lines)


def parse(document: ImportDocument) -> Parsed:
    """只处理白名单格式；可恢复的扫描页警告与损坏文件分开处理。"""
    name = document.file_name
    ext = PureWindowsPath(name).suffix.lower()
    if ext not in {".txt", ".md", ".pdf", ".docx"} or re.search(
        r'[\\/:*?"<>|\x00-\x1f]', name
    ):
        raise m.CommandError(
            m.ErrorCode.INVALID_ARGUMENT, "文件名或扩展名无效", 400
        )
    try:
        if (document.text is None) == (document.content_base64 is None):
            raise ValueError
        if document.text is not None:
            if ext not in {".md", ".txt"}:
                raise ValueError
            raw = document.text.encode()
        else:
            encoded = document.content_base64 or ""
            if len(encoded) > ((MAX_SIZE + 2) // 3) * 4:
                raise ValueError
            raw = base64.b64decode(encoded, validate=True)
        if not raw or len(raw) > MAX_SIZE:
            raise ValueError
        if ext == ".pdf":
            from pypdf import PdfReader

            pages = []
            sparse = False
            for number, page in enumerate(PdfReader(BytesIO(raw)).pages, 1):
                try:
                    text = page.extract_text() or ""
                except Exception:  # noqa: BLE001
                    # 异常页视作待核验，不能使其它已提取的正文丢失。
                    text = ""
                sparse |= sum(c.isalnum() for c in text) < 20
                pages.append((number, text))
            if not pages:
                raise ValueError
            return Parsed(raw, pages, SPARSE if sparse else None)
        text = _docx(raw) if ext == ".docx" else raw.decode("utf-8-sig")
        if not text.strip() or "\0" in text:
            raise ValueError
        return Parsed(raw, [(None, text)])
    except Exception:  # noqa: BLE001
        # 解析器原始错误可能含文件数据或内部路径，不能交给 HTTP 客户端。
        raise m.CommandError(
            m.ErrorCode.INVALID_ARGUMENT, "文件无效、无法解析或超过 20 MB", 400
        ) from None
