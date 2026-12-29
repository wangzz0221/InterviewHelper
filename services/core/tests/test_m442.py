"""用合成 PDF 验证跨页 Markdown 排版与逐字校验，不访问网络或用户资料。"""

import json
from io import BytesIO

import httpx
import pytest
from fastapi.testclient import TestClient
from m3_support import DONE, LLM, Chunks, frame, install
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
from test_m3_library import DOCS, upload
from test_m44 import _ready, _start

from shida_core.rag import markdown_layout, structure
from shida_core.rag.parsers import Parsed


def _resume() -> bytes:
    """构造含真实文字指令的两页 PDF，首行挤在一起，职责跨页。"""
    writer = PdfWriter()
    for text in ("Demo Resume Projects Search", "Improved recall by 12%"):
        page = writer.add_blank_page(width=600, height=300)
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        page["/Resources"][NameObject("/Font")] = DictionaryObject({NameObject("/F1"): font})
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 12 Tf 12 40 Td ({text}) Tj ET".encode())
        page[NameObject("/Contents")] = writer._add_object(stream)
    content = BytesIO()
    writer.write(content)
    return content.getvalue()


def test_pdf_layout(client: TestClient) -> None:
    """同一行可以拆成三级标题，跨页继续挂接，页码、层级与列表持久化。"""
    outputs = iter(["# Demo Resume\n\n## Projects\n### Search", "- Improved recall by 12%"])
    requests = install(client, lambda _: httpx.Response(200, stream=Chunks(frame(next(outputs)), DONE)))
    doc = upload(client, "简历.pdf", _resume())
    path = DOCS + "/" + doc["documentId"]
    job = _start(client, doc)
    state = _ready(client, job)
    assert state["status"] == "preview"
    assert len(requests) == 2
    first, second = [json.loads(body["messages"][1]["content"]) for body in requests]
    assert first["text"] == "Demo Resume Projects Search"
    assert second["previousHeadings"] == ["# Demo Resume", "## Projects", "### Search"]
    view = state["view"]
    assert [node["level"] for node in view["nodes"]] == [1, 2, 3, 0]
    assert view["nodes"][3]["parent"] == 2 and view["nodes"][3]["pageNumber"] == 2
    assert view["nodes"][3]["markdown"] == "- Improved recall by 12%"
    assert view["source"] == "Demo Resume Projects Search\nImproved recall by 12%"
    assert client.post(job + "/apply").is_success
    assert _ready(client, job)["status"] == "done"
    detail = client.get(path).json()
    assert detail["reading"] == view
    assert detail["chunks"][0]["titlePath"] == "Demo Resume / Projects / Search"
    assert detail["chunks"][0]["text"] == "Improved recall by 12%"


def test_markdown_local_only(client: TestClient) -> None:
    """即使绕过桌面显式发送请求，上传的 Markdown 仍不外发。"""
    calls = install(client)
    doc = upload(client, "QA.MD", "# 标题\n问：项目？\n答：练习项目。".encode())
    assert doc["structureMode"] == "local" and doc["questionCount"] == 1
    status = client.get(LLM).json()
    response = client.post(f"{DOCS}/{doc['documentId']}/structure", json={
        "commandId": "md", "versionId": doc["versionId"], "revision": doc["structureRevision"],
        "useAi": True, "baseUrl": status["baseUrl"], "model": status["model"],
    })
    assert response.status_code == 409 and not calls


def test_folded_text_and_deep_headings() -> None:
    """标题可深于九层，正文可接续 PDF 折行。"""
    source = "经历\r\n研发工\r\n程师\n推荐系统\n提升 12%"
    aligned = markdown_layout.align(source, structure.Unit(0, len(source), 1, "p"),
                                    "# 经历\n## 研发工程师\n########### 推荐系统\n- 提升 12%")
    view = structure.assemble(source, aligned, [(i, u.role) for i, u in enumerate(aligned)], 2, "ai")
    assert view.nodes[2].level == 11 and view.nodes[3].parent == 2
    assert view.nodes[1].text == "研发工\r\n程师"
    assert view.nodes[1].markdown == "## 研发工程师"
    assert view.source == source


@pytest.mark.parametrize("changed", ["提升 120%", "提升 12%（估计）", "12% 提升", "提升12%"])
def test_exact_characters(changed: str) -> None:
    """不允许通过格式调整改变数字、词间空格、顺序或添加解释。"""
    source = "提升 12%"
    with pytest.raises(ValueError):
        markdown_layout.align(source, structure.Unit(0, len(source), 1, "p"), changed)


def test_large_line_and_locked_ranges() -> None:
    """长行无遗漏，代码与表格按原区间保留本地。"""
    source = "简历 | 联系 | 邮箱\n" + "文" * 9001 + "\n~~~\nsecret\n~~~\n| 表 | 格 |\n职责"
    _, units = structure.extract(Parsed(b"", [(None, source)]), "resume", infer=False)
    parts = list(markdown_layout.batches(source, units))
    texts = [source[p.start:p.end] for p in parts if not p.locked]
    assert "secret" not in "".join(texts) and "表" not in "".join(texts)
    assert "".join(texts).count("文") == 9001 and "邮箱" in texts[0]
