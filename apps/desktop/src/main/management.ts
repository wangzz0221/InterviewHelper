/** 管理接口仅向回环 Core 发送固定请求；对话框负责选择，沙箱不能指定源文件。 */
import {open} from 'node:fs/promises';
import {basename, extname} from 'node:path';
import type {ExtractedPackageDraft, ImportMeta, ManagementApi} from '../bridge';
import {CredentialError, publicEmbedding, validSecret} from './credentialVault';

type Request = <T>(path: string, body?: object, method?: string) => Promise<T>;
type Resources = Omit<ManagementApi, 'openBgeModelPage'|'llmStatus'|'saveLlmConfig'|'clearLlmConfig'|
    'embeddingStatus'|'saveEmbeddingConfig'|'clearEmbeddingConfig'|'pickLocalDir'|'pickAndImportDocument'>;
const documents = '/library/documents';
const packages = '/packages';
export const extensions = ['md', 'txt', 'docx', 'pdf'];

/** 两种导入入口与资源路径共用标识白名单。 */
export function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

/** 不允许 ..、查询串或斜线在 URL 解析时改变目标资源。 */
function resource(root: string, id: string): string {
  if (!validId(id)) throw new Error('标识无效');
  return root + '/' + id;
}

function metadata({docKind, title, cloudConsent, bindPackageId}: ImportMeta): ImportMeta {
  if (bindPackageId !== undefined && !validId(bindPackageId)) throw new CredentialError('FILE_INVALID');
  return {docKind, title, bindPackageId, cloudConsent: cloudConsent === true};
}

/** 文件名和内容只能来自主进程打开的句柄，同一文件读取前后都检查 20 MiB 限制。 */
export async function importSelected(request: Request, path: string, meta: ImportMeta) {
  if (!extensions.includes(extname(path).slice(1).toLowerCase())) throw new CredentialError('FILE_INVALID');
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new CredentialError('FILE_INVALID');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const {bytesRead} = await file.read(bytes, length, bytes.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new CredentialError('FILE_INVALID');
    return request<Awaited<ReturnType<ManagementApi['importTextDocument']>>>(documents, {
      ...metadata(meta), fileName: basename(path), contentBase64: bytes.toString('base64', 0, length),
    });
  } finally {
    await file.close();
  }
}

/** 知识库、面试包与提示词共享鉴权和错误屏障，不对外开放通用 HTTP 代理。 */
export function resources(request: Request): Resources {
  return {
    deleteSessions: async ids => {
      if (!Array.isArray(ids) || !ids.length || !ids.every(validId)) throw new Error('会话标识无效');
      return request<{deleted: number}>('/history/delete', {sessionIds: [...new Set(ids)]});
    },
    probeAsr: async () => {
      const {ok, message} = await request<{ok: boolean; message: string}>('/providers/asr/probe', {});
      return {ok, message};
    },
    modelDownloadStatus: () => request('/providers/embedding/download'),
    startModelDownload: () => request('/providers/embedding/download', {}),
    cancelModelDownload: () => request('/providers/embedding/download/cancel', {}),
    listLlmModels: connection => {
      if (connection === undefined) return request('/providers/llm/models', {});
      // 新接口只接受本次填写的密钥。不存在从问答槽取出旧密钥再转发的路径。
      const {baseUrl, apiKey} = connection;
      if (typeof baseUrl !== 'string' || typeof apiKey !== 'string' || !validSecret(apiKey)) {
        throw new CredentialError('MODEL_INVALID');
      }
      const url = new URL(baseUrl);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new CredentialError('MODEL_INVALID');
      }
      return request('/providers/llm/models', {baseUrl, apiKey});
    },
    probeLlm: async () => {
      const {ok} = await request<{ok: boolean}>('/providers/llm/probe', {});
      return {ok, message: ok ? '回答服务可用' : '连接失败，请检查密钥、模型和网络'};
    },
    listDocuments: () => request(documents),
    importTextDocument: input => request(documents, {...metadata(input), text: input.text}),
    getDocumentDetail: id => request(resource(documents, id)),
    organizeDocument: ({documentId, commandId, versionId, revision, useAi, model, baseUrl}) => {
      if (!validId(versionId) || !validId(commandId) || typeof useAi !== 'boolean' ||
          !Number.isSafeInteger(revision) || revision < 0 ||
          (useAi && (typeof model !== 'string' || typeof baseUrl !== 'string'))) {
        throw new Error('整理参数无效');
      }
      // 目的地只做一致性校验，实际请求由 Core 使用已配置的模型槽发起。
      return request(resource(documents, documentId) + '/structure',
          {commandId, versionId, revision, useAi, ...(useAi ? {model, baseUrl} : {})});
    },
    structureAction: ({documentId, jobId, action}) => {
      if (!['status', 'apply', 'cancel'].includes(action)) throw new Error('无效的整理操作');
      const path = resource(resource(documents, documentId) + '/structure', jobId);
      return request(resource(path, action), {});
    },
    setDocumentConsent: ({documentId, cloudConsent}) =>
      request(resource(documents, documentId) + '/consent', {cloudConsent}, 'PATCH'),
    revokeDocument: id => request(resource(documents, id) + '/revoke', {}),
    deleteDocument: id => request(resource(documents, id), undefined, 'DELETE'),
    previewIndexRebuild: ({force} = {}) => request('/library/index/preview', {force}),
    rebuildIndex: ({previewId, force}) => request('/library/index/rebuild', {previewId, force}),
    indexProgress: () => request('/library/index/progress'),
    cancelIndexRebuild: async () => publicEmbedding(await request('/library/index/cancel', {})),
    searchLibrary: ({query, packageId, documentVersionIds}) =>
      request('/library/search', {query, packageId, documentVersionIds}),
    extractPackage: async ({text = '', images = []}) => {
      if (typeof text !== 'string' || !Array.isArray(images) || images.length > 4 ||
          images.some(i => !['image/jpeg', 'image/png', 'image/webp'].includes(i.mimeType) ||
            typeof i.dataBase64 !== 'string') ||
          images.reduce((size, i) => size + i.dataBase64.length, 0) > 12 << 20) {
        throw new Error('岗位图文无效或过大');
      }
      if (!images.length) return request<ExtractedPackageDraft>(packages + '/extract', {text});
      const {nativeImage} = await import('electron');
      const batch = images.map(({dataBase64, mimeType}) => {
        const image = nativeImage.createFromBuffer(Buffer.from(dataBase64, 'base64'));
        const {width, height} = image.getSize();
        if (image.isEmpty() || Math.max(width, height) > 1600) throw new Error('截图无效或过大');
        return {width, height, mimeType: 'image/jpeg',
          dataBase64: mimeType === 'image/jpeg' ? dataBase64 : image.toJPEG(88).toString('base64')};
      });
      return request<ExtractedPackageDraft>(packages + '/extract', {text, images: batch});
    },
    listPackages: () => request(packages),
    getPackage: id => request(resource(packages, id)),
    createPackage: input => request(packages, input),
    updatePackage: input => request(resource(packages, input.packageId), input, 'PUT'),
    duplicatePackage: id => request(resource(packages, id) + '/duplicate', {}),
    deletePackage: id => request(resource(packages, id), undefined, 'DELETE'),
    analyzePackage: ({packageId, useLlm}) =>
      request(resource(packages, packageId) + '/analyze', {useLlm, includeSource: true}),
    getGlobalSelfIntro: () => request('/profile/self-intro'),
    saveGlobalSelfIntro: selfIntro => request('/profile/self-intro', {selfIntro}, 'PUT'),
    getAnswerRules: () => request('/profile/answer-rules'),
    saveAnswerRules: input => request('/profile/answer-rules', input, 'PUT'),
    getSessionIntro: id => request(resource('/sessions', id) + '/intro'),
    getPrompts: () => request('/prompts'),
    savePrompts: input => request('/prompts', input, 'PUT'),
    previewPrompts: input => request('/prompts/preview', input),
  };
}
