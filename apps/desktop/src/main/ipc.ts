/** 单业务窗只接受自身顶层文档的请求；敏感异常不得通过 IPC 序列化。 */
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {formatSessionJson, formatSessionMarkdown, safeExportFileName, writeUniqueFile} from './sessionExport';
import {
  BrowserWindow, clipboard, dialog, ipcMain, shell, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents,
} from 'electron';
import type {CaptureCoordinator} from './captureCoordinator';
import type {CaptureAction, DesktopApi, ManagementApi} from '../bridge';
import {extensions, validId} from './management';
import type {CommandEnvelope} from '@shida/contracts';
import type {AsrInput, Binding, BusinessType, WindowAction} from '../bridge';
import {CredentialError} from './credentialVault';
import {DEFAULT_KEYS, HotkeyError} from '../hotkeys';
import type {HotkeyManager} from './hotkeyManager';
import type {CoreSupervisor} from './coreSupervisor';
import type {WindowManager} from './windowManager';

const allowed = new Set<BusinessType>([
  'Session.Preflight', 'Session.Start', 'Session.End', 'Question.Ask', 'Question.Edit',
  'Answer.Retry', 'Answer.Cancel',
  'Session.SetMode', 'Session.SetGrant', 'Question.Confirm', 'Question.Dismiss', 'Translation.SetEnabled',
  'Track.Start', 'Track.Stop', 'Track.SetTranscription', 'Transcript.Correct',
]);

function sessionId(id: unknown): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new Error('会话标识无效');
  }
  return id;
}

/** 只保存路由所需的活动标识，不在桌面侧重建业务状态机。 */
export class SessionRoute {
  active?: string;
  private generation = 0;
  private pending?: Promise<void>;

  constructor(private readonly core: CoreSupervisor,
      private readonly sessionChanged: (id?: string) => void = () => {}) {}

  activate(id: string): void {
    this.active = id;
    this.sessionChanged(id);
  }

  async stop(): Promise<void> {
    this.sessionChanged();
    ++this.generation;
    this.core.unsubscribeSession();
    const id = this.active;
    if (!id || this.pending) return this.pending;
    this.pending = this.cancel(id).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async cancel(id: string): Promise<void> {
    // 紧停不沿用普通 HTTP 命令的等待预算。若服务没有明确确认，立即关闭本实例
    // 托管的进程树。不能根据一次健康探测就推断采集已停止。
    let deadline: ReturnType<typeof setTimeout>|undefined;
    try {
      const commandId = randomUUID();
      const receipt = await Promise.race([
        this.core.command<'Session.EmergencyStop'>({
          type: 'Session.EmergencyStop', sessionId: id, commandId, payload: {},
        }),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('停止超时')), 1200);
        }),
      ]);
      if (receipt.code !== 'OK' || receipt.commandId !== commandId || receipt.sessionId !== id ||
          receipt.result.sessionId !== id || receipt.result.status !== 'stopped') {
        throw new Error('未确认停止');
      }
    } catch {
      await this.core.close(true);
      return;
    } finally {
      clearTimeout(deadline);
      if (this.active === id) this.active = undefined;
    }
    await this.core.check();
  }

  async execute(command: CommandEnvelope<BusinessType>,
      windows: Pick<WindowManager, 'started'|'snapshot'|'control'>) {
    if (!allowed.has(command.type) || this.pending) throw new Error('命令不可用');
    const generation = this.generation;
    if (command.type === 'Session.Start') {
      const receipt = await this.core.command<'Session.Start'>(command);
      // 紧停可能先于启动回执发生。迟到的会话必须取消，绝不能让工作台重新出现。
      if (generation !== this.generation) {
        await this.cancel(receipt.sessionId);
        throw new Error('启动已中止');
      }
      this.activate(receipt.sessionId);
      windows.started();
      return receipt;
    }
    if (command.type !== 'Session.Preflight' &&
        (windows.snapshot().stopped || sessionId(command.sessionId) !== this.active)) {
      throw new Error('会话未激活');
    }
    if (command.type === 'Session.End') this.sessionChanged();
    const receipt = await this.core.command(command).catch(error => {
      if (command.type === 'Session.End' && generation === this.generation) {
        this.sessionChanged(this.active);
      }
      throw error;
    });
    if (command.type === 'Session.End' && generation === this.generation) {
      this.active = undefined;
      this.core.unsubscribeSession();
      windows.control('normal');
    }
    return receipt;
  }
}

export function registerIpc(contents: WebContents, url: string, windows: WindowManager,
    keys: HotkeyManager|undefined, core: CoreSupervisor, route: SessionRoute, capture?: CaptureCoordinator): void {
  function trusted(event: IpcMainInvokeEvent|IpcMainEvent): boolean {
    return event.sender === contents && event.senderFrame === contents.mainFrame &&
        event.senderFrame?.url === url;
  }

  function handle<T>(channel: string, run: (value: T) => unknown): void {
    ipcMain.handle(channel, async (event, value: T) => {
      if (!trusted(event)) throw new Error('来源无效');
      try {
        return await run(value);
      } catch (error) {
        // 仅允许预定义的配置错误码穿过桥，禁止转发驱动、文件和请求的原始异常。
        if (error instanceof Error && error.message === '原图已按隐私策略释放，请重新截图提交') throw error;
        if (error instanceof CredentialError) throw new Error(error.code);
        if (error instanceof HotkeyError) throw new Error(error.message);
        throw new Error('操作失败，请检查本机服务或刷新会话');
      }
    });
  }

  handle('vision:status', async () => ({...await core.vision.status(), sharedKey: core.vision.sharedKey}));
  handle<Parameters<DesktopApi['saveVisionConfig']>[0]>('vision:save', input =>
    capture ? capture.changeVision(() => core.vision.save(input)) : core.vision.save(input));
  handle('vision:clear', () =>
    capture ? capture.changeVision(() => core.vision.clear()) : core.vision.clear());
  handle('vision:probe', () => core.probeVision());
  handle('capture:state', () => capture?.state());
  handle('capture:displays', () => capture?.displays());
  handle<number>('capture:select', id => capture?.selectDisplay(id));
  handle<CaptureAction>('capture:action', action => {
    if (!['full', 'region', 'multi', 'send', 'undo', 'cancel', 'replace', 'release'].includes(action)) {
      throw new Error('截图操作无效');
    }
    return capture?.run(action);
  });
  handle<Parameters<DesktopApi['codingWidth']>[0]>('window:coding', input => {
    if (!route.active || windows.snapshot().stopped || !validId(input.questionId)) return;
    if (input.restore === true) windows.restoreCodingWidth();
    else windows.setCodingWidth(input.expand === true, input.questionId);
  });
  // 只允许受信顶层页面写入有界纯文本，不将剪贴板内容或句柄返回给渲染进程。
  handle('clipboard:writeText', text => {
    if (typeof text !== 'string' || text.length > 524288) throw new Error('复制内容无效');
    clipboard.writeText(text);
  });
  handle('window:state', () => windows.snapshot());
  handle<WindowAction>('window:control', action => windows.control(action));
  // 仅接受本窗顶层工具条的命中状态，不允许渲染器指定任意屏幕坐标或区域。
  ipcMain.on('window:pointer-zone', (event, inside: unknown) => {
    if (trusted(event) && typeof inside === 'boolean') windows.setInteractiveZone(inside);
  });
  handle('window:keys', () => keys?.snapshot() ?? []);
  handle<Binding[]>('window:saveKeys', input => keys?.save(input));
  handle('window:resetKeys', () => keys?.save(DEFAULT_KEYS));
  handle('core:runtime', () => core.runtime());
  handle('audio:devices', () => core.audioDevices());
  handle('asr:status', () => core.asr.status());
  handle<AsrInput>('asr:save', input => core.asr.save(input));
  handle('asr:clear', () => core.asr.clear());

  // 仅在受信顶层窗口发起请求后才打开原生选择器；绝不拼接渲染器给出的路径。
  async function choose(folder: boolean) {
    const win = BrowserWindow.fromWebContents(contents);
    if (!win) throw new Error('窗口不可用');
    const result = await dialog.showOpenDialog(win, folder ? {properties: ['openDirectory']} : {
      properties: ['openFile'], filters: [{name: '文档', extensions}],
    });
    return result.canceled ? undefined : result.filePaths[0];
  }
  // 链接永远由主进程决定，即使直接伪造 IPC 参数也不能选择任意外部协议或地址。
  const BGE_MODEL_URL = 'https://huggingface.co/BAAI/bge-small-zh-v1.5';
  const api: ManagementApi = {
    openBgeModelPage: () => shell.openExternal(BGE_MODEL_URL),
    ...core.management,
    llmStatus: () => core.llm.status(),
    saveLlmConfig: input => {
      if (!input) throw new CredentialError('MODEL_INVALID');
      return core.llm.saveGeneration(core.vision, input, update => capture ? capture.changeVision(update) : update());
    },
    clearLlmConfig: () => core.llm.saveGeneration(core.vision, undefined,
        update => capture ? capture.changeVision(update) : update()),
    embeddingStatus: () => core.embedding.status(),
    saveEmbeddingConfig: input => core.embedding.save(input),
    clearEmbeddingConfig: () => core.embedding.clear(),
    pickLocalDir: async () => {
      const path = await choose(true);
      return path ? core.embedding.save({mode: 'local'}, path) : null;
    },
    pickAndImportDocument: async input => {
      // TypeScript 类型不能替代 IPC 运行时校验；含路径或字节的请求在打开窗口之前拒绝。
      if (!input || Object.keys(input).some(key => !['docKind', 'title', 'cloudConsent', 'bindPackageId'].includes(key)) ||
          (input.bindPackageId !== undefined && !validId(input.bindPackageId)) ||
          !['auto', 'resume', 'project', 'jd', 'knowledge', 'qa'].includes(input.docKind) ||
          (input.title !== undefined && typeof input.title !== 'string') ||
          (input.cloudConsent !== undefined && typeof input.cloudConsent !== 'boolean')) {
        throw new CredentialError('FILE_INVALID');
      }
      const path = await choose(false);
      return path ? core.importFile(path, input) : null;
    },
  };
  handle('asr:probe', api.probeAsr);
  handle('embedding:downloadStatus', api.modelDownloadStatus);
  handle('embedding:startDownload', api.startModelDownload);
  handle('embedding:cancelDownload', api.cancelModelDownload);
  handle('embedding:openModelPage', api.openBgeModelPage);
  handle('llm:status', api.llmStatus);
  handle('llm:save', api.saveLlmConfig);
  handle('llm:clear', api.clearLlmConfig);
  handle('llm:probe', api.probeLlm);
  handle('llm:models', api.listLlmModels);
  handle('embedding:status', api.embeddingStatus);
  handle('embedding:save', api.saveEmbeddingConfig);
  handle('embedding:clear', api.clearEmbeddingConfig);
  handle('embedding:pickLocalDir', api.pickLocalDir);
  handle('library:list', api.listDocuments);
  handle('library:importText', api.importTextDocument);
  handle('library:pickAndImport', api.pickAndImportDocument);
  handle('library:detail', api.getDocumentDetail);
  handle('library:organize', api.organizeDocument);
  handle('library:structureAction', api.structureAction);
  handle('library:consent', api.setDocumentConsent);
  handle('library:revoke', api.revokeDocument);
  handle('library:delete', api.deleteDocument);
  handle('library:progress', api.indexProgress);
  handle('library:preview', api.previewIndexRebuild);
  handle('library:rebuild', api.rebuildIndex);
  handle('library:cancel', api.cancelIndexRebuild);
  handle('library:search', api.searchLibrary);
  handle('packages:extract', api.extractPackage);
  handle('packages:list', api.listPackages);
  handle('packages:get', api.getPackage);
  handle('packages:create', api.createPackage);
  handle('packages:update', api.updatePackage);
  handle('packages:duplicate', api.duplicatePackage);
  handle('packages:delete', api.deletePackage);
  handle('packages:analyze', api.analyzePackage);
  handle('profile:get', api.getGlobalSelfIntro);
  handle('profile:save', api.saveGlobalSelfIntro);
  handle('profile:getAnswerRules', api.getAnswerRules);
  handle('profile:saveAnswerRules', api.saveAnswerRules);
  handle('profile:session', api.getSessionIntro);
  handle('prompts:get', api.getPrompts);
  handle('prompts:save', api.savePrompts);
  handle('prompts:preview', api.previewPrompts);
  handle('history:delete', api.deleteSessions);
  handle<Parameters<DesktopApi['exportSessions']>[0]>('history:export', async input => {
    if (!Array.isArray(input?.sessionIds) || !input.sessionIds.length ||
        !Array.from(input.sessionIds).every(validId) ||
        (input.format !== 'md' && input.format !== 'json')) throw new Error('导出参数无效');
    const ids = [...new Set(input.sessionIds)];
    const format = input.format;
    const render = format === 'md' ? formatSessionMarkdown : formatSessionJson;
    const win = BrowserWindow.fromWebContents(contents);
    if (!win) throw new Error('窗口不可用');
    const canceled = {exported: 0, canceled: true};
    if (ids.length === 1) {
      const snapshot = await core.snapshot(ids[0]);
      const result = await dialog.showSaveDialog(win, {
        defaultPath: safeExportFileName(snapshot, format),
        filters: [{name: format === 'md' ? 'Markdown' : 'JSON', extensions: [format]}],
      });
      if (result.canceled || !result.filePath) return canceled;
      await writeFile(result.filePath, render(snapshot));
    } else {
      const result = await dialog.showOpenDialog(win, {properties: ['openDirectory', 'createDirectory']});
      if (result.canceled || !result.filePaths[0]) return canceled;
      // 逐场读取和写入，避免批量导出时同时持有所有回答正文。
      for (const id of ids) {
        const snapshot = await core.snapshot(id);
        await writeUniqueFile(result.filePaths[0], safeExportFileName(snapshot, format), render(snapshot));
      }
    }
    return {exported: ids.length, canceled: false};
  });
  handle('history:copyMarkdown', async id => {
    if (!validId(id)) throw new Error('会话标识无效');
    const markdown = formatSessionMarkdown(await core.snapshot(id));
    const charCount = markdown.length;
    if (charCount > 524288) return {copied: false, truncated: true, charCount};
    clipboard.writeText(markdown);
    return {copied: true, charCount};
  });
  handle('core:sessions', async () => {
    const rows = await core.sessions();
    // 启动回执超时后仍可能已经落库；先让紧停能路由到实际会话，再交给界面显示。
    const active = rows.find(row => row.status === 'active');
    if (active && !route.active && !windows.snapshot().stopped) route.activate(active.sessionId);
    return rows;
  });
  handle('core:snapshot', id => core.snapshot(sessionId(id)));
  handle<CommandEnvelope<BusinessType>>('core:command', command => {
    if (command.type === 'Session.SetGrant' && command.payload.capability === 'vision_cloud' &&
        !command.payload.enabled) {
      capture?.clear();
    }
    return route.execute(command, windows);
  });
  ipcMain.on('core:subscribe', (event, id: unknown) => {
    if (!trusted(event) || typeof id !== 'string' ||
        id !== route.active || windows.snapshot().stopped) return;
    core.subscribe(id, update => {
      if (!contents.isDestroyed()) contents.send('core:update', update);
      capture?.observe(update);
    });
  });
  ipcMain.on('core:unsubscribe', (event, id: unknown) => {
    if (trusted(event) && id === route.active) core.unsubscribeSession();
  });
}
