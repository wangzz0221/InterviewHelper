/** 两种模型各自串行提交，密文内的槽名防止误换文件导致跨服务投递。 */
import {basename} from 'node:path';
import type {EmbeddingProviderStatus, LlmProviderStatus} from '@shida/contracts';
import type {EmbeddingInput, LlmInput} from '../bridge';
import {CredentialError, safeMask, validSecret, type SealedFile} from './credentials';

type Input = LlmInput|EmbeddingInput;
type Saved = LlmInput|Extract<EmbeddingInput, {mode: 'cloud'}>|{mode: 'local'; localModelDir?: string};

/** 仅本机的受控目录选择器可提供路径，拒绝 UNC、设备路径和相对路径。 */
export function validateDirectory(path: string): string {
  if (!/^[a-z]:[\\/]/i.test(path)) throw new CredentialError('MODEL_INVALID');
  return path;
}

/** 过滤可能附加的密钥字段，只接受符合格式的脱敏值。 */
export function publicLlm(status: LlmProviderStatus): LlmProviderStatus {
  const {preset, configured, baseUrl, model, translationModel} = status;
  return {preset, configured, baseUrl, model, translationModel,
    maskedKey: configured ? safeMask(status.maskedKey) : undefined};
}

/** 目录仅展示末级名，避免泄露本机账户和私有工程路径。 */
export function publicEmbedding(status: EmbeddingProviderStatus): EmbeddingProviderStatus {
  const {mode, activeRetrievalMode, localModelDir, localModelReady, localStatusMessage,
    cloudConfigured, cloudEndpoint, cloudModel, indexGenerationId, indexedChunkCount,
    pendingChunkCount} = status;
  return {mode, activeRetrievalMode, localModelDir: basename(localModelDir), localModelReady,
    localStatusMessage, cloudConfigured, cloudEndpoint, cloudModel, indexGenerationId,
    indexedChunkCount, pendingChunkCount, maskedKey: cloudConfigured ? safeMask(status.maskedKey) : undefined};
}

/** 不接受跨槽对象；只有同槽且投递地址完全一致时才可以留空沿用密钥。 */
function normalize(slot: string, input: Input, previous?: Saved, directory?: string): Saved {
  if (slot === 'embedding' && 'mode' in input && input.mode === 'local') {
    return {mode: 'local', localModelDir: directory ? validateDirectory(directory) :
        previous && 'mode' in previous && previous.mode === 'local' ? previous.localModelDir : ''};
  }
  if (!('baseUrl' in input) || typeof input.baseUrl !== 'string' ||
      typeof input.model !== 'string' || !input.model.trim()) throw new CredentialError('MODEL_INVALID');
  const {baseUrl, model} = input;
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new CredentialError('MODEL_INVALID');
  }
  const apiKey = input.apiKey || (previous && 'baseUrl' in previous &&
      previous.baseUrl === baseUrl &&
      (!('preset' in input) || ('preset' in previous && previous.preset === input.preset)) ? previous.apiKey : undefined);
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new CredentialError('MODEL_KEY_REQUIRED');
  if (!validSecret(apiKey)) throw new CredentialError('MODEL_INVALID');
  if ([baseUrl, model].some(value => value === apiKey || apiKey.length >= 6 && value.includes(apiKey))) {
    throw new CredentialError('MODEL_INVALID');
  }
  if (slot === 'llm' && 'preset' in input) {
    return {preset: input.preset, baseUrl, model, translationModel: input.translationModel, apiKey};
  }
  if (slot === 'embedding' && 'mode' in input && input.mode === 'cloud') {
    return {mode: 'cloud', baseUrl, model, dimension: input.dimension, apiKey};
  }
  throw new CredentialError('MODEL_INVALID');
}

/** Core 先校验，再原子替换密文；落盘失败时恢复上一份，不产生明文备份。 */
export class ModelCredentials<I extends Input, S> {
  private queue = Promise.resolve();
  private failed = false;

  constructor(private readonly slot: 'llm'|'embedding', private readonly store: SealedFile|undefined,
      private readonly sync: (data?: Saved) => Promise<S>, private readonly sanitize: (value: S) => S) {}

  private run<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.then(action);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async read(): Promise<Saved|undefined> {
    const data = await this.store?.decrypt();
    if (data === undefined) return;
    if (!data || typeof data !== 'object' || !('slot' in data) || data.slot !== this.slot ||
        !('config' in data)) throw new CredentialError('ASR_STORAGE_FAILED');
    const saved = data.config as Saved;
    return normalize(this.slot, saved, undefined, 'localModelDir' in saved ? saved.localModelDir : undefined);
  }

  restore(): Promise<void> {
    return this.run(async () => {
      try {
        const saved = await this.read();
        if (saved) await this.sync(saved);
        this.failed = false;
      } catch {
        // 某一槽损坏不妨碍启动其余服务；对应设置页仍可清除损坏的密文。
        this.failed = true;
      }
    });
  }

  status(): Promise<S> {
    return this.run(async () => {
      if (this.failed) throw new CredentialError('MODEL_SYNC_FAILED');
      return this.sanitize(await this.sync());
    });
  }

  save(input: I, directory?: string): Promise<S> {
    if (!input || typeof input !== 'object' || 'localModelDir' in input) {
      return Promise.reject(new CredentialError('MODEL_INVALID'));
    }
    return this.commit(input, directory);
  }

  clear(): Promise<S> {
    return this.commit();
  }

  private commit(input?: I, directory?: string): Promise<S> {
    return this.run(async () => {
      if (!this.store) throw new CredentialError('ASR_STORAGE_UNAVAILABLE');
      if (input) this.store.ensureAvailable();
      const previous = input ? await this.read() : await this.read().catch(() => undefined);
      const empty: Saved = this.slot === 'llm' ?
          {preset: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: ''} :
          {mode: 'local', localModelDir: ''};
      const config = input ? normalize(this.slot, input, previous, directory) : empty;
      const result = this.sanitize(await this.sync(config));
      try {
        if (input) await this.store.write({slot: this.slot, config});
        else await this.store.remove();
      } catch (error) {
        await this.sync(previous ?? empty).catch(() => { this.failed = true; });
        throw error;
      }
      this.failed = false;
      return result;
    });
  }
}
