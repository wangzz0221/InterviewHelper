"""M3 管理路由。复用应用级认证；敏感请求不走命令回执，校验失败不回显请求体。"""

from typing import TypeVar

from fastapi import FastAPI, Request
from pydantic import Field, ValidationError

from shida_core import models as m
from shida_core.packages.extractor import PackageExtractRequest, extract_package
from shida_core.prompts import layers
from shida_core.providers.registry import Capability
from shida_core.providers.openai_llm import GenerationError, LlmConfig
from shida_core.providers.secrets import ApiKey
from shida_core.rag.embeddings import EmbeddingConfig
from shida_core.rag.organizer import OrganizeRequest
from shida_core.rag.parsers import ImportDocument
from shida_core.sessions.coordinator import SessionCoordinator
from shida_core.storage.history import delete_sessions

T = TypeVar("T", bound=m.WireModel)


class SelfIntro(m.WireModel):
    """仅沿用传输层请求体保护，不套用问题或限时专稿的长度约束。"""

    self_intro: str


class AnswerRulesUpdate(m.WireModel):
    """用户自定义默认回答规则；reset 为真或 rules 为空时恢复系统默认。"""

    rules: str | None = Field(default=None, max_length=4000)
    reset: bool = False


class DeleteHistory(m.WireModel):
    """只接受具体会话号，不接受筛选条件、通配符或隐含的全部删除。"""

    session_ids: list[m.Identifier] = Field(min_length=1)


class CatalogConnection(m.WireModel):
    """空对象查询生效服务。新连接的地址和一次性密钥必须成对出现。"""

    base_url: str | None = None
    api_key: ApiKey | None = Field(default=None, repr=False, exclude=True)


class Analyze(m.WireModel):
    """云端增强必须由本次请求显式开启。"""

    use_llm: bool = False
    # 老调用者会把分析结果原样提交为完整版本，不能给它们增加只读的临时字段。
    include_source: bool = False


class Preview(m.WireModel):
    """预览不检索、不请求模型、不把单次指令写入配置。"""

    package_id: m.Identifier | None = None
    session_id: m.Identifier | None = None
    one_shot_instruction: str = ""
    package_prompt: str | None = None
    layers: m.PromptLayers | None = None


class Consent(m.WireModel):
    """逐文档显式授权，开关本身不会提交重建。"""

    cloud_consent: bool


class RebuildPreview(m.WireModel):
    """空请求默认增量重建。"""

    force: bool = False


class Rebuild(RebuildPreview):
    """仅本地重建允许不提供确认标识。"""

    preview_id: m.Identifier | None = None


class Search(m.WireModel):
    """包和会话只能进一步缩小显式范围，不能覆盖其授权上限。"""

    query: m.Text
    package_id: m.Identifier | None = None
    session_id: m.Identifier | None = None
    document_version_ids: list[m.Identifier] | None = None
    limit: int = Field(default=5, ge=3, le=5)


async def _body(request: Request, model: type[T]) -> T:
    """显式解析以避免 FastAPI 默认 422 响应泄露密钥和文档。"""
    try:
        data = await request.body()
        return model.model_validate_json(
            data or b"{}", strict=True, by_alias=True, by_name=False
        )
    except ValidationError:
        raise m.CommandError(
            m.ErrorCode.INVALID_ARGUMENT, "管理参数无效", 400
        ) from None


def mount_management(app: FastAPI) -> None:
    """所有请求在服务所属事件循环上使用同一协调器。"""

    def core() -> SessionCoordinator:
        """延迟到生命周期启动后再访问单写者。"""
        return app.state.core

    @app.get("/v1/profile/self-intro")
    async def get_self_intro() -> dict[str, str]:
        """读取全局自我介绍，不包含任何包专属稿。"""
        return {"selfIntro": core().store.self_intro()}

    @app.put("/v1/profile/self-intro")
    async def save_self_intro(request: Request) -> dict[str, str]:
        """允许保存空串以清除全局稿。"""
        data = await _body(request, SelfIntro)
        core().store.set_self_intro(data.self_intro)
        return {"selfIntro": data.self_intro}

    def _answer_rules_payload() -> dict[str, object]:
        """返回当前生效规则、系统默认原文及是否处于默认状态。"""
        custom = core().store.answer_rules()
        return {
            "rules": custom if custom is not None else layers.DEFAULT_ANSWER_RULES,
            "defaultRules": layers.DEFAULT_ANSWER_RULES,
            "isDefault": custom is None,
        }

    @app.get("/v1/profile/answer-rules")
    async def get_answer_rules() -> dict[str, object]:
        """读取可编辑默认回答规则，不暴露固定安全护栏修改入口。"""
        return _answer_rules_payload()

    @app.put("/v1/profile/answer-rules")
    async def save_answer_rules(request: Request) -> dict[str, object]:
        """保存用户自定义默认回答规则，或按 reset 恢复系统默认。"""
        data = await _body(request, AnswerRulesUpdate)
        target = None if data.reset or data.rules is None else data.rules
        core().store.set_answer_rules(target)
        return _answer_rules_payload()

    @app.post("/v1/history/delete")
    async def delete_history(request: Request) -> dict:
        """返回实际删除的去重数量，不向桌面回传已删除正文。"""
        data = await _body(request, DeleteHistory)
        return {"deleted": delete_sessions(core().store, data.session_ids)}

    @app.get("/v1/providers/llm")
    async def llm_status() -> dict:
        """只暴露生成服务独立槽位的脱敏配置。"""
        return core().providers.model(Capability.CHAT).status().wire()

    @app.put("/v1/providers/llm")
    async def configure_llm(request: Request) -> dict:
        """不复用语音或向量密钥，失败不改变现有配置。"""
        config = await _body(request, LlmConfig)
        await core().providers.configure(Capability.CHAT, config)
        return await llm_status()

    @app.post("/v1/providers/llm/models")
    async def list_llm_models(request: Request) -> list[str]:
        """使用临时连接发现型号，不切换正在答题的模型或写入配置。"""
        draft = await _body(request, CatalogConnection)
        provider = core().providers.model(Capability.CHAT)
        if draft.model_fields_set:
            if not draft.base_url or not draft.api_key:
                raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, "请填写服务地址和密钥", 400)
            temporary = provider.configured(LlmConfig(
                preset="custom", base_url=draft.base_url, api_key=draft.api_key, model="catalog",
            ))
            try:
                models = await temporary.list_models()
            finally:
                await temporary.aclose()
        else:
            models = await provider.list_models()
        return models if provider is core().providers.model(Capability.CHAT) else []

    @app.post("/v1/providers/llm/probe")
    async def probe_llm() -> dict:
        """探测不接收用户问题，只返回固定分类。"""
        try:
            await core().providers.model(Capability.CHAT).probe()
        except GenerationError as exc:
            return {"ok": False, "message": str(exc)}
        return {"ok": True, "message": "回答服务可用"}

    @app.get("/v1/providers/vision")
    async def vision_status() -> dict:
        """只展示视觉槽配置，不探测、不发送图像。"""
        return core().providers.model(Capability.VISION).status().wire()

    @app.put("/v1/providers/vision")
    async def configure_vision(request: Request) -> dict:
        """视觉凭据独立校验，不能回退到回答服务。"""
        config = await _body(request, LlmConfig)
        await core().providers.configure(Capability.VISION, config)
        return await vision_status()

    @app.post("/v1/providers/vision/probe")
    async def probe_vision() -> dict:
        """只返回固定错误分类，不回显图像或供应商响应。"""
        vision = core().providers.model(Capability.VISION)
        if not vision.status().configured:
            return m.VisionProbe(ok=False, message="请先配置视觉模型").wire()
        try:
            await vision.probe_vision()
        except GenerationError as exc:
            return m.VisionProbe(ok=False, message=str(exc)).wire()
        return m.VisionProbe(ok=True, message="视觉模型已接受图文请求").wire()

    @app.get("/v1/prompts")
    async def prompts() -> dict:
        """读取持久偏好，不包含本次或岗位覆盖项。"""
        return layers.read_layers(core().store.db).wire()

    @app.put("/v1/prompts")
    async def set_prompts(request: Request) -> dict:
        """只更新全局和场景偏好。"""
        value = await _body(request, m.PromptLayers)
        with core().store.transaction() as db:
            layers.write_layers(db, value)
        return value.wire()

    @app.post("/v1/prompts/preview")
    async def preview_prompts(request: Request) -> dict:
        """与生成共用合并器，指定会话时始终以冻结版本为准。"""
        data = await _body(request, Preview)
        service = core()
        package = None
        if data.session_id:
            info = service.store.info(data.session_id)
            package = service.packages.frozen(info.package_version_id)
        elif data.package_id:
            package = service.packages.get(data.package_id)
        prompt = data.package_prompt
        if prompt is None:
            prompt = package.package_prompt if package else ""
        return layers.merge(
            data.layers or layers.read_layers(service.store.db),
            prompt,
            data.one_shot_instruction,
        )

    @app.get("/v1/providers/embedding")
    async def provider() -> dict:
        """仅公开脱敏状态。"""
        return core().providers.index.status().wire()

    @app.put("/v1/providers/embedding")
    async def configure(request: Request) -> dict:
        """配置和外发授权相互独立。"""
        await core().providers.index.configure_async(await _body(request, EmbeddingConfig))
        return await provider()

    @app.get("/v1/providers/embedding/download")
    async def download_progress() -> dict:
        """查询不触发下载。"""
        return core().library.downloader.progress.wire()

    @app.post("/v1/providers/embedding/download")
    async def download_model() -> dict:
        """清单由服务端锁定，不允许从 HTTP 指定下载目标或跳过校验。"""
        return core().library.downloader.start().wire()

    @app.post("/v1/providers/embedding/download/cancel")
    async def cancel_download() -> dict:
        """在任务停止且临时文件关闭后返回。"""
        return (await core().library.downloader.cancel()).wire()

    @app.get("/v1/library/documents")
    async def documents() -> list[dict]:
        """按入库时间列出资料。"""
        return [d.wire() for d in core().library.documents()]

    @app.post("/v1/library/documents")
    async def ingest(request: Request) -> dict:
        """只接受受控字节或粘贴文本。"""
        data = await _body(request, ImportDocument)
        service = core()
        if data.bind_package_id:
            service.packages.get(data.bind_package_id)
        doc = await service.library.ingest(data)
        if data.bind_package_id:
            # 解析期间包可能已更新，只向最新有效绑定追加，绝不复活已撤销版本。
            package = service.packages.get(data.bind_package_id)
            live = set(service.store.scope(package.version_id))
            ids = [v for v in package.document_version_ids if v in live]
            service.packages.save(
                m.PackageDraft(document_version_ids=[*ids, doc.version_id]),
                package.package_id, package.version_id,
            )
        return doc.wire()

    @app.get("/v1/library/documents/{document_id}")
    async def detail(document_id: str) -> dict:
        """返回当前摘要及有序块。"""
        return core().library.detail(document_id)

    @app.patch("/v1/library/documents/{document_id}/consent")
    async def consent(document_id: str, request: Request) -> dict:
        """撤销外发不删除本地资料。"""
        return (
            core()
            .library.consent(
                document_id, (await _body(request, Consent)).cloud_consent
            )
            .wire()
        )

    @app.post("/v1/library/documents/{document_id}/structure")
    async def organize(document_id: str, request: Request) -> dict:
        """仅此入口可主动启动标注；查询、查看和应用不触发云端整理。"""
        return core().library.organizer.start(document_id, await _body(request, OrganizeRequest))

    @app.post("/v1/library/documents/{document_id}/structure/{job_id}/{action}")
    async def structure_action(document_id: str, job_id: str, action: str) -> dict:
        """只允许对既有的文档票据执行固定操作。"""
        if action not in ("status", "apply", "cancel"):
            raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, "无效的整理操作", 400)
        return core().library.organizer.act(document_id, job_id, action)

    @app.post("/v1/library/documents/{document_id}/revoke")
    async def revoke(document_id: str) -> dict:
        """全局禁用当前资料。"""
        core().library.revoke(document_id)
        return core().library.get(document_id).wire()

    @app.delete("/v1/library/documents/{document_id}")
    async def delete_document(document_id: str) -> dict:
        """保留审计摘要，移除正文与无引用原件。"""
        core().library.revoke(document_id, delete=True)
        return {"deleted": True}

    @app.get("/v1/library/index/progress")
    async def index_progress() -> dict:
        """只读取当前进程最近一代的进度，不触发建库或模型请求。"""
        return core().library.index.progress.model_dump(by_alias=True)

    @app.post("/v1/library/index/preview")
    async def preview(request: Request) -> dict:
        """确认之前展示实际外发范围。"""
        options = await _body(request, RebuildPreview)
        return core().library.preview_rebuild(force=options.force)

    @app.post("/v1/library/index/rebuild")
    async def rebuild(request: Request) -> dict:
        """异步受理，不阻塞全文查询。"""
        options = await _body(request, Rebuild)
        generation = core().library.index.rebuild_index(
            options.preview_id, force=options.force
        )
        return {"generationId": generation}

    @app.post("/v1/library/index/cancel")
    async def cancel() -> dict:
        """保留可用旧代。"""
        core().library.index.cancel_rebuild()
        return await provider()

    @app.post("/v1/library/search")
    async def search(request: Request) -> list[dict]:
        """会话查询完全由服务端确定冻结版本，禁止空范围放宽为全库。"""
        data = await _body(request, Search)
        service = core()
        version = None
        ids = data.document_version_ids
        if data.session_id:
            info = service.store.info(data.session_id)
            if data.package_id and info.package_id != data.package_id:
                raise m.CommandError(
                    m.ErrorCode.INVALID_ARGUMENT, "会话与岗位包不匹配", 400
                )
            version = info.package_version_id
            allowed = service.store.session_scope(data.session_id)
            if ids is not None:
                requested = set(ids)
                allowed = [v for v in allowed if v in requested]
            ids = allowed
        elif data.package_id:
            version = service.packages.get(data.package_id).version_id
        if ids is None:
            ids = service.store.scope(version)
        items = await service.library.retriever.search(
            data.query,
            ids,
            package_version_id=version,
            limit=data.limit,
        )
        return [item.wire() for item in items]

    @app.get("/v1/packages")
    async def packages() -> list[dict]:
        """列出最新版本。"""
        return [p.wire() for p in core().packages.list_packages()]

    @app.post("/v1/packages")
    async def create(request: Request) -> dict:
        """新通用包默认全自动。"""
        return core().packages.save(await _body(request, m.PackageDraft)).wire()

    @app.post("/v1/packages/extract")
    async def extract(request: Request) -> dict:
        """仅返回预览，不生成持久化回执。"""
        draft = await extract_package(await _body(request, PackageExtractRequest), core().providers)
        return draft.wire()

    @app.get("/v1/packages/{package_id}")
    async def package(package_id: str) -> dict:
        """读取当前包。"""
        return core().packages.get(package_id).wire()

    @app.put("/v1/packages/{package_id}")
    async def update(package_id: str, request: Request) -> dict:
        """支持局部草稿和完整版本提交；完整提交须与当前版本匹配。"""
        try:
            draft = await _body(request, m.PackageDraft)
        except m.CommandError:
            full = await _body(request, m.InterviewPackage)
            if full.package_id != package_id:
                raise m.CommandError(
                    m.ErrorCode.INVALID_ARGUMENT, "面试包不匹配", 400
                )
            draft = m.PackageDraft(
                **full.model_dump(include=set(m.PackageDraft.model_fields))
            )
            return (
                core().packages.save(draft, package_id, full.version_id).wire()
            )
        return core().packages.save(draft, package_id).wire()

    @app.post("/v1/packages/{package_id}/duplicate")
    async def duplicate(package_id: str) -> dict:
        """复制出独立的版本链。"""
        return core().packages.duplicate(package_id).wire()

    @app.delete("/v1/packages/{package_id}")
    async def delete_package(package_id: str) -> dict:
        """删除岗位而不删除资料。"""
        core().packages.delete(package_id)
        return {"deleted": True}

    @app.post("/v1/packages/{package_id}/analyze")
    async def analyze(package_id: str, request: Request) -> dict:
        """默认只执行本地分析，明确授权时才使用当前生成服务。"""
        data = await _body(request, Analyze)
        service = core()
        try:
            package, enhanced = await service.packages.analyze_package(
                package_id, service.providers.model(Capability.CHAT) if data.use_llm else None
            )
        except GenerationError as exc:
            # 仅透传适配器和解析器定义的安全文案，不返回供应商正文或请求体。
            if data.include_source:
                return {"analysisSource": "failed", "analysisError": str(exc)}
            raise m.CommandError(m.ErrorCode.INVALID_ARGUMENT, str(exc), 400) from None
        result = package.wire()
        if data.include_source:
            result["analysisSource"] = "ai" if enhanced else "local"
        return result
