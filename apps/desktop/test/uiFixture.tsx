/** 桌面交互共用的隔离桥；只模拟传输与回执，实际渲染应用及其工作台。 */
import {act, fireEvent, render, screen} from '@testing-library/react';
import {vi} from 'vitest';
import type {
  Answer, CommandEnvelope, Preflight, Question, RuntimeInfo, Snapshot,
} from '@shida/contracts';
import {
  ASR_DEFAULTS, type AsrInput, type DesktopApi, type StreamUpdate, type WindowAction, type WindowState,
} from '../src/bridge';
import {App} from '../src/renderer/App';
import {configuredAsr} from './audioFixtures';

const runtime: RuntimeInfo = {
  status: 'ready', serviceEpoch: 'epoch', schemaVersion: 6,
  protocolVersion: '1.0', capabilities: ['mockStream'],
};

export function question(n: number, revision = 1, attempt = 1, sourceText = ''): Question {
  const questionId = 'q' + n;
  const questionVersionId = questionId + '-' + revision;
  const answer: Answer = {
    questionId, questionVersionId, questionRevision: revision, attempt,
    answerVersionId: questionVersionId + '-' + attempt, taskId: 't' + n + revision + attempt,
    contentFormat: 'mixed', status: 'running', deltaSeq: 0, sourceText, citations: [],
  };
  return {questionId, versions: [{questionRevision: revision, questionVersionId,
    text: '问题' + n + '修订' + revision, answers: [answer]}]};
}

export function snapshot(questions: Question[] = []): Snapshot {
  return {
    sessionId: 'live', scenario: 'general', status: 'active', startedAt: new Date().toISOString(),
    committedSeq: 1, serviceEpoch: runtime.serviceEpoch, questions, questionCount: questions.length,
    triggerMode: 'auto', candidates: [], grants: [], translations: {},
    translation: {enabled: false, targetLanguage: 'zh-CN', source: 'system'},
    tracks: [], segments: [],
  };
}

/** v3 回放夹具保留持久游标和缺省 fromSeq，用于验证旧库兼容性。 */
export function delta(s: Snapshot, value: string) {
  const answer = s.questions[0].versions[0].answers[0];
  return {kind: 'delta', event: {
    type: 'Answer.Delta', eventId: 'event', serviceEpoch: s.serviceEpoch, schemaVersion: 6,
    sessionId: s.sessionId, occurredAt: s.startedAt, committedSeq: s.committedSeq + 1,
    payload: {...answer, delta: value, deltaSeq: answer.deltaSeq + 1},
  }} satisfies Extract<StreamUpdate, {kind: 'delta'}>;
}

export function resize(width: number) {
  Object.defineProperty(window, 'innerWidth', {value: width, configurable: true});
  fireEvent(window, new Event('resize'));
}

export function fixture(live?: Snapshot, records: Snapshot[] = [], rejectSystem = false) {
  resize(1300);
  let state: WindowState = {layout: live ? 'workbench' : 'normal', stopped: false,
    passThrough: false, visible: true, protectionRequested: true};
  const check: Preflight = {capabilities: ['manualQuestions'], blockers: [], warnings: ['仅模拟']};
  let event: (value: StreamUpdate) => void = () => {};
  let changed: (value: WindowState) => void = () => {};
  const off = vi.fn();
  const control = vi.fn(async (action: WindowAction) => {
    if (action === 'workbench' || action === 'compact') state.layout = action;
    if (action === 'collapse') state.layout = state.layout === 'collapsed' ? 'workbench' : 'collapsed';
    if (action === 'emergency') state = {...state, stopped: true, visible: false, layout: 'normal'};
    if (action === 'passThrough') state.passThrough = !state.passThrough;
    changed({...state});
  });
  const command = vi.fn(async (cmd: CommandEnvelope) => {
    if (rejectSystem && cmd.type === 'Track.Start' && cmd.payload.source === 'system') {
      throw new Error('设备不可用');
    }
    if (cmd.type === 'Session.Start') await control('workbench');
    if (cmd.type === 'Track.SetTranscription') {
      return {code: 'OK', commandId: cmd.commandId, sessionId: cmd.sessionId, committedSeq: 20,
        result: {source: 'mic', trackEpoch: cmd.payload.enabled ? 3 : 2, level: 0,
          status: cmd.payload.enabled ? 'starting' : 'stopped'}};
    }
    return {code: 'OK', commandId: cmd.commandId, result: cmd.type === 'Session.Preflight' ?
      {...check} : cmd.type === 'Session.End' ? {...snapshot(), status: 'ended'} : snapshot()};
  });
  const rows = live ? [live, ...records] : records;
  window.shida = {
    exportSessions: vi.fn(async ({sessionIds}: {sessionIds: string[]}) =>
      ({exported: sessionIds.length, canceled: false})),
    copySessionMarkdown: vi.fn(async () => ({copied: true, charCount: 100})),
    copyText: vi.fn(async (_text: string) => {}),
    capture: vi.fn(), codingWidth: vi.fn(), selectDisplay: vi.fn(),
    captureState: vi.fn(async () => ({phase: 'idle' as const, targetDisplayId: 1, displayNeedsConfirm: false,
      mode: 'single' as const, queuedCount: 0, maxCount: 4 as const, held: false, message: ''})),
    displays: vi.fn(async () => [{id: 1, label: '屏 1', primary: true, width: 1920, height: 1080, scaleFactor: 1}]),
    onCapture: vi.fn(() => () => {}),
    visionStatus: vi.fn(async () => ({configured: false, preset: 'deepseek' as const,
      baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash'})),
    saveVisionConfig: vi.fn(), clearVisionConfig: vi.fn(), probeVision: vi.fn(),
    probeAsr: vi.fn(), openBgeModelPage: vi.fn(),
    modelDownloadStatus: vi.fn(async () => ({state: 'idle' as const, downloadedBytes: 0,
      totalBytes: 0, currentFile: '', message: ''})),
    startModelDownload: vi.fn(), cancelModelDownload: vi.fn(),
    llmStatus: vi.fn(async () => ({configured: false, preset: 'deepseek' as const,
      baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat'})),
    saveLlmConfig: vi.fn(), clearLlmConfig: vi.fn(), probeLlm: vi.fn(), listLlmModels: vi.fn(async () => []),
    embeddingStatus: vi.fn(async () => ({mode: 'local' as const, activeRetrievalMode: 'fts_only' as const,
      localModelDir: '', localModelReady: false, localStatusMessage: '', cloudConfigured: false,
      cloudEndpoint: '', cloudModel: '', indexedChunkCount: 0, pendingChunkCount: 0})),
    saveEmbeddingConfig: vi.fn(), clearEmbeddingConfig: vi.fn(), pickLocalDir: vi.fn(),
    listDocuments: vi.fn(async () => []), importTextDocument: vi.fn(), pickAndImportDocument: vi.fn(),
    getDocumentDetail: vi.fn(), setDocumentConsent: vi.fn(), revokeDocument: vi.fn(), deleteDocument: vi.fn(),
    organizeDocument: vi.fn(), structureAction: vi.fn(),
    previewIndexRebuild: vi.fn(), rebuildIndex: vi.fn(), cancelIndexRebuild: vi.fn(), searchLibrary: vi.fn(),
    indexProgress: vi.fn().mockResolvedValue({generationId: null, status: 'idle', force: false,
      totalChunks: 0, processedChunks: 0, reusedChunks: 0, computedChunks: 0}),
    extractPackage: vi.fn(),
    listPackages: vi.fn(async () => []), getPackage: vi.fn(), createPackage: vi.fn(), updatePackage: vi.fn(),
    duplicatePackage: vi.fn(), deletePackage: vi.fn(), analyzePackage: vi.fn(),
    getPrompts: vi.fn(async () => ({globalPref: '', scenarioTemplate: '', outputLanguage: 'zh-CN' as const,
      shortSummaryFirst: true})), savePrompts: vi.fn(), previewPrompts: vi.fn(async () => ({effective: '中文'})),
    audioDevices: vi.fn(async () => ({devices: []})),
    asrStatus: vi.fn(async () => ({...ASR_DEFAULTS, configured: false})),
    saveAsrConfig: vi.fn(async (input: AsrInput) => configuredAsr(input.silenceDurationMs)),
    clearAsrConfig: vi.fn(async () => ({...ASR_DEFAULTS, configured: false})),
    windowState: async () => ({...state}), control, runtime: async () => runtime,
    setInteractiveZone: vi.fn(),
    hotkeys: async () => [{action: 'passThrough', label: '鼠标穿透', registered: false,
      accelerator: 'CommandOrControl+Shift+I'}],
    onHotkeys: () => () => {},
    saveHotkeys: async keys => keys,
    resetHotkeys: async () => [],
    getGlobalSelfIntro: async () => ({selfIntro: ''}),
    saveGlobalSelfIntro: async selfIntro => ({selfIntro}),
    getAnswerRules: vi.fn(async () => ({rules: '默认回答规则', defaultRules: '默认回答规则', isDefault: true})),
    saveAnswerRules: vi.fn(async ({rules, reset}: {rules?: string; reset?: boolean}) =>
      reset || rules === undefined ?
        {rules: '默认回答规则', defaultRules: '默认回答规则', isDefault: true} :
        {rules, defaultRules: '默认回答规则', isDefault: false}),
    getSessionIntro: async () => ({text: '', source: 'none'}),
    onRuntime: () => () => {},
    onWindow: vi.fn((callback: (next: WindowState) => void) => { changed = callback; return () => {}; }),
    deleteSessions: vi.fn(async ids => ({deleted: ids.length})),
    sessions: async () => rows, snapshot: async id => rows.find(row => row.sessionId === id)!,
    command: command as unknown as DesktopApi['command'],
    subscribe: (_id, callback) => {
      event = callback;
      callback({kind: 'connection', connected: true});
      return off;
    },
  };
  const view = render(<App/>);
  return {command, control, check, off, view, emit: (update: StreamUpdate) => act(() => event(update))};
}

export const button = (name: string) => screen.getByRole('button', {name});
export const click = (name: string) => fireEvent.click(button(name));

/** 点击打开纯 DOM 隐身下拉框并按值或显示文本选择对应项。 */
export function selectOption(target: HTMLElement | string, valueOrLabel: string) {
  const trigger = typeof target === 'string' ? screen.getByLabelText(target) : target;
  if (trigger.getAttribute('value') === valueOrLabel) return;
  fireEvent.click(trigger);
  const option = screen.getAllByRole('option').find(item =>
    item.getAttribute('data-value') === valueOrLabel || item.textContent === valueOrLabel);
  if (!option) throw new Error('未找到下拉选项: ' + valueOrLabel);
  fireEvent.click(option);
}
