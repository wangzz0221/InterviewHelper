/** 管理接口仅向回环 Core 发送固定请求；对话框负责选择，沙箱不能指定源文件。 */
import {open} from 'node:fs/promises';
import {basename, extname} from 'node:path';
import type {ImportMeta, ManagementApi} from '../bridge';
import {CredentialError} from './credentials';
import {publicEmbedding} from './modelCredentials';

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
    probeAsr: async () => {
      const {ok, message} = await request<{ok: boolean; message: string}>('/providers/asr/probe', {});
      return {ok, message};
    },
    modelDownloadStatus: () => request('/providers/embedding/download'),
    startModelDownload: () => request('/providers/embedding/download', {}),
    cancelModelDownload: () => request('/providers/embedding/download/cancel', {}),
    probeLlm: async () => {
      const {ok} = await request<{ok: boolean}>('/providers/llm/probe', {});
      return {ok, message: ok ? '回答服务可用' : '连接失败，请检查密钥、模型和网络'};
    },
    listDocuments: () => request(documents),
    importTextDocument: input => request(documents, {...metadata(input), text: input.text}),
    getDocumentDetail: id => request(resource(documents, id)),
    setDocumentConsent: ({documentId, cloudConsent}) =>
      request(resource(documents, documentId) + '/consent', {cloudConsent}, 'PATCH'),
    revokeDocument: id => request(resource(documents, id) + '/revoke', {}),
    deleteDocument: id => request(resource(documents, id), undefined, 'DELETE'),
    previewIndexRebuild: () => request('/library/index/preview', {}),
    rebuildIndex: ({previewId}) => request('/library/index/rebuild', {previewId}),
    cancelIndexRebuild: async () => publicEmbedding(await request('/library/index/cancel', {})),
    searchLibrary: ({query, packageId, documentVersionIds}) =>
      request('/library/search', packageId ? {query, packageId} : {query, documentVersionIds}),
    listPackages: () => request(packages),
    getPackage: id => request(resource(packages, id)),
    createPackage: input => request(packages, input),
    updatePackage: input => request(resource(packages, input.packageId), input, 'PUT'),
    duplicatePackage: id => request(resource(packages, id) + '/duplicate', {}),
    deletePackage: id => request(resource(packages, id), undefined, 'DELETE'),
    analyzePackage: ({packageId, useLlm}) =>
      request(resource(packages, packageId) + '/analyze', {useLlm}),
    getPrompts: () => request('/prompts'),
    savePrompts: input => request('/prompts', input, 'PUT'),
    previewPrompts: input => request('/prompts/preview', input),
  };
}
