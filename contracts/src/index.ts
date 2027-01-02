/** 拾答本地服务的线上类型。共享包不保存运行状态、密钥或网络连接。 */
export const PROTOCOL_VERSION = '1.0';
export const SCHEMA_VERSION = 6;

export type TriggerMode = 'auto' | 'semi' | 'manual';
export type QuestionKind = 'intro' | 'project' | 'principle' | 'system_design' |
  'behavioral' | 'coding' | 'followup' | 'general';
export type DocKind = 'resume' | 'project' | 'jd' | 'knowledge' | 'qa';
export type ParseStatus = 'fts_ready' | 'needs_review' | 'indexing' |
  'hybrid_ready' | 'revoked' | 'failed';
export type RetrievalMode = 'fts_only' | 'local_hybrid' | 'cloud_hybrid';
export type LlmPreset = 'deepseek' | 'qwen' | 'kimi' | 'glm' | 'openai' | 'custom';
export type Language = 'zh-CN' | 'en-US';

export interface DocumentSummary {
  structureRevision?: number;
  structureMode?: 'local'|'ai'|'legacy';
  pointCount?: number;
  questionCount?: number;
  documentId: string;
  versionId: string;
  title: string;
  fileName: string;
  docKind: DocKind;
  charCount: number;
  chunkCount: number;
  parseStatus: ParseStatus;
  parseWarning?: string;
  cloudConsent: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 阅读内容始终取自原文。位置按 Unicode 码点计数，前端无需自行切片。 */
export interface ReadingNode {
  kind: 'heading'|'question'|'paragraph'|'code'|'table';
  start: number;
  end: number;
  level: number;
  pageNumber?: number;
  parent?: number;
  text: string;
  /** 仅含通过正文比对的排版。旧资料没有此字段，引用仍使用 text。 */
  markdown?: string;
}
export interface ReadingView {
  source: string;
  digest: string;
  nodes: ReadingNode[];
  mode: 'local'|'ai';
  revision: number;
}
export interface StructureJob {
  documentId: string;
  jobId: string;
  status: 'working'|'preview'|'applying'|'done'|'cancelled'|'failed';
  view?: ReadingView;
  completed: number;
  total: number;
  message: string;
}

export interface DocumentChunk {
  chunkId: string;
  versionId: string;
  ordinal: number;
  titlePath: string;
  pageNumber?: number;
  text: string;
  charStart: number;
  charEnd: number;
}

/** 历史引用可追溯，但不能把旧授权当作新一轮的读权限。 */
export interface Citation {
  citationIndex: number;
  chunkId: string;
  documentId: string;
  versionId: string;
  documentTitle: string;
  docKind: DocKind;
  titlePath: string;
  pageNumber?: number;
  snippet: string;
  channel: 'fts' | 'vector' | 'hybrid';
  score: number;
  conflictNote?: string;
  revoked?: boolean;
}

export interface QuestionCandidate {
  candidateId: string;
  sessionId: string;
  text: string;
  kind: QuestionKind;
  segmentIds: string[];
  parentQuestionId?: string;
  status: 'pending' | 'confirmed' | 'dismissed' | 'superseded';
  evidencePreview: Citation[];
  createdAt: string;
}

/** 只传输白名单文件名，不携带本机路径或下载链接。 */
export interface ModelDownloadStatus {
  state: 'idle'|'downloading'|'completed'|'failed'|'cancelled';
  downloadedBytes: number;
  totalBytes: number;
  currentFile: string;
  message: string;
}

export interface EmbeddingProviderStatus {
  mode: 'local' | 'cloud';
  activeRetrievalMode: RetrievalMode;
  localModelDir: string;
  localModelReady: boolean;
  localStatusMessage: string;
  cloudConfigured: boolean;
  cloudEndpoint: string;
  cloudModel: string;
  maskedKey?: string;
  indexGenerationId?: string;
  indexedChunkCount: number;
  pendingChunkCount: number;
}

export interface ProjectCard {
  cardId: string;
  name: string;
  period: string;
  background: string;
  teamWork: string;
  myRole: string;
  challenges: string;
  actions: string;
  verifiedMetrics: string;
  failedCases: string;
}

export interface SelfIntroDrafts {
  sec30: string;
  sec60: string;
  sec90: string;
}

export interface MatrixRow {
  requirement: string;
  category: 'explicit' | 'bonus' | 'inferred';
  evidenceSummary: string;
  judgment: 'direct' | 'partial' | 'knowledge_only' | 'gap';
  followUps: string[];
  actionAdvice: string;
}

export interface PredictedQa {
  qaId: string;
  category: 'project' | 'principle' | 'scenario' | 'behavioral' | 'reverse';
  question: string;
  intent: string;
  referenceAnswer: string;
  mastered: boolean;
}

export interface HotwordRule {
  wrongTerm: string;
  rightTerm: string;
  localOnly: boolean;
}

export interface GlossaryTerm {
  term: string;
  note?: string;
}

export interface InterviewPackage {
  glossary?: GlossaryTerm[];
  jdSummary?: string;
  packageId: string;
  versionId: string;
  revision: number;
  name: string;
  company: string;
  role: string;
  level: string;
  rawJd: string;
  defaultTriggerMode: TriggerMode;
  codeLanguage: string;
  documentVersionIds: string[];
  projectCards: ProjectCard[];
  selfIntro: SelfIntroDrafts;
  matrix: MatrixRow[];
  predictedQuestions: PredictedQa[];
  hotwords: HotwordRule[];
  packagePrompt: string;
  updatedAt: string;
}

export interface LlmProviderStatus {
  configured: boolean;
  preset: LlmPreset;
  customName?: string;
  baseUrl: string;
  model: string;
  maskedKey?: string;
  translationModel?: string;
  thinkingMode?: 'off'|'low'|'high'|'max';
}

export interface PromptLayers {
  globalPref: string;
  scenarioTemplate: string;
  outputLanguage: Language;
  shortSummaryFirst: boolean;
}

export interface TranslationState {
  enabled: boolean;
  targetLanguage: Language;
  source: 'system';
}

export interface SegmentTranslation {
  segmentId: string;
  sessionId: string;
  targetLanguage: string;
  translatedText: string;
}

export type TrackSource = 'system' | 'mic';
export type TrackStatus = 'idle' | 'starting' | 'running' | 'reconnecting' |
  'stopped' | 'error';

export interface AudioDevice {
  deviceId: string;
  name: string;
  kind: 'input' | 'loopback';
  isDefault: boolean;
  sampleRate: number;
  channels: number;
}

export interface TrackState {
  source: TrackSource;
  status: TrackStatus;
  trackEpoch: number;
  deviceId?: string;
  deviceName?: string;
  level: number;
  gapReason?: string;
  errorMessage?: string;
}

export interface TranscriptSegment {
  segmentId: string;
  sessionId: string;
  source: TrackSource;
  trackEpoch: number;
  itemId: string;
  revision: number;
  startMs: number;
  endMs: number;
  text: string;
  isFinal: boolean;
  occurredAt: string;
}

export interface AsrProviderStatus {
  configured: boolean;
  maskedKey?: string;
  endpoint: string;
  model: string;
  /** 服务端判定一句结束所需的连续静音时长，默认 800 毫秒。 */
  silenceDurationMs: number;
}

export enum ErrorCode {
  OK = 'OK',
  INVALID_ARGUMENT = 'INVALID_ARGUMENT',
  UNAUTHORIZED = 'UNAUTHORIZED',
  CONFLICT = 'CONFLICT',
  MANUAL_BUSY = 'MANUAL_BUSY',
  NOT_FOUND = 'NOT_FOUND',
  SESSION_NOT_ACTIVE = 'SESSION_NOT_ACTIVE',
  TASK_CANCELLED = 'TASK_CANCELLED',
  PAYLOAD_TOO_LARGE = 'PAYLOAD_TOO_LARGE',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
}

export enum TerminalStatus {
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
  TIMEOUT = 'timeout',
  SUPERSEDED = 'superseded',
  TRUNCATED = 'truncated',
  FAILED = 'failed',
  INTERRUPTED = 'interrupted',
}

export enum ContentFormat {
  MARKDOWN = 'markdown',
  HTML = 'html',
  MIXED = 'mixed',
  TEXT = 'text',
  AUTO = 'auto',
}

export interface RuntimeInfo {
  protocolVersion: typeof PROTOCOL_VERSION;
  serviceEpoch: string;
  schemaVersion: typeof SCHEMA_VERSION;
  status: 'ready';
  capabilities: string[];
}

export interface SessionConfig {
  scenario?: string;
  packageId?: string;
  triggerMode?: TriggerMode;
  ephemeral?: boolean;
  /** 仅限无包自由练习，默认不读取任何资料。 */
  useAllDocuments?: boolean;
}

export interface MockStream {
  chunks?: string[] | null;
  delayMs?: number;
}

interface QuestionContext {
  parentQuestionId?: string;
  oneShotInstruction?: string;
  segmentIds?: string[];
}

export interface AskPayload extends QuestionContext {
  text: string;
  contentFormat?: `${ContentFormat}`;
  /** 省略时真实生成，显式对象走本地模拟，显式 null 时只登记任务。 */
  mock?: MockStream | null;
}

export interface EditPayload extends AskPayload {
  questionId: string;
}

export interface RetryPayload extends QuestionContext {
  codeLanguage?: string;
  questionId: string;
  contentFormat?: `${ContentFormat}` | null;
  mock?: MockStream | null;
}

export interface CancelPayload {
  taskId: string;
}

export type GrantCapability = 'vision_cloud' | 'semantic_judge_cloud';
export interface GrantResult {
  capability: GrantCapability;
  grantVersion: number;
  active: boolean;
}

export interface CommandPayloads {
  'Session.SetGrant': {capability: GrantCapability; enabled: boolean};
  'Session.SetMode': {triggerMode: TriggerMode};
  'Question.Confirm': {candidateId: string; editedText?: string; oneShotInstruction?: string};
  'Question.Dismiss': {candidateId: string};
  'Translation.SetEnabled': {enabled: boolean; targetLanguage?: Language};
  'Track.Start': {source: TrackSource; deviceId?: string; mockMode?: boolean};
  'Track.Stop': {source: TrackSource; reason?: 'user' | 'device_lost'};
  'Track.SetTranscription': {source: 'mic'; enabled: boolean; deviceId?: string};
  'Transcript.Correct': {segmentId: string; expectedRevision: number; text: string};
  'Session.Preflight': SessionConfig;
  'Session.Start': SessionConfig;
  'Session.End': Record<string, never>;
  'Session.EmergencyStop': Record<string, never>;
  'Question.Ask': AskPayload;
  'Question.Edit': EditPayload;
  'Answer.Retry': RetryPayload;
  'Answer.Cancel': CancelPayload;
}

export type CommandType = keyof CommandPayloads;
type SetupType = 'Session.Preflight' | 'Session.Start';

/** 类型、所属会话和载荷共同判别，不能将取消参数发给提问命令。 */
export type CommandEnvelope<T extends CommandType = CommandType> = {
  [K in T]: {
    commandId: string;
    type: K;
    payload: CommandPayloads[K];
  } & (K extends SetupType ? {sessionId?: never; expectedVersion?: never} : {
    sessionId: string;
    /** 编辑和重答使用题目修订号，其余使用场次提交号；紧停不受旧游标阻塞。 */
    expectedVersion?: number | null;
  });
}[T];

export interface TaskInfo {
  citations: Citation[];
  errorMessage?: string;
  promptSnapshot?: Record<string, string>;
  questionId: string;
  questionVersionId: string;
  questionRevision: number;
  answerVersionId: string;
  taskId: string;
  attempt: number;
  deltaSeq: number;
  contentFormat: `${ContentFormat}`;
  status: 'running' | `${TerminalStatus}`;
}

export interface VisionProbe {
  ok: boolean;
  message: string;
}

/** 只供主进程发往本地服务，不在预加载桥上导出。 */
export interface VisualSubmission {
  commandId: string;
  sessionId: string;
  batchId: string;
  grantVersion?: number;
  replaceRunningManual?: boolean;
  note?: string;
  codeLanguageOverride?: string;
  images: Array<{mimeType: 'image/png'|'image/jpeg'; dataBase64: string;
    width: number; height: number}>;
}

export interface Answer extends TaskInfo {
  codeLanguage?: string;
  languageSource?: ''|'problem'|'oneshot'|'package'|'default';
  sourceText: string;
}

export interface QuestionVersion {
  extractedStem?: string;
  questionVersionId: string;
  questionRevision: number;
  text: string;
  answers: Answer[];
}

export interface Question {
  sourceKind?: 'text'|'visual';
  questionId: string;
  versions: QuestionVersion[];
  parentQuestionId?: string;
  kind?: QuestionKind;
  triggerSource?: 'manual' | 'auto' | 'candidate';
}

export interface SessionInfo {
  sessionId: string;
  scenario: string;
  status: 'active' | 'ended' | 'stopped' | 'interrupted';
  startedAt: string;
  endedAt?: string;
  committedSeq: number;
  questionCount: number;
  packageId?: string;
  packageVersionId?: string;
  useAllDocuments?: boolean;
  packageName?: string;
  triggerMode: TriggerMode;
}

export interface Snapshot extends SessionInfo {
  grants: GrantResult[];
  tracks: TrackState[];
  segments: TranscriptSegment[];
  serviceEpoch: string;
  questions: Question[];
  translation: TranslationState;
  translations: Record<string, string>;
  candidates: QuestionCandidate[];
}

export interface Preflight {
  capabilities: string[];
  blockers: string[];
  warnings: string[];
}

export interface CommandResults {
  'Session.SetGrant': GrantResult;
  'Session.SetMode': {triggerMode: TriggerMode};
  'Question.Confirm': TaskInfo;
  'Question.Dismiss': QuestionCandidate;
  'Translation.SetEnabled': TranslationState;
  'Track.Start': TrackState;
  'Track.Stop': TrackState;
  'Track.SetTranscription': TrackState;
  'Transcript.Correct': TranscriptSegment;
  'Session.Preflight': Preflight;
  'Session.Start': Snapshot;
  'Session.End': SessionInfo;
  'Session.EmergencyStop': SessionInfo;
  'Question.Ask': TaskInfo;
  'Question.Edit': TaskInfo;
  'Answer.Retry': TaskInfo;
  'Answer.Cancel': TaskInfo;
}

export type CommandReceipt<T extends CommandType = CommandType> = {
  [K in T]: {
    commandId: string;
    code: 'OK';
    result: CommandResults[K];
  } & (K extends 'Session.Preflight' ? {sessionId?: never; committedSeq?: never} :
    {sessionId: string; committedSeq: number});
}[T];

export interface ErrorResponse {
  code: `${ErrorCode}`;
  message: string;
  retryable: boolean;
  commandId?: string;
}

interface EventHeader {
  schemaVersion: typeof SCHEMA_VERSION;
  serviceEpoch: string;
  eventId: string;
  sessionId: string;
  occurredAt: string;
}

/** 只有历史回放允许持久片。新生产者必须使用不含提交号的 EventEnvelope。 */
export interface LegacyDeltaEvent extends EventHeader {
  type: 'Answer.Delta';
  committedSeq: number;
  payload: TaskInfo & {delta: string; fromSeq?: number};
}

/** 断号提示不推进提交游标，必须用新快照替换本地状态再订阅。 */
export type EventEnvelope = EventHeader & ({
  type: 'Answer.Delta';
  committedSeq?: never;
  payload: TaskInfo & {delta: string; fromSeq: number};
} | {
  type: 'Snapshot.Required';
  committedSeq?: never;
  payload: {reason: 'gap' | 'epochChanged'};
} | {
  type: 'Transcript.Partial';
  committedSeq?: never;
  payload: TranscriptSegment;
} | {
  type: 'Track.Level';
  committedSeq?: never;
  payload: Pick<TrackState, 'source' | 'trackEpoch' | 'level'>;
} | ({
  committedSeq: number;
} & ({
  type: 'Session.ModeChanged';
  payload: {triggerMode: TriggerMode};
} | {
  type: 'Candidate.Updated';
  payload: QuestionCandidate;
} | {
  type: 'Translation.StateChanged';
  payload: TranslationState;
} | {
  type: 'Transcript.Translated';
  payload: SegmentTranslation;
} | {
  type: 'Track.StateChanged';
  payload: TrackState;
} | {
  type: 'Transcript.Finalized' | 'Transcript.Corrected';
  payload: TranscriptSegment;
} | {
  type: 'Session.Started' | 'Session.Ended' | 'Session.EmergencyStopped' |
    'Session.Interrupted';
  payload: Record<string, never>;
} | {
  type: 'Question.Asked' | 'Question.Edited' | 'Answer.Retried' | 'Answer.Finished';
  payload: TaskInfo;
})));
