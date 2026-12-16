/** 主进程与沙箱之间只传递可复制的数据；绝不携带通道句柄或启动信息。 */
import type {
  AsrProviderStatus, AudioDevice, CommandEnvelope, CommandReceipt, CommandType, EventEnvelope, RuntimeInfo,
  SessionInfo, Snapshot, Citation, DocKind, DocumentChunk, DocumentSummary, EmbeddingProviderStatus,
  InterviewPackage, LegacyDeltaEvent, LlmPreset, LlmProviderStatus, ModelDownloadStatus, PromptLayers,
} from '@shida/contracts';

export type Layout = 'normal'|'workbench'|'compact'|'collapsed';
/** 与无边框窗口共享逻辑像素高度，精简卡将操作分为三行，折叠时整条可点。 */
export const BAR_HEIGHT = {normal: 42, workbench: 92, compact: 118, collapsed: 52};
export type WindowAction = Layout|'show'|'hide'|'visibility'|'passThrough'|
    'restoreClick'|'emergency'|'collapse'|'minimize'|'maximize';
export type CaptureAction = 'full'|'region'|'multi'|'send'|'undo'|'cancel'|'replace'|'release';
export interface CaptureDisplay {
  id: number;
  label: string;
  primary: boolean;
  width: number;
  height: number;
  scaleFactor: number;
}
export interface CaptureState {
  phase: 'idle'|'capturing'|'sending'|'grant'|'held'|'collecting';
  targetDisplayId: number;
  displayNeedsConfirm: boolean;
  mode: 'single'|'multi';
  queuedCount: number;
  maxCount: 4;
  held: boolean;
  message: string;
}
export interface WindowState {
  codingWidth?: boolean;
  visible: boolean;
  layout: Layout;
  passThrough: boolean;
  protectionRequested: boolean;
  stopped: boolean;
}
export interface Binding {
  action: WindowAction;
  label: string;
  accelerator: string;
  registered: boolean;
}
export interface AudioDevices {
  devices: AudioDevice[];
  message?: string;
}
export interface AsrInput {
  apiKey?: string;
  endpoint?: string;
  model?: string;
  silenceDurationMs?: number;
}
export const ASR_DEFAULTS = {
  endpoint: 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime',
  model: 'seed-asr-realtime-2.0',
  silenceDurationMs: 800,
};
export type AudioEvent = Extract<EventEnvelope, {type: 'Track.StateChanged'|'Track.Level'|
    'Transcript.Partial'|'Transcript.Finalized'|'Transcript.Corrected'}>;
export type InterviewEvent = Extract<EventEnvelope, {type: 'Candidate.Updated'|
    'Session.ModeChanged'|'Translation.StateChanged'|'Transcript.Translated'}>;
export type StreamUpdate =
    {kind: 'interview'; event: InterviewEvent} |
    {kind: 'snapshot'; snapshot: Snapshot} |
    {kind: 'audio'; event: AudioEvent} |
    {kind: 'delta'; event: Extract<EventEnvelope, {type: 'Answer.Delta'}>|LegacyDeltaEvent} |
    {kind: 'connection'; connected: boolean};
export type BusinessType = Exclude<CommandType, 'Session.EmergencyStop'>;
/** 只接收用户新输入的密钥；本机目录不能作为渲染器输入。 */
export interface LlmInput {
  preset: LlmPreset;
  baseUrl: string;
  model: string;
  translationModel?: string;
  apiKey?: string;
}
export type EmbeddingInput = {mode: 'local'} | {
  mode: 'cloud'; baseUrl: string; model: string; dimension?: number; apiKey?: string;
};
export interface ImportMeta {docKind: DocKind; title?: string; cloudConsent?: boolean; bindPackageId?: string}
export interface IndexPreview {
  previewId: string;
  mode: 'local'|'cloud';
  provider: string;
  model: string;
  authorizedDocuments: DocumentSummary[];
  localOnlyDocuments: DocumentSummary[];
  estimatedChars: number;
  estimatedChunks: number;
  warning: string;
}
export type PackageDraft = Omit<InterviewPackage, 'packageId'|'revision'|'versionId'|'updatedAt'>;
export type DocumentDetail = DocumentSummary & {chunks: DocumentChunk[]};

/** 单参数白名单便于主进程和预加载器共享类型，杜绝通用 URL、路径或 IPC 调用。 */
export interface ManagementApi {
  probeAsr(): Promise<{ok: boolean; message: string}>;
  modelDownloadStatus(): Promise<ModelDownloadStatus>;
  startModelDownload(): Promise<ModelDownloadStatus>;
  cancelModelDownload(): Promise<ModelDownloadStatus>;
  openBgeModelPage(): Promise<void>;
  llmStatus(): Promise<LlmProviderStatus>;
  saveLlmConfig(input: LlmInput): Promise<LlmProviderStatus>;
  clearLlmConfig(): Promise<LlmProviderStatus>;
  probeLlm(): Promise<{ok: boolean; message: string}>;
  embeddingStatus(): Promise<EmbeddingProviderStatus>;
  saveEmbeddingConfig(input: EmbeddingInput): Promise<EmbeddingProviderStatus>;
  clearEmbeddingConfig(): Promise<EmbeddingProviderStatus>;
  pickLocalDir(): Promise<EmbeddingProviderStatus|null>;
  listDocuments(): Promise<DocumentSummary[]>;
  importTextDocument(input: ImportMeta & {text: string}): Promise<DocumentSummary>;
  pickAndImportDocument(input: ImportMeta): Promise<DocumentSummary|null>;
  getDocumentDetail(id: string): Promise<DocumentDetail>;
  setDocumentConsent(input: {documentId: string; cloudConsent: boolean}): Promise<DocumentSummary>;
  revokeDocument(id: string): Promise<DocumentSummary>;
  deleteDocument(id: string): Promise<{deleted: boolean}>;
  previewIndexRebuild(): Promise<IndexPreview>;
  rebuildIndex(input: {previewId?: string}): Promise<{generationId: string}>;
  cancelIndexRebuild(): Promise<EmbeddingProviderStatus>;
  searchLibrary(input: {query: string; packageId?: string; documentVersionIds?: string[]}): Promise<Citation[]>;
  listPackages(): Promise<InterviewPackage[]>;
  getPackage(id: string): Promise<InterviewPackage>;
  createPackage(input: Partial<PackageDraft>): Promise<InterviewPackage>;
  updatePackage(input: InterviewPackage): Promise<InterviewPackage>;
  duplicatePackage(id: string): Promise<InterviewPackage>;
  deletePackage(id: string): Promise<{deleted: boolean}>;
  analyzePackage(input: {packageId: string; useLlm?: boolean}): Promise<InterviewPackage>;
  getPrompts(): Promise<PromptLayers>;
  savePrompts(input: PromptLayers): Promise<PromptLayers>;
  previewPrompts(input: {layers: PromptLayers; packageId?: string; oneShotInstruction?: string}):
      Promise<Record<string, string>>;
}
export interface DesktopApi extends ManagementApi {
  visionStatus(): Promise<LlmProviderStatus>;
  saveVisionConfig(input: LlmInput): Promise<LlmProviderStatus>;
  clearVisionConfig(): Promise<LlmProviderStatus>;
  probeVision(): Promise<import('@shida/contracts').VisionProbe>;
  captureState(): Promise<CaptureState>;
  capture(action: CaptureAction): Promise<void>;
  displays(): Promise<CaptureDisplay[]>;
  selectDisplay(id: number): Promise<void>;
  onCapture(callback: (state: CaptureState) => void): () => void;
  codingWidth(input: {questionId: string; expand: boolean; restore?: boolean}): Promise<void>;
  windowState(): Promise<WindowState>;
  control(action: WindowAction): Promise<void>;
  setInteractiveZone(inside: boolean): void;
  hotkeys(): Promise<Binding[]>;
  runtime(): Promise<RuntimeInfo|null>;
  audioDevices(): Promise<AudioDevices>;
  asrStatus(): Promise<AsrProviderStatus>;
  saveAsrConfig(input: AsrInput): Promise<AsrProviderStatus>;
  clearAsrConfig(): Promise<AsrProviderStatus>;
  sessions(): Promise<SessionInfo[]>;
  snapshot(id: string): Promise<Snapshot>;
  command<T extends BusinessType>(command: CommandEnvelope<T>): Promise<CommandReceipt<T>>;
  onWindow(callback: (state: WindowState) => void): () => void;
  onRuntime(callback: (runtime: RuntimeInfo|null) => void): () => void;
  subscribe(id: string, callback: (update: StreamUpdate) => void): () => void;
}

declare global {
  interface Window {
    shida: DesktopApi;
  }
}
