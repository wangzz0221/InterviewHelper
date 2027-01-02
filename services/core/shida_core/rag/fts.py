"""为 unicode61 预分词；技术词另存 ASCII 精确别名，避免 C++ 与 C 被标点折叠。"""

import re

_TERMS = re.compile(
    r"[\u3400-\u9fff]+|[a-zA-Z0-9]+(?:[.+@#_-]+[a-zA-Z0-9]+)*(?:\+\+|#)?"
)
_FILLER = re.compile(
    "请介绍一下|请介绍|为什么|请问|如何|什么是|一下|怎么|你们|你的"
)


def tokens(text: str) -> list[str]:
    """中文单字保底，连续二元词增加短语区分度；技术词保留大小写。"""
    result = []
    for word in _TERMS.findall(text):
        if word[0] >= "\u3400":
            result.extend(word)
            result.extend(word[i : i + 2] for i in range(len(word) - 1))
        else:
            result.append(word)
            if word.lower() != word:
                result.append(word.lower())
    return result


def keywords(text: str) -> set[str]:
    """覆盖率按去重的有效词项计算，不重复奖励大小写别名。"""
    return {word.lower() for word in tokens(_FILLER.sub(" ", text))}


def _alias(term: str) -> str:
    """单个 FTS 词项编码技术标点，查询不向 MATCH 暴露操作符。"""
    return "tech" + term.lower().encode().hex() if term.isascii() else term


def search_tokens(text: str) -> str:
    """保留原词供审计，查询使用不会被 unicode61 再次拆散的别名。"""
    words = tokens(text)
    return " ".join(words + [_alias(word) for word in words if word.isascii()])


def match_expression(terms: set[str]) -> str:
    """短语优先，限制超长粘贴问题的表达式复杂度。"""
    significant = {t for t in terms if len(t) > 1 or t.isascii()}
    return " OR ".join(
        '"' + _alias(t) + '"'
        for t in sorted(significant or terms, key=lambda t: (-len(t), t))[:128]
    )
