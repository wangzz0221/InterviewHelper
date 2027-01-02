/** 沙箱桥只转交数据；回调不带 Electron 的事件对象或发送者。 */
import {contextBridge, ipcRenderer, type IpcRendererEvent} from 'electron';
import type {DesktopApi, StreamUpdate} from '../bridge';

function listen<T>(channel: string, callback: (data: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, data: T) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api: DesktopApi = {
  copyText: text => ipcRenderer.invoke('clipboard:writeText', text),
  visionStatus: () => ipcRenderer.invoke('vision:status'),
  saveVisionConfig: input => ipcRenderer.invoke('vision:save', input),
  clearVisionConfig: () => ipcRenderer.invoke('vision:clear'),
  probeVision: () => ipcRenderer.invoke('vision:probe'),
  captureState: () => ipcRenderer.invoke('capture:state'),
  capture: action => ipcRenderer.invoke('capture:action', action),
  displays: () => ipcRenderer.invoke('capture:displays'),
  selectDisplay: id => ipcRenderer.invoke('capture:select', id),
  onCapture: callback => listen('capture:changed', callback),
  codingWidth: input => ipcRenderer.invoke('window:coding', input),
  windowState: () => ipcRenderer.invoke('window:state'),
  control: action => ipcRenderer.invoke('window:control', action),
  setInteractiveZone: inside => ipcRenderer.send('window:pointer-zone', inside),
  hotkeys: () => ipcRenderer.invoke('window:keys'),
  saveHotkeys: keys => ipcRenderer.invoke('window:saveKeys', keys),
  resetHotkeys: () => ipcRenderer.invoke('window:resetKeys'),
  onHotkeys: callback => listen('window:hotkeys', callback),
  getGlobalSelfIntro: () => ipcRenderer.invoke('profile:get'),
  saveGlobalSelfIntro: text => ipcRenderer.invoke('profile:save', text),
  getAnswerRules: () => ipcRenderer.invoke('profile:getAnswerRules'),
  saveAnswerRules: input => ipcRenderer.invoke('profile:saveAnswerRules', input),
  getSessionIntro: id => ipcRenderer.invoke('profile:session', id),
  runtime: () => ipcRenderer.invoke('core:runtime'),
  audioDevices: () => ipcRenderer.invoke('audio:devices'),
  asrStatus: () => ipcRenderer.invoke('asr:status'),
  saveAsrConfig: input => ipcRenderer.invoke('asr:save', input),
  clearAsrConfig: () => ipcRenderer.invoke('asr:clear'),
  llmStatus: () => ipcRenderer.invoke('llm:status'),
  saveLlmConfig: input => ipcRenderer.invoke('llm:save', input),
  clearLlmConfig: () => ipcRenderer.invoke('llm:clear'),
  probeAsr: () => ipcRenderer.invoke('asr:probe'),
  modelDownloadStatus: () => ipcRenderer.invoke('embedding:downloadStatus'),
  startModelDownload: () => ipcRenderer.invoke('embedding:startDownload'),
  cancelModelDownload: () => ipcRenderer.invoke('embedding:cancelDownload'),
  openBgeModelPage: () => ipcRenderer.invoke('embedding:openModelPage'),
  probeLlm: () => ipcRenderer.invoke('llm:probe'),
  listLlmModels: connection => ipcRenderer.invoke('llm:models', connection),
  embeddingStatus: () => ipcRenderer.invoke('embedding:status'),
  saveEmbeddingConfig: input => ipcRenderer.invoke('embedding:save', input),
  clearEmbeddingConfig: () => ipcRenderer.invoke('embedding:clear'),
  pickLocalDir: () => ipcRenderer.invoke('embedding:pickLocalDir'),
  listDocuments: () => ipcRenderer.invoke('library:list'),
  importTextDocument: input => ipcRenderer.invoke('library:importText', input),
  pickAndImportDocument: input => ipcRenderer.invoke('library:pickAndImport', input),
  getDocumentDetail: input => ipcRenderer.invoke('library:detail', input),
  organizeDocument: input => ipcRenderer.invoke('library:organize', input),
  structureAction: input => ipcRenderer.invoke('library:structureAction', input),
  setDocumentConsent: input => ipcRenderer.invoke('library:consent', input),
  revokeDocument: input => ipcRenderer.invoke('library:revoke', input),
  deleteDocument: input => ipcRenderer.invoke('library:delete', input),
  indexProgress: () => ipcRenderer.invoke('library:progress'),
  previewIndexRebuild: input => ipcRenderer.invoke('library:preview', input),
  rebuildIndex: input => ipcRenderer.invoke('library:rebuild', input),
  cancelIndexRebuild: () => ipcRenderer.invoke('library:cancel'),
  searchLibrary: input => ipcRenderer.invoke('library:search', input),
  extractPackage: input => ipcRenderer.invoke('packages:extract', input),
  listPackages: () => ipcRenderer.invoke('packages:list'),
  getPackage: input => ipcRenderer.invoke('packages:get', input),
  createPackage: input => ipcRenderer.invoke('packages:create', input),
  updatePackage: input => ipcRenderer.invoke('packages:update', input),
  duplicatePackage: input => ipcRenderer.invoke('packages:duplicate', input),
  deletePackage: input => ipcRenderer.invoke('packages:delete', input),
  analyzePackage: input => ipcRenderer.invoke('packages:analyze', input),
  getPrompts: () => ipcRenderer.invoke('prompts:get'),
  savePrompts: input => ipcRenderer.invoke('prompts:save', input),
  previewPrompts: input => ipcRenderer.invoke('prompts:preview', input),
  sessions: () => ipcRenderer.invoke('core:sessions'),
  deleteSessions: ids => ipcRenderer.invoke('history:delete', ids),
  exportSessions: input => ipcRenderer.invoke('history:export', input),
  copySessionMarkdown: id => ipcRenderer.invoke('history:copyMarkdown', id),
  snapshot: id => ipcRenderer.invoke('core:snapshot', id),
  command: command => ipcRenderer.invoke('core:command', command),
  onWindow: callback => listen('window:changed', callback),
  onRuntime: callback => listen('core:health', callback),
  subscribe(id, callback) {
    const off = listen<StreamUpdate>('core:update', callback);
    ipcRenderer.send('core:subscribe', id);
    return () => {
      off();
      ipcRenderer.send('core:unsubscribe', id);
    };
  },
};

contextBridge.exposeInMainWorld('shida', api);
