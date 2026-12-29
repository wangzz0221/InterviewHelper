"""只追加的岗位包版本、本人证据匹配与本地术语纠错。"""

import json
import re
from dataclasses import dataclass
from uuid import uuid4

from shida_core import models as m
from shida_core.packages.analysis import INSTRUCTIONS, parse_drafts
from shida_core.prompts import layers
from shida_core.providers.openai_llm import (
    GenerationError,
    OpenAiCompatibleStreamAdapter,
    Timeouts,
)
from shida_core.rag.fts import keywords
from shida_core.rag.retriever import Retriever
from shida_core.storage.db import SQLiteWriter, now


@dataclass(frozen=True)
class Correction:
    """保留原文、字符起点与实际命中的规则，供转写审计和撤销。"""

    original: str
    start: int
    rule: m.HotwordRule


def correct_hotwords(
    text: str, rules: list[m.HotwordRule]
) -> tuple[str, list[Correction]]:
    """只做一次最长精确匹配，不做模糊替换，不让规则级联改写其他术语。"""
    lookup = {
        rule.wrong_term.lower(): rule
        for rule in rules
        if rule.wrong_term.strip() and rule.right_term.strip()
    }
    if not lookup:
        return text, []
    terms = "|".join(
        re.escape(k) for k in sorted(lookup, key=len, reverse=True)
    )
    pattern = re.compile(
        r"(?<![a-z0-9_])(?:" + terms + r")(?![a-z0-9_])",
        re.IGNORECASE | re.ASCII,
    )
    changes = []

    def apply(match: re.Match[str]) -> str:
        """不把替换值解释为正则反向引用。"""
        rule = lookup[match[0].lower()]
        changes.append(Correction(match[0], match.start(), rule))
        return rule.right_term

    return pattern.sub(apply, text), changes


def _requirements(jd: str) -> list[tuple[str, str]]:
    """保留标题下的加分项语境；派生考点显式标为推断，不能冒充 JD 原文。"""
    result = []
    category = "explicit"
    for line in re.split(r"[\n；;。！？]+", jd):
        line = line.strip(" \t-*•")
        if not line:
            continue
        heading = re.match(
            r"^(加分项|优先条件|任职要求|岗位要求|工作职责|岗位职责|推断考点)\s*[:：]?",
            line,
        )
        if heading:
            label = heading[1]
            category = (
                "bonus"
                if label in ("加分项", "优先条件")
                else "inferred"
                if label == "推断考点"
                else "explicit"
            )
            line = line[heading.end() :].strip()
        if not line:
            continue
        for clause in re.split(
            r"[，,](?=熟悉|精通|掌握|了解|具备|有|优先|加分)", line
        ):
            kind = "bonus" if re.search("优先|加分|更佳", clause) else category
            if clause.strip():
                result.append((clause.strip(), kind))
    if result and not any(kind == "inferred" for _, kind in result):
        result.append(
            (f"{result[0][0]}：如何验证效果与定位失败原因？", "inferred")
        )
    return result


def _skills(requirement: str) -> set[str]:
    """优先技术名；没有英文术语时用中文短语，避免凭“负责、经验”等字样误报命中。"""
    text = re.sub(
        r"熟悉|掌握|了解|具备|精通|有|使用|相关|经验|能力|优先|加分|要求|实战|开发|技术|项目|工作|以及|和|的",
        " ",
        requirement.split("：如何")[0],
    )
    terms = keywords(text)
    return {t for t in terms if t.isascii() or len(t) >= 2}


def _assess(
    requirement: str,
    category: str,
    cards: list[m.ProjectCard],
    hits: list[m.Citation],
) -> m.MatrixRow:
    """岗位要求和练习答案不能作证；团队工作与本人执行的动作严格分开。"""
    needed = _skills(requirement)
    personal = [
        (c.name, f"{c.my_role} {c.actions} {c.verified_metrics}") for c in cards
    ]
    personal += [
        (h.document_title, h.snippet)
        for h in hits
        if h.doc_kind in ("resume", "project")
    ]
    knowledge = [
        (h.document_title, h.snippet) for h in hits if h.doc_kind == "knowledge"
    ]
    judgment = "gap"
    summary = "未找到本人证据"
    for title, body in personal:
        overlap = needed & keywords(body)
        if not overlap or re.search(
            r"(没有|未使用|不熟悉|未参与|仅团队)", body
        ):
            continue
        summary = f"{title}：{body.strip()[:160]}"
        judgment = "partial"
        if overlap == needed:
            judgment = "direct"
            break
    if judgment == "gap":
        for title, body in knowledge:
            if needed & keywords(body):
                judgment = "knowledge_only"
                summary = f"{title}（仅知识资料，非本人履历）"
                break
    advice = {
        "direct": "核验本人职责、指标口径与原始记录。",
        "partial": "补充未覆盖的要求和本人实际操作。",
        "knowledge_only": "仅讨论学习思路，不冒充项目经历。",
        "gap": "补充可核验实践；未验证前明确说明缺口。",
    }[judgment]
    return m.MatrixRow(
        requirement=requirement,
        category=category,
        evidence_summary=summary,
        judgment=judgment,
        follow_ups=[
            f"针对“{requirement}”，你具体完成了哪一步？",
            "如何验证结果，有哪些失败案例？",
        ],
        action_advice=advice,
    )


def _merge_practice(
    old: list[m.PredictedQa], generated: list[m.PredictedQa]
) -> list[m.PredictedQa]:
    """同包同题沿用进度，AI 暂时不可用也不能让已掌握的练习消失。"""
    # 不按位置合并。JD 行重排或模型变更次序时，同一考点仍可能有不同的问法。
    prior: dict[str, m.PredictedQa] = {}
    for item in old:
        # 旧包允许重复题目。任一副本已掌握，就沿用该副本的编号和进度。
        key = item.question.strip()
        if key not in prior or item.mastered:
            prior[key] = item
    merged: dict[str, m.PredictedQa] = {}
    for item in generated:
        key = item.question.strip()
        if key in merged:
            continue
        if previous := prior.get(key):
            item = item.model_copy(
                update={"qa_id": previous.qa_id, "mastered": previous.mastered}
            )
        merged[key] = item
    for item in prior.values():
        if item.mastered:
            merged.setdefault(item.question.strip(), item)
    return list(merged.values())


class PackageManager:
    """版本正文只追加，当前指针与资料绑定同一事务提交。"""

    def __init__(self, store: SQLiteWriter, retriever: Retriever) -> None:
        self.store = store
        self.retriever = retriever

    def get(self, package_id: str) -> m.InterviewPackage:
        """读取当前版本，不允许已删除的包开启新会话。"""
        row = self.store.db.execute(
            "SELECT body FROM packages p JOIN package_versions v "
            "ON p.current_version_id=v.version_id WHERE p.package_id=? AND p.deleted=0",
            (package_id,),
        ).fetchone()
        if not row:
            raise m.CommandError(m.ErrorCode.NOT_FOUND, "面试包不存在", 404)
        return m.InterviewPackage.model_validate_json(row[0])

    def frozen(self, version_id: str | None) -> m.InterviewPackage | None:
        """按会话冻结版本读稿件和规则，不使用后续版本，也不读取已删除的包。"""
        if not version_id:
            return None
        row = self.store.db.execute(
            "SELECT v.body FROM package_versions v JOIN packages p USING(package_id) "
            "WHERE v.version_id=? AND p.deleted=0",
            (version_id,),
        ).fetchone()
        return m.InterviewPackage.model_validate_json(row[0]) if row else None

    def list_packages(self) -> list[m.InterviewPackage]:
        """历史版本仍可供旧会话定位，但不在管理列表中重复显示。"""
        return [
            m.InterviewPackage.model_validate_json(r[0])
            for r in self.store.db.execute(
                "SELECT body FROM packages p JOIN package_versions v "
                "ON p.current_version_id=v.version_id WHERE p.deleted=0 ORDER BY v.updated_at DESC"
            )
        ]

    def save(
        self,
        draft: m.PackageDraft,
        package_id: str | None = None,
        expected: str | None = None,
    ) -> m.InterviewPackage:
        """局部更新合并到最新版本；拒绝过时版本覆盖和绑定已撤销资料。"""
        old = self.get(package_id) if package_id else None
        if old and expected is not None and old.version_id != expected:
            raise m.CommandError(m.ErrorCode.CONFLICT, "面试包版本已变更")
        values = (
            old.model_dump(include=set(m.PackageDraft.model_fields))
            if old
            else m.PackageDraft().model_dump()
        )
        if old and "document_version_ids" not in draft.model_fields_set:
            # 撤销不篡改历史正文，但不能因旧包中保留了失效绑定而阻止其它字段更新。
            live = set(self.store.scope(old.version_id))
            values["document_version_ids"] = [
                v for v in old.document_version_ids if v in live
            ]
        values.update(draft.model_dump(exclude_unset=True))
        versions = list(dict.fromkeys(values["document_version_ids"]))
        values["document_version_ids"] = versions
        package = m.InterviewPackage(
            **values,
            package_id=package_id or uuid4().hex,
            version_id=uuid4().hex,
            revision=old.revision + 1 if old else 1,
            updated_at=now(),
        )
        with self.store.transaction() as db:
            if not old:
                db.execute(
                    "INSERT INTO packages(package_id) VALUES(?)",
                    (package.package_id,),
                )
            db.execute(
                "INSERT INTO package_versions VALUES(?,?,?,?,?)",
                (
                    package.version_id,
                    package.package_id,
                    package.revision,
                    package.model_dump_json(by_alias=True),
                    package.updated_at,
                ),
            )
            for version in versions:
                if not db.execute(
                    "INSERT INTO source_bindings SELECT ?,version_id FROM document_versions "
                    "WHERE version_id=? AND parse_status!='revoked'",
                    (package.version_id, version),
                ).rowcount:
                    raise m.CommandError(
                        m.ErrorCode.INVALID_ARGUMENT, "资料不存在或已撤销", 400
                    )
            db.execute(
                "UPDATE packages SET current_version_id=? WHERE package_id=?",
                (package.version_id, package.package_id),
            )
        return package

    def duplicate(self, package_id: str) -> m.InterviewPackage:
        """复制可编辑内容和有效绑定，只共享不可变资料，不复制原件。"""
        source = self.get(package_id)
        data = source.model_dump(include=set(m.PackageDraft.model_fields))
        data.update(
            name=source.name + "（副本）",
            document_version_ids=self.store.scope(source.version_id),
        )
        return self.save(m.PackageDraft(**data))

    def delete(self, package_id: str) -> None:
        """仅关闭本包的授权，不触碰资料库或其它包。"""
        self.get(package_id)
        self.store.db.execute(
            "UPDATE packages SET deleted=1 WHERE package_id=?", (package_id,)
        )

    async def _enhance(
        self,
        package: m.InterviewPackage,
        llm: OpenAiCompatibleStreamAdapter,
        versions: list[str],
    ) -> list[tuple[str, str, str]]:
        """显式授权才发送绑定范围内的命中片段；模型不能指定证据等级或个人事实。"""
        hits = await self.retriever.search(
            package.raw_jd,
            versions,
            package_version_id=package.version_id,
            local_only=True,
        )
        if self.get(package.package_id).version_id != package.version_id:
            raise m.CommandError(m.ErrorCode.CONFLICT, "面试包已变更")
        if set(versions) != set(self.store.scope(package.version_id)):
            raise m.CommandError(m.ErrorCode.CONFLICT, "资料授权已变化，请重新分析")
        request = layers.messages(
            "拆解岗位要求并生成练习题", {"effective": "使用中文"}, hits, package
        )
        request[0]["content"] += INSTRUCTIONS
        # 只允许一次明确授权的调用。异常交给管理接口按安全分类展示，保留上次成功结果。
        body = await llm.complete(
            request, max_tokens=3072, timeouts=Timeouts(first=40, idle=20, total=65)
        )
        return parse_drafts(body)

    async def analyze_package(
        self, package_id: str, llm: OpenAiCompatibleStreamAdapter | None = None
    ) -> tuple[m.InterviewPackage, bool]:
        """只匹配本包本人材料与教程；本地分析绝不把 JD 作为云端查询发出。"""
        package = self.get(package_id)
        versions = self.store.scope(package.version_id)
        # 按证据性质先分流。即使 JD、练习题和教程占满前五名，也不挤掉本人资料。
        groups: dict[str, list[str]] = {"personal": [], "knowledge": []}
        for row in self.store.db.execute(
            "SELECT v.version_id,d.doc_kind FROM effective_bindings b "
            "JOIN document_versions v ON b.document_version_id=v.version_id "
            "JOIN documents d USING(document_id) WHERE b.package_version_id=?",
            (package.version_id,),
        ):
            if row[1] in ("resume", "project"):
                groups["personal"].append(row[0])
            elif row[1] == "knowledge":
                groups["knowledge"].append(row[0])
        matrix = []
        questions = []
        requirements = _requirements(package.raw_jd)
        drafts = []
        if llm is not None:
            if not llm.status().configured:
                raise GenerationError("请先在设置中配置回答模型")
            if not package.raw_jd.strip():
                raise GenerationError("请先在基本资料中填写岗位 JD")
            drafts = await self._enhance(package, llm, versions)
            # AI 解析只展示本次生成的考点，不混入旧版规则产生的通用问题。
            # 只有和 JD 原文完全匹配的条目才沿用原分类，其他均明确标记为推断。
            original = dict(requirements)
            requirements = [
                (focus, original.get(focus, "inferred"))
                for focus in dict.fromkeys(focus for focus, _, _ in drafts)
            ]
            for focus, question, answer in drafts:
                questions.append(
                    m.PredictedQa(
                        qa_id=uuid4().hex,
                        category="scenario",
                        question=question,
                        intent=focus,
                        reference_answer="【练习草稿，非本人事实】" + answer,
                        mastered=False,
                    )
                )
        for requirement, category in requirements:
            hits = []
            for ids in groups.values():
                hits.extend(
                    await self.retriever.search(
                        requirement,
                        ids,
                        package_version_id=package.version_id,
                        local_only=True,
                    )
                )
            row = _assess(requirement, category, package.project_cards, hits)
            # 把模型的追问展示在对应考点，而证据与缺口依旧只由当前授权资料判定。
            follow_ups = [q for focus, q, _ in drafts if focus == requirement]
            if follow_ups:
                row.follow_ups = list(dict.fromkeys(follow_ups))
            matrix.append(row)
            if follow_ups:
                continue
            questions.append(
                m.PredictedQa(
                    qa_id=uuid4().hex,
                    category="project"
                    if row.judgment == "direct"
                    else "principle",
                    question=row.follow_ups[0],
                    intent=requirement,
                    reference_answer=row.action_advice
                    + "【本人操作、验证结果待补】",
                    mastered=False,
                )
            )
        if set(versions) != set(self.store.scope(package.version_id)):
            raise m.CommandError(
                m.ErrorCode.CONFLICT, "资料授权已变化，请重新分析"
            )
        # 仅更新包内的训练草稿，绝不调用文档摄取或写入本人项目卡。
        saved = self.save(
            m.PackageDraft(
                matrix=matrix,
                predicted_questions=_merge_practice(package.predicted_questions, questions),
                document_version_ids=versions,
            ),
            package_id,
            package.version_id,
        )
        # 旧版仅本地调用仍保留原结构。AI 失败会在写入版本前退出。
        return saved, bool(drafts)
