/** 桥接不暴露原始事件、通道选择权或凭据；紧停跨越启动竞态仍然生效。 */
import {expect, it, vi} from 'vitest';
import type {DesktopApi} from '../src/bridge';
import {CoreSupervisor} from '../src/main/coreSupervisor';
import {registerIpc, SessionRoute} from '../src/main/ipc';
import type {WindowManager} from '../src/main/windowManager';
import type {WebContents} from 'electron';

const electron = vi.hoisted(() => ({
  contextBridge: {exposeInMainWorld: vi.fn()},
  ipcRenderer: {invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn()},
  ipcMain: {handle: vi.fn(), on: vi.fn()},
  clipboard: {writeText: vi.fn()},
  BrowserWindow: {fromWebContents: vi.fn(() => ({}))},
  shell: {openExternal: vi.fn()},
  dialog: {showOpenDialog: vi.fn()},
}));
vi.mock('electron', () => electron);

it('预加载仅提供具名方法，订阅不转发原始事件且能退订', async () => {
  await import('../src/preload/index');
  const [name, api]: [string, DesktopApi] = electron.contextBridge.exposeInMainWorld.mock.calls[0] as
      [string, DesktopApi];
  expect(name).toBe('shida');
  expect(Object.keys(api).sort()).toEqual([
    'copyText', 'copySessionMarkdown', 'exportSessions',
    'visionStatus', 'saveVisionConfig', 'clearVisionConfig', 'probeVision', 'captureState',
    'capture', 'displays', 'selectDisplay', 'onCapture', 'codingWidth',
    'probeAsr', 'modelDownloadStatus', 'startModelDownload', 'cancelModelDownload', 'openBgeModelPage',
    'asrStatus', 'audioDevices', 'clearAsrConfig', 'command', 'control', 'hotkeys',
    'onRuntime', 'onWindow', 'runtime', 'saveAsrConfig',
    'sessions', 'deleteSessions', 'setInteractiveZone', 'snapshot', 'subscribe', 'windowState',
    'llmStatus', 'saveLlmConfig', 'clearLlmConfig', 'probeLlm', 'listLlmModels', 'embeddingStatus',
    'saveEmbeddingConfig', 'clearEmbeddingConfig', 'pickLocalDir', 'listDocuments',
    'importTextDocument', 'pickAndImportDocument', 'getDocumentDetail', 'setDocumentConsent',
    'organizeDocument', 'structureAction', 'saveHotkeys', 'resetHotkeys', 'onHotkeys',
    'getGlobalSelfIntro', 'saveGlobalSelfIntro', 'getAnswerRules', 'saveAnswerRules', 'getSessionIntro',
    'revokeDocument', 'deleteDocument', 'previewIndexRebuild', 'rebuildIndex', 'cancelIndexRebuild',
    'indexProgress', 'extractPackage',
    'searchLibrary', 'listPackages', 'getPackage', 'createPackage', 'updatePackage', 'duplicatePackage',
    'deletePackage', 'analyzePackage', 'getPrompts', 'savePrompts', 'previewPrompts',
  ].sort());
  await api.copyText('代码');
  await api.audioDevices();
  await api.asrStatus();
  await api.saveAsrConfig({model: 'demo'});
  await api.clearAsrConfig();
  await api.probeAsr();
  await api.modelDownloadStatus();
  await api.startModelDownload();
  await api.cancelModelDownload();
  await api.openBgeModelPage();
  expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
    ['clipboard:writeText', '代码'],
    ['audio:devices'], ['asr:status'], ['asr:save', {model: 'demo'}], ['asr:clear'],
    ['asr:probe'], ['embedding:downloadStatus'], ['embedding:startDownload'],
    ['embedding:cancelDownload'], ['embedding:openModelPage'],
  ]);
  const receive = vi.fn();
  const off = api.subscribe('s', receive);
  const [channel, listener] = electron.ipcRenderer.on.mock.calls[0];
  const data = {kind: 'connection', connected: true};
  listener({sender: '主进程'}, data);
  expect(receive).toHaveBeenCalledExactlyOnceWith(data);
  off();
  api.setInteractiveZone(true);
  api.setInteractiveZone(false);
  expect(electron.ipcRenderer.removeListener).toHaveBeenCalledWith(channel, listener);
  expect(electron.ipcRenderer.send.mock.calls).toEqual([
    ['core:subscribe', 's'], ['core:unsubscribe', 's'],
    ['window:pointer-zone', true], ['window:pointer-zone', false],
  ]);
});

it('剪贴板仅允许主文档写入不超过 524288 字符的纯文本', async () => {
  const url = 'file:///shida';
  const contents = {mainFrame: {url}} as unknown as WebContents;
  const core = new CoreSupervisor(() => {});
  registerIpc(contents, url, {} as WindowManager, undefined, core, new SessionRoute(core));
  const event = {sender: contents, senderFrame: contents.mainFrame};
  const handlers = new Map<string, (event: unknown, input: unknown) => Promise<void>>(
      electron.ipcMain.handle.mock.calls.map(([name, handler]) => [name, handler]));
  const copy = handlers.get('clipboard:writeText')!;
  const limit = '字'.repeat(524288);
  await expect(copy({...event, senderFrame: {url}}, '子框架')).rejects.toThrow('来源无效');
  await expect(copy(event, {text: '伪造'})).rejects.toThrow('操作失败');
  await expect(copy(event, limit + '字')).rejects.toThrow('操作失败');
  await expect(copy(event, limit)).resolves.toBeUndefined();
  expect(electron.clipboard.writeText).toHaveBeenCalledExactlyOnceWith(limit);
});

it('原生选择器拒绝伪造路径和子框架，取消时不读取字节也不保存目录', async () => {
  const url = 'file:///shida';
  const contents = {mainFrame: {url}} as unknown as WebContents;
  const core = new CoreSupervisor(() => {});
  registerIpc(contents, url, {} as WindowManager, undefined, core, new SessionRoute(core));
  const read = vi.spyOn(core, 'importFile').mockRejectedValue(new Error('敏感路径'));
  const save = vi.spyOn(core.embedding, 'save').mockRejectedValue(new Error('不可写'));
  const event = {sender: contents, senderFrame: contents.mainFrame};
  const handlers = new Map<string, (event: unknown, input?: unknown) => Promise<unknown>>(
      electron.ipcMain.handle.mock.calls.map(([name, handler]) => [name, handler]));
  const pick = handlers.get('library:pickAndImport')!;
  const open = handlers.get('embedding:openModelPage')!;
  await expect(open({...event, senderFrame: {url}})).rejects.toThrow('来源无效');
  await open(event, 'https://untrusted.invalid');
  expect(electron.shell.openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://huggingface.co/BAAI/bge-small-zh-v1.5');
  const metadata = {docKind: 'resume', bindPackageId: 'pack_1'};
  await expect(pick(event, {...metadata, bindPackageId: '../p'})).rejects.toThrow('FILE_INVALID');
  await expect(handlers.get('library:importText')!(event, {...metadata, text: '资料',
    bindPackageId: 'p?q'})).rejects.toThrow('FILE_INVALID');
  await expect(pick({...event, senderFrame: {url}}, metadata)).rejects.toThrow('来源无效');
  await expect(pick(event, {...metadata, path: 'fake.txt'})).rejects.toThrow('FILE_INVALID');
  expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled();
  electron.dialog.showOpenDialog.mockResolvedValueOnce({canceled: true, filePaths: []});
  expect(await pick(event, metadata)).toBeNull();
  expect(read).not.toHaveBeenCalled();
  electron.dialog.showOpenDialog.mockResolvedValueOnce({canceled: false, filePaths: ['selected.md']});
  await expect(pick(event, metadata)).rejects.toThrow('操作失败，请检查本机服务或刷新会话');
  expect(read).toHaveBeenCalledWith('selected.md', metadata);
  expect(electron.dialog.showOpenDialog).toHaveBeenCalledWith({}, {
    properties: ['openFile'], filters: [{name: '文档', extensions: ['md', 'txt', 'docx', 'pdf']}],
  });
  electron.dialog.showOpenDialog.mockResolvedValueOnce({canceled: true, filePaths: []});
  expect(await handlers.get('embedding:pickLocalDir')!(event)).toBeNull();
  expect(save).not.toHaveBeenCalled();
  await expect(handlers.get('library:detail')!(event, '../providers/llm')).rejects.toThrow('操作失败');
});

it.each(['stopped', 'active'] as const)('紧停回执为 %s 时只接受已停止的本场回执', async status => {
  const core = new CoreSupervisor(() => {});
  const route = new SessionRoute(core);
  route.activate('live');
  const close = vi.spyOn(core, 'close').mockResolvedValue();
  const check = vi.spyOn(core, 'check').mockResolvedValue(null);
  vi.spyOn(core, 'command').mockImplementation(async ({commandId}) => ({
    commandId, code: 'OK', sessionId: 'live', committedSeq: 2,
    result: {sessionId: 'live', status, startedAt: '', committedSeq: 2, questionCount: 0,
      scenario: 'general', triggerMode: 'manual'},
  }));
  await route.stop();
  expect(route.active).toBeUndefined();
  if (status === 'stopped') {
    expect(check).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  } else {
    expect(close).toHaveBeenCalledExactlyOnceWith(true);
    expect(check).not.toHaveBeenCalled();
  }
});

it('紧停立即断开订阅，服务超时只关闭一次受管进程', async () => {
  vi.useFakeTimers();
  try {
    const core = new CoreSupervisor(() => {});
    const route = new SessionRoute(core);
    route.activate('live');
    const unsubscribe = vi.spyOn(core, 'unsubscribeSession');
    vi.spyOn(core, 'command').mockImplementation(() => new Promise<never>(() => {}));
    const close = vi.spyOn(core, 'close').mockResolvedValue();
    const stops = [route.stop(), route.stop()];
    expect(unsubscribe).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1200);
    await Promise.all(stops);
    expect(close).toHaveBeenCalledExactlyOnceWith(true);
    expect(route.active).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('IPC-03 启动回执晚于紧停时补发取消，不得重开窗口', async () => {
  const core = new CoreSupervisor(() => {});
  const route = new SessionRoute(core);
  const command = vi.spyOn(core, 'command').mockResolvedValue({
    code: 'OK', commandId: 'start', sessionId: 'late', committedSeq: 1,
    result: {sessionId: 'late', serviceEpoch: 'first', status: 'active', scenario: 'general',
      startedAt: '2026-01-01', committedSeq: 1, questionCount: 0, questions: [],
      triggerMode: 'auto', candidates: [], grants: [], translations: {},
      translation: {enabled: false, targetLanguage: 'zh-CN', source: 'system'},
      tracks: [], segments: []},
  });
  const windows = {started: vi.fn(), control: vi.fn(), snapshot: vi.fn()};
  const start = route.execute({type: 'Session.Start', commandId: 'start', payload: {}}, windows);
  void route.stop();
  await expect(start).rejects.toThrow('启动已中止');
  expect(command.mock.calls[1][0]).toMatchObject({type: 'Session.EmergencyStop', sessionId: 'late'});
  expect(windows.started).not.toHaveBeenCalled();
  expect(route.active).toBeUndefined();
});
