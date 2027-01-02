"""岗位解析仅接收结构化练习草稿，模型不能指定证据等级或个人事实。"""

import json
import re

from shida_core.providers.openai_llm import GenerationError

INSTRUCTIONS = """
本轮任务是解析岗位，不要以候选人身份回答。只返回一个 JSON 对象，禁止 Markdown。
根据 JD 挑出 3 到 6 个最有区分度的考点，给出具体面试问题和有深度的练习思路。
每条包含 requirement（岗位要求）、question（面试追问）、referenceAnswer（练习思路，
限 200 字，须包含核心技术要点、Trade-off 与典型落地场景，缺少个人证据时给可套用的工程答题框架）。
不添加虚构经历、业绩或数字。
格式示例 {"items":[{"requirement":"缓存一致性","question":"如何处理双写失败？",
"referenceAnswer":"先说明最终一致与强一致取舍，再讲先更库后删缓存、延迟双删或 Binlog 异步重试的适用场景与补偿边界。"}]}
"""


def parse_drafts(body: str) -> list[tuple[str, str, str]]:
    """兼容直接 JSON、围栏和简短前言，单个坏条目不能使其它有效条目失效。"""
    # 限定解析范围，只按 JSON 解码，绝不执行代码、猜补截断字段或把原响应带入错误提示。
    if len(body) > 100_000:
        raise GenerationError("岗位解析结果过长，请精简 JD 后重试")
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", body, re.IGNORECASE)
    text = (fenced[1] if fenced else body).strip()
    start = re.search(r"[\[{]", text)
    if not start:
        raise GenerationError("模型没有返回结构化岗位分析，请检查回答模型或重试")
    try:
        data, _ = json.JSONDecoder().raw_decode(text, start.start())
    except (ValueError, RecursionError):
        raise GenerationError("岗位分析格式不完整，请缩短 JD 或更换回答模型") from None
    items = data.get("items") if isinstance(data, dict) else data
    drafts: list[tuple[str, str, str]] = []
    if isinstance(items, list):
        for item in items[:10]:
            if not isinstance(item, dict):
                continue
            fields = (item.get("requirement"), item.get("question"), item.get("referenceAnswer"))
            if not all(isinstance(v, str) and v.strip() and len(v) <= 4000 for v in fields):
                continue
            focus, question, answer = (v.strip() for v in fields)
            drafts.append((focus, question, answer))
    if not drafts:
        raise GenerationError("模型没有返回完整的考点、问题和练习思路，请重试或更换模型")
    return drafts
