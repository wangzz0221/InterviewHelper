"""跨进程协议模型；由这些模型生成共享 JSON Schema，禁止静默忽略未知参数。"""

from enum import StrEnum
from unicodedata import category
from typing import Annotated, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel, StringConstraints
from pydantic import field_validator
from pydantic.alias_generators import to_camel

PROTOCOL_VERSION: Final = "1.0"
SCHEMA_VERSION: Final = 6
CAPABILITIES = [
    "visualSubmissions",
    "manualQuestions",
    "mockStream",
    "eventReplay",
    "dualTrackAsr",
    "interviewPackages",
    "hybridRag",
    "streamingLlm",
    "promptLayers",
    "questionDetection",
    "triggerModes",
    "realtimeTranslation",
]
TrackSource = Literal["system", "mic"]
TrackStatus = Literal[
    "idle", "starting", "running", "reconnecting", "stopped", "error"
]
Identifier = Annotated[str, StringConstraints(pattern=r"^\S{1,128}$")]
Text = Annotated[
    str, StringConstraints(min_length=1, max_length=32768, pattern=r"\S")
]
SessionStatus = Literal["active", "ended", "stopped", "interrupted"]


class ErrorCode(StrEnum):
    """固定错误类别，不把底层异常作为协议的一部分。"""

    OK = "OK"
    INVALID_ARGUMENT = "INVALID_ARGUMENT"
    UNAUTHORIZED = "UNAUTHORIZED"
    CONFLICT = "CONFLICT"
    MANUAL_BUSY = "MANUAL_BUSY"
    NOT_FOUND = "NOT_FOUND"
    SESSION_NOT_ACTIVE = "SESSION_NOT_ACTIVE"
    TASK_CANCELLED = "TASK_CANCELLED"
    PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE"
    INTERNAL_ERROR = "INTERNAL_ERROR"


class TerminalStatus(StrEnum):
    """终态之间没有合法转换。"""

    COMPLETED = "completed"
    CANCELLED = "cancelled"
    TIMEOUT = "timeout"
    SUPERSEDED = "superseded"
    TRUNCATED = "truncated"
    FAILED = "failed"
    INTERRUPTED = "interrupted"


class ContentFormat(StrEnum):
    """原文格式提示，不代表内容可信。"""

    MARKDOWN = "markdown"
    HTML = "html"
    MIXED = "mixed"
    TEXT = "text"
    AUTO = "auto"


class WireModel(BaseModel):
    """内部用下划线，线上只收发小驼峰字段。"""

    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        extra="forbid",
        allow_inf_nan=False,
    )

    def wire(self) -> dict:
        """输出可直接持久化或传输的 JSON 对象。"""
        return self.model_dump(mode="json", by_alias=True, exclude_none=True)


class RuntimeInfo(WireModel):
    """握手后的运行时自检，不含端口凭据。"""

    protocol_version: Literal["1.0"] = PROTOCOL_VERSION
    service_epoch: str
    schema_version: Literal[6] = SCHEMA_VERSION
    status: Literal["ready"] = "ready"
    capabilities: list[str] = Field(default_factory=lambda: CAPABILITIES.copy())


class AudioDevice(WireModel):
    """只暴露设备索引和采集格式，不暴露系统路径。"""

    device_id: str
    name: str
    kind: Literal["input", "loopback"]
    is_default: bool
    sample_rate: int = Field(gt=0)
    channels: int = Field(gt=0)


class AudioDevices(WireModel):
    """没有可用设备时附带可展示的原因。"""

    devices: list[AudioDevice]
    message: str | None = None


class AsrProviderStatus(WireModel):
    """可展示的配置状态，永远不含明文凭据。"""

    configured: bool
    masked_key: str | None = None
    endpoint: str
    model: str
    silence_duration_ms: int = Field(default=800, ge=200, le=3000)


class TrackLevel(WireModel):
    """同一代次的电平可以直接覆盖。"""

    source: TrackSource
    track_epoch: int = Field(ge=0)
    level: float = Field(ge=0, le=1)


class TrackState(TrackLevel):
    """当前音轨的生命周期和缺口提示。"""

    status: TrackStatus
    device_id: str | None = None
    device_name: str | None = None
    gap_reason: str | None = None
    error_message: str | None = None


class TranscriptSegment(WireModel):
    """时间戳相对于本场起点，临时句修订号为零。"""

    segment_id: str
    session_id: str
    source: TrackSource
    track_epoch: int
    item_id: str
    revision: int = Field(ge=0)
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=0)
    text: str
    is_final: bool
    occurred_at: str


TriggerMode = Literal["auto", "semi", "manual"]
QuestionKind = Literal[
    "intro",
    "project",
    "principle",
    "system_design",
    "behavioral",
    "coding",
    "followup",
    "general",
]
DocKind = Literal["resume", "project", "jd", "knowledge", "qa"]
ParseStatus = Literal[
    "fts_ready", "needs_review", "indexing", "hybrid_ready", "revoked", "failed"
]
RetrievalMode = Literal["fts_only", "local_hybrid", "cloud_hybrid"]
LlmPreset = Literal["deepseek", "qwen", "kimi", "glm", "openai", "custom"]
# 两端均按 Unicode 码点计数，只允许可见文字、标点、符号和普通空格。
ServiceName = Annotated[
    str, StringConstraints(min_length=1, max_length=40, pattern=r"^[\p{L}\p{M}\p{N}\p{P}\p{S} ]+$")
]
Language = Literal["zh-CN", "en-US"]


class DocumentSummary(WireModel):
    """仅公开文件名与解析统计，受管原件路径不进入契约。"""

    document_id: str
    version_id: str
    title: str
    file_name: str
    doc_kind: DocKind
    char_count: int
    chunk_count: int
    parse_status: ParseStatus
    parse_warning: str | None = None
    cloud_consent: bool
    created_at: str
    updated_at: str
    structure_revision: int = 0
    structure_mode: Literal["legacy", "local", "ai"] = "legacy"
    point_count: int = 0
    question_count: int = 0


class ReadingNode(WireModel):
    """显示文本从提取正文的原始区间读取，绝不采用模型生成的文字。"""

    kind: Literal["heading", "question", "paragraph", "code", "table"]
    level: int
    start: int
    end: int
    page_number: int | None = None
    text: str
    parent: int | None = None
    markdown: str | None = None


class ReadingView(WireModel):
    """原文和目录的只读投影，结构校验由 Core 完成。"""

    source: str
    digest: str
    nodes: list[ReadingNode]
    mode: Literal["local", "ai"]
    revision: int


class StructureJob(WireModel):
    """长文分批整理与本地编码在后台执行，查询状态不会重复发送。"""

    job_id: str
    document_id: str
    status: Literal["working", "preview", "applying", "done", "failed", "cancelled"]
    completed: int = 0
    total: int = 0
    view: ReadingView | None = None
    message: str = ""


class DocumentChunk(WireModel):
    """字符区间为解析文本中的左闭右开区间，页号从一开始。"""

    chunk_id: str
    version_id: str
    ordinal: int
    title_path: str
    page_number: int | None = None
    text: str
    char_start: int
    char_end: int


class Citation(WireModel):
    """保存证据原貌，撤销标志在读出时按实时权限计算。"""

    citation_index: int
    chunk_id: str
    document_id: str
    version_id: str
    document_title: str
    doc_kind: DocKind
    title_path: str
    page_number: int | None = None
    snippet: str
    channel: Literal["fts", "vector", "hybrid"]
    score: float
    conflict_note: str | None = None
    revoked: bool = False

    def model_post_init(self, __context: object) -> None:
        """快照、回放和终态复用此投影，已失效的引文不再把原文交给界面。"""
        if self.revoked:
            self.redact()

    def redact(self) -> None:
        """保留引文序号与来源标识，清除可能含受限文本的派生字段。"""
        self.revoked = True
        self.snippet = ""
        self.title_path = ""
        self.conflict_note = None
        self.document_title = "已撤销资料"


class QuestionCandidate(WireModel):
    """候选和正式题目分离，只有确认才占用问题编号。"""

    candidate_id: str
    session_id: str
    text: Text
    kind: QuestionKind
    segment_ids: list[str]
    parent_question_id: str | None = None
    status: Literal["pending", "confirmed", "dismissed", "superseded"]
    evidence_preview: list[Citation]
    created_at: str


class ModelDownloadStatus(WireModel):
    """进度只公开文件名和固定消息，不透出路径、签名 URL 或网络异常。"""

    state: Literal["idle", "downloading", "completed", "failed", "cancelled"] = "idle"
    downloaded_bytes: int = 0
    total_bytes: int = 0
    current_file: str = ""
    message: str = ""


class EmbeddingProviderStatus(WireModel):
    """已配置不代表已有同一向量空间的可用索引。"""

    mode: Literal["local", "cloud"]
    active_retrieval_mode: RetrievalMode
    local_model_dir: str
    local_model_ready: bool
    local_status_message: str
    cloud_configured: bool
    cloud_endpoint: str
    cloud_model: str
    masked_key: str | None = None
    index_generation_id: str | None = None
    indexed_chunk_count: int
    pending_chunk_count: int


class ProjectCard(WireModel):
    """团队贡献不能直接记作个人职责。"""

    card_id: Identifier
    name: Text
    period: str = ""
    background: str = ""
    team_work: str = ""
    my_role: str = ""
    challenges: str = ""
    actions: str = ""
    verified_metrics: str = ""
    failed_cases: str = ""


class SelfIntroDrafts(WireModel):
    """三种时长分别保存，不从其他稿件推断事实。"""

    sec30: str = ""
    sec60: str = ""
    sec90: str = ""


class MatrixRow(WireModel):
    """要求来源与履历证据强度分别判断。"""

    requirement: str
    category: Literal["explicit", "bonus", "inferred"]
    evidence_summary: str
    judgment: Literal["direct", "partial", "knowledge_only", "gap"]
    follow_ups: list[str]
    action_advice: str


class PredictedQa(WireModel):
    """预测题是练习草稿，不是个人事实。"""

    qa_id: str
    category: Literal[
        "project", "principle", "scenario", "behavioral", "reverse"
    ]
    question: str
    intent: str
    reference_answer: str
    mastered: bool


class HotwordRule(WireModel):
    """保留原错词，禁止空串替换。"""

    wrong_term: Text
    right_term: Text
    local_only: bool = True


class GlossaryTerm(WireModel):
    """术语和备注均为单行数据，清理后再执行长度校验。"""

    term: str = Field(min_length=1, max_length=64)
    note: str = Field(default="", max_length=128)

    @field_validator("term", "note", mode="before")
    @classmethod
    def clean(cls, value: object) -> object:
        """移除控制字符及 Unicode 换行符，避免改变提示词结构。"""
        if not isinstance(value, str):
            return value
        return "".join(
            c for c in value if category(c) not in {"Cc", "Cf", "Cs", "Zl", "Zp"}
        ).strip()


class PackageDraft(WireModel):
    """可编辑内容，标识和修订号由单写者分配。"""

    name: Text = "通用面试"
    company: str = ""
    role: str = ""
    level: str = ""
    raw_jd: str = ""
    jd_summary: str = Field(default="", max_length=2000)
    glossary: list[GlossaryTerm] = Field(default_factory=list, max_length=120)
    default_trigger_mode: TriggerMode = "auto"
    code_language: str = ""
    document_version_ids: list[Identifier] = Field(default_factory=list)
    project_cards: list[ProjectCard] = Field(default_factory=list)
    self_intro: SelfIntroDrafts = Field(default_factory=SelfIntroDrafts)
    matrix: list[MatrixRow] = Field(default_factory=list)
    predicted_questions: list[PredictedQa] = Field(default_factory=list)
    hotwords: list[HotwordRule] = Field(default_factory=list)
    package_prompt: str = ""

    @field_validator("glossary")
    @classmethod
    def unique_terms(cls, terms: list[GlossaryTerm]) -> list[GlossaryTerm]:
        """保存与冻结包读取共用首次出现的拼写和备注。"""
        unique: dict[str, GlossaryTerm] = {}
        for item in terms:
            unique.setdefault(item.term.casefold(), item)
        return list(unique.values())


class InterviewPackage(PackageDraft):
    """每个版本均为独立完整的冻结副本。"""

    package_id: str
    version_id: str
    revision: int
    updated_at: str


ThinkingMode = Literal["off", "low", "high", "max"]


class LlmProviderStatus(WireModel):
    """生成凭据与向量凭据彼此独立。"""

    configured: bool
    preset: LlmPreset
    custom_name: ServiceName | None = None
    base_url: str
    model: str
    masked_key: str | None = None
    translation_model: str | None = None
    thinking_mode: ThinkingMode = "off"


class PromptLayers(WireModel):
    """全局和场景偏好，不能覆盖资料授权。"""

    global_pref: str
    scenario_template: str
    output_language: Language
    short_summary_first: bool


class TranslationState(WireModel):
    """翻译仅作用于系统声，默认关闭。"""

    enabled: bool = False
    target_language: Language = "zh-CN"
    source: Literal["system"] = "system"


class SegmentTranslation(WireModel):
    """译文附属于原句，不创建新定稿。"""

    segment_id: str
    session_id: str
    target_language: str
    translated_text: str


class EmptyPayload(WireModel):
    """不接收附加参数的命令。"""


class SessionConfig(WireModel):
    """未指定模式时继承岗位包默认值。"""

    scenario: Identifier = "general"
    package_id: Identifier | None = None
    trigger_mode: TriggerMode | None = None
    ephemeral: bool | None = None
    use_all_documents: bool = False


class MockStream(WireModel):
    """省略分片时按格式生成示例，延迟作用于每一段。"""

    chunks: (
        list[Annotated[str, Field(min_length=1, max_length=4096)]] | None
    ) = Field(default=None, min_length=1, max_length=128)
    delay_ms: int = Field(default=100, strict=True, ge=0, le=60000)


class QuestionContext(WireModel):
    """单次指令不跨回答尝试继承。"""

    parent_question_id: Identifier | None = None
    one_shot_instruction: Text | None = None
    segment_ids: list[Identifier] | None = None


class AskPayload(QuestionContext):
    """省略 mock 时真实生成；显式对象走本地模拟，null 只登记任务。"""

    text: Text
    content_format: ContentFormat = ContentFormat.AUTO
    mock: MockStream | None = Field(default_factory=MockStream)


class EditPayload(AskPayload):
    """指定同场问题，创建新修订。"""

    question_id: Identifier


class VisionProbe(WireModel):
    """探测结果不携带请求、凭据或服务商原始响应。"""

    ok: bool
    message: str


class VisualImage(WireModel):
    """仅请求期可用的图像，不允许嵌入命令回执。"""

    mime_type: Literal["image/png", "image/jpeg"]
    data_base64: str = Field(repr=False, min_length=1)
    width: int = Field(gt=0)
    height: int = Field(gt=0)


class VisualSubmission(WireModel):
    """一次提交一题，批次标识独立于网络请求标识。"""

    command_id: Identifier
    session_id: Identifier
    batch_id: Identifier
    grant_version: int = Field(default=0, ge=0)
    note: str = Field(default="", max_length=2000)
    code_language_override: str = Field(default="", max_length=64)
    replace_running_manual: bool = False
    images: list[VisualImage] = Field(min_length=1, max_length=4, repr=False)


class RetryPayload(QuestionContext):
    """重答默认沿用当前修订最近一次的格式。"""

    question_id: Identifier
    code_language: str | None = Field(default=None, max_length=64)
    content_format: ContentFormat | None = None
    mock: MockStream | None = Field(default_factory=MockStream)


class CancelPayload(WireModel):
    """取消精确定位任务，不以当前展示的问题推测。"""

    task_id: Identifier


class CommandBase(WireModel):
    """命令去重键。"""

    command_id: Identifier


class SetupCommand(CommandBase):
    """预检及启动不接受已有会话标识。"""

    type: Literal["Session.Preflight", "Session.Start"]
    payload: SessionConfig


class SessionCommand(CommandBase):
    """编辑和重答校验题目修订号，其他命令校验会话提交游标。"""

    session_id: Identifier
    expected_version: int | None = Field(default=None, strict=True, ge=0)


class StopCommand(SessionCommand):
    """正常结束或紧急停止。"""

    type: Literal["Session.End", "Session.EmergencyStop"]
    payload: EmptyPayload


class AskCommand(SessionCommand):
    """新增手动问题。"""

    type: Literal["Question.Ask"]
    payload: AskPayload


class EditCommand(SessionCommand):
    """修订当前题目。"""

    type: Literal["Question.Edit"]
    payload: EditPayload


class RetryCommand(SessionCommand):
    """在原修订下追加回答尝试。"""

    type: Literal["Answer.Retry"]
    payload: RetryPayload


class CancelCommand(SessionCommand):
    """取消指定任务。"""

    type: Literal["Answer.Cancel"]
    payload: CancelPayload


class TrackStartPayload(WireModel):
    """模拟模式仅替换采集源，不绕过识别协议。"""

    source: TrackSource
    device_id: Identifier | None = None
    mock_mode: bool = False


class TrackStopPayload(WireModel):
    """区分用户主动停止和设备丢失。"""

    source: TrackSource
    reason: Literal["user", "device_lost"] = "user"


class TranscriptionPayload(WireModel):
    """本人转写开关不能作用于系统声。"""

    source: Literal["mic"]
    enabled: bool
    device_id: Identifier | None = None


class CorrectPayload(WireModel):
    """以定稿修订号作乐观并发控制。"""

    segment_id: Identifier
    expected_revision: int = Field(ge=1, strict=True)
    text: Text


class TrackStartCommand(SessionCommand):
    """仅开启指定轨。"""

    type: Literal["Track.Start"]
    payload: TrackStartPayload


class TrackStopCommand(SessionCommand):
    """停止指定轨。"""

    type: Literal["Track.Stop"]
    payload: TrackStopPayload


class TranscriptionCommand(SessionCommand):
    """切换本人转写。"""

    type: Literal["Track.SetTranscription"]
    payload: TranscriptionPayload


class CorrectCommand(SessionCommand):
    """修订本场定稿。"""

    type: Literal["Transcript.Correct"]
    payload: CorrectPayload


class ModePayload(WireModel):
    """指定新的问答触发方式。"""

    trigger_mode: TriggerMode


class DismissPayload(WireModel):
    """仅允许操作本场待处理候选。"""

    candidate_id: Identifier


class ConfirmPayload(DismissPayload):
    """允许确认前修订候选文本。"""

    edited_text: Text | None = None
    one_shot_instruction: Text | None = None


class TranslationPayload(WireModel):
    """未指定语言时保留原目标语言。"""

    enabled: bool
    target_language: Language | None = None


GrantCapability = Literal["vision_cloud", "semantic_judge_cloud"]


class GrantPayload(WireModel):
    """云能力必须按场次、用途分别授权。"""

    capability: GrantCapability
    enabled: bool


class GrantCommand(SessionCommand):
    """当前代次内授予或撤销权限。"""

    type: Literal["Session.SetGrant"]
    payload: GrantPayload


class GrantResult(WireModel):
    """版本只用于外发前复核，不是可跨代次复用的凭据。"""

    capability: GrantCapability
    grant_version: int
    active: bool


class ModeCommand(SessionCommand):
    """切换问答模式。"""

    type: Literal["Session.SetMode"]
    payload: ModePayload


class ConfirmCommand(SessionCommand):
    """确认候选。"""

    type: Literal["Question.Confirm"]
    payload: ConfirmPayload


class DismissCommand(SessionCommand):
    """忽略候选。"""

    type: Literal["Question.Dismiss"]
    payload: DismissPayload


class TranslationCommand(SessionCommand):
    """更新翻译开关。"""

    type: Literal["Translation.SetEnabled"]
    payload: TranslationPayload


Command = Annotated[
    GrantCommand
    | ModeCommand
    | ConfirmCommand
    | DismissCommand
    | TranslationCommand
    | SetupCommand
    | StopCommand
    | AskCommand
    | EditCommand
    | RetryCommand
    | CancelCommand
    | TrackStartCommand
    | TrackStopCommand
    | TranscriptionCommand
    | CorrectCommand,
    Field(discriminator="type"),
]


class CommandEnvelope(RootModel[Command]):
    """只允许类型与载荷匹配的命令。"""


class TaskInfo(WireModel):
    """回答流、终态和快照共享同一套版本坐标。"""

    question_id: str
    question_version_id: str
    question_revision: int
    answer_version_id: str
    task_id: str
    attempt: int
    delta_seq: int
    content_format: ContentFormat
    status: Literal["running"] | TerminalStatus
    citations: list[Citation] = Field(default_factory=list)
    error_message: str | None = None
    prompt_snapshot: dict[str, str] | None = None


class Answer(TaskInfo):
    """快照保留完整原文而非渲染结果。"""

    source_text: str
    code_language: str = ""
    language_source: Literal["", "problem", "oneshot", "package", "default"] = ""


class QuestionVersion(WireModel):
    """同一修订下按尝试号排序。"""

    question_version_id: str
    question_revision: int
    text: str
    extracted_stem: str = ""
    answers: list[Answer]


class Question(WireModel):
    """问题计数只以问题标识为准。"""

    question_id: str
    source_kind: Literal["text", "visual"] = "text"
    versions: list[QuestionVersion]
    parent_question_id: str | None = None
    kind: QuestionKind | None = None
    trigger_source: Literal["manual", "auto", "candidate"] | None = None


class SessionInfo(WireModel):
    """历史列表和快照的公共会话头。"""

    session_id: str
    scenario: str
    status: SessionStatus
    started_at: str
    ended_at: str | None = None
    committed_seq: int
    question_count: int
    package_id: str | None = None
    package_version_id: str | None = None
    package_name: str | None = None
    use_all_documents: bool = False
    trigger_mode: TriggerMode = "auto"


class Snapshot(SessionInfo):
    """游标和问题树来自同一读取事务。"""

    service_epoch: str
    questions: list[Question]
    tracks: list[TrackState]
    segments: list[TranscriptSegment]
    translation: TranslationState = Field(default_factory=TranslationState)
    translations: dict[str, str] = Field(default_factory=dict)
    grants: list[GrantResult] = Field(default_factory=list)
    candidates: list[QuestionCandidate] = Field(default_factory=list)


class Preflight(WireModel):
    """预检不创建会话。"""

    capabilities: list[str]
    blockers: list[str]
    warnings: list[str]


class CommandReceipt(WireModel):
    """仅受理成功才保存回执；回放不重新计算结果。"""

    command_id: str
    code: Literal["OK"] = "OK"
    session_id: str | None = None
    committed_seq: int | None = None
    result: (
        Preflight
        | Snapshot
        | SessionInfo
        | TaskInfo
        | TrackState
        | TranscriptSegment
        | GrantResult
        | ModePayload
        | TranslationState
        | QuestionCandidate
    )


class ErrorResponse(WireModel):
    """失败只携带可公开的错误描述。"""

    code: ErrorCode
    message: str
    retryable: bool = False
    command_id: str | None = None


class DeltaPayload(TaskInfo):
    """增量只携带该片原文和写入后的片号。"""

    delta: str
    from_seq: int = Field(ge=1)


class SnapshotRequired(WireModel):
    """当前连接不能继续拼接的原因。"""

    reason: Literal["gap", "epochChanged"]


class EventBase(WireModel):
    """事件公共头，不把连接级提示误作已提交事件。"""

    schema_version: Literal[6] = SCHEMA_VERSION
    service_epoch: str
    event_id: str
    session_id: str
    occurred_at: str


class SessionEvent(EventBase):
    """会话生命周期事件不重复携带整场内容。"""

    committed_seq: int
    type: Literal[
        "Session.Started",
        "Session.Ended",
        "Session.EmergencyStopped",
        "Session.Interrupted",
    ]
    payload: EmptyPayload


class TaskEvent(EventBase):
    """问题与任务事件必须包含完整版本坐标。"""

    committed_seq: int
    type: Literal[
        "Question.Asked", "Question.Edited", "Answer.Retried", "Answer.Finished"
    ]
    payload: TaskInfo


class DeltaEvent(EventBase):
    """临时增量不占用持久游标。"""

    type: Literal["Answer.Delta"]
    payload: DeltaPayload


class LegacyDeltaEvent(DeltaEvent):
    """仅旧库回放保留原始提交游标，读取时补齐起始片号。"""

    committed_seq: int


class SnapshotNotice(EventBase):
    """重取提示不能携带可推进的提交序号。"""

    type: Literal["Snapshot.Required"]
    payload: SnapshotRequired


class TrackEvent(EventBase):
    """音轨状态随区间事务持久化。"""

    committed_seq: int
    type: Literal["Track.StateChanged"]
    payload: TrackState


class SegmentEvent(EventBase):
    """仅定稿和修订推进游标。"""

    committed_seq: int
    type: Literal["Transcript.Finalized", "Transcript.Corrected"]
    payload: TranscriptSegment


class PartialEvent(EventBase):
    """临时句不参与断线回放。"""

    type: Literal["Transcript.Partial"]
    payload: TranscriptSegment


class LevelEvent(EventBase):
    """电平不写入持久事件流。"""

    type: Literal["Track.Level"]
    payload: TrackLevel


class ModeEvent(EventBase):
    """已提交的模式切换。"""

    committed_seq: int
    type: Literal["Session.ModeChanged"]
    payload: ModePayload


class CandidateEvent(EventBase):
    """候选状态可按游标回放。"""

    committed_seq: int
    type: Literal["Candidate.Updated"]
    payload: QuestionCandidate


class TranslationEvent(EventBase):
    """已提交的翻译开关和目标语言。"""

    committed_seq: int
    type: Literal["Translation.StateChanged"]
    payload: TranslationState


class TranslatedEvent(EventBase):
    """译文绑定原句标识。"""

    committed_seq: int
    type: Literal["Transcript.Translated"]
    payload: SegmentTranslation


Event = Annotated[
    ModeEvent
    | CandidateEvent
    | TranslationEvent
    | TranslatedEvent
    | SessionEvent
    | TaskEvent
    | DeltaEvent
    | SnapshotNotice
    | TrackEvent
    | SegmentEvent
    | PartialEvent
    | LevelEvent,
    Field(discriminator="type"),
]


class EventEnvelope(RootModel[Event]):
    """依据事件类型验证载荷和序号，不允许混用。"""

    def wire(self) -> dict:
        """根联合类型上不额外包装一层 root。"""
        return self.root.wire()


class CommandError(Exception):
    """可安全返回的业务错误，抛出时整个命令事务回滚。"""

    def __init__(
        self, code: ErrorCode, message: str, status: int = 409
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status = status
