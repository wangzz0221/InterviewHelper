/** 四槽白名单独立加密；旧版文件保持原名和密文格式，主进程之外只返回脱敏状态。 */
import {basename, join} from 'node:path';
import type {EmbeddingProviderStatus, LlmProviderStatus} from '@shida/contracts';
import type {EmbeddingInput, LlmInput} from '../bridge';
import {readFile, rename, rm, writeFile} from 'node:fs/promises';
import type {AsrProviderStatus} from '@shida/contracts';
import {ASR_DEFAULTS, type AsrInput} from '../bridge';

type Config = Required<AsrInput>;
type Failure = 'ASR_STORAGE_UNAVAILABLE'|'ASR_STORAGE_FAILED'|'ASR_CONFLICT'|
    'ASR_INVALID'|'ASR_KEY_REQUIRED'|'ASR_SYNC_FAILED'|'MODEL_INVALID'|'MODEL_KEY_REQUIRED'|
    'MODEL_SYNC_FAILED'|'FILE_INVALID';

export class CredentialError extends Error {
  constructor(readonly code: Failure) { super(code); }
}

interface Encryption {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  getSelectedStorageBackend?(): string;
}

interface Provider {
  get(): Promise<AsrProviderStatus>;
  put(config: Config): Promise<AsrProviderStatus>;
}

/** 密文和 IPC 使用完整的服务端范围，不能按设置页滑杆的较窄范围截断。 */
function isSilenceDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 200 && value <= 3000;
}

/** 所有槽共享加密与原子写入，但不共享解密后的对象及其字段校验。 */
export class SealedFile {
  constructor(private readonly path: string, private readonly cipher: Encryption) {}

  ensureAvailable(): void {
    if (!this.cipher.isEncryptionAvailable() ||
        (process.platform === 'linux' && this.cipher.getSelectedStorageBackend?.() === 'basic_text')) {
      throw new CredentialError('ASR_STORAGE_UNAVAILABLE');
    }
  }

  async decrypt(): Promise<unknown> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new CredentialError('ASR_STORAGE_FAILED');
    }
    this.ensureAvailable();
    try {
      return JSON.parse(this.cipher.decryptString(bytes));
    } catch {
      throw new CredentialError('ASR_STORAGE_FAILED');
    }
  }

  async write(config: object): Promise<void> {
    this.ensureAvailable();
    const temp = this.path + '.tmp';
    try {
      const encrypted = this.cipher.encryptString(JSON.stringify(config));
      if (!encrypted.length) throw new CredentialError('ASR_STORAGE_FAILED');
      await writeFile(temp, encrypted, {mode: 0o600});
      await rename(temp, this.path);
    } catch {
      await rm(temp, {force: true}).catch(() => undefined);
      throw new CredentialError('ASR_STORAGE_FAILED');
    }
  }

  async remove(): Promise<void> {
    try {
      await rm(this.path + '.tmp', {force: true});
      await rm(this.path, {force: true});
    } catch {
      throw new CredentialError('ASR_STORAGE_FAILED');
    }
  }
}

/** ASR 继续兼容没有槽位标识和断句配置的旧密文。 */
export class CredentialStore extends SealedFile {
  async read(): Promise<Config|undefined> {
    const parsed = await this.decrypt();
    if (parsed === undefined) return undefined;
    if (parsed && typeof parsed === 'object' && 'apiKey' in parsed &&
        typeof parsed.apiKey === 'string' && parsed.apiKey && 'endpoint' in parsed &&
        typeof parsed.endpoint === 'string' && 'model' in parsed && typeof parsed.model === 'string') {
      // 旧密文没有断句字段，只在内存中补默认值，等用户主动保存时再更新密文。
      const silenceDurationMs = 'silenceDurationMs' in parsed ?
          parsed.silenceDurationMs : ASR_DEFAULTS.silenceDurationMs;
      if (isSilenceDuration(silenceDurationMs)) {
        return {apiKey: parsed.apiKey, endpoint: parsed.endpoint, model: parsed.model, silenceDurationMs};
      }
    }
    throw new CredentialError('ASR_STORAGE_FAILED');
  }
}

/** 仅兼容旧四星与新版八点掩码，拒绝携带控制字符或完整明文的状态。 */
export function safeMask(value?: string): string|undefined {
  return typeof value === 'string' && /^(?:\*{4}|•{8})([\x21-\x7e]{4})?$/.test(value) ?
      value : undefined;
}

/** 响应按白名单重建，不能把附加字段或未掩码的密钥透传给渲染器。 */
function publicStatus(value: AsrProviderStatus): AsrProviderStatus {
  const {configured, endpoint, model, maskedKey, silenceDurationMs} = value;
  const result: AsrProviderStatus = {configured, endpoint, model, silenceDurationMs};
  if (configured && safeMask(maskedKey)) result.maskedKey = maskedKey;
  return result;
}

export type Slot = 'asr'|'llm'|'embedding'|'vision';
type ModelSlot = Exclude<Slot, 'asr'>;

/** 只生成固定路径，不能将来自 IPC 的字符串当作文件名。 */
export class CredentialVault {
  readonly asr: CredentialStore;
  private readonly files: Record<ModelSlot, SealedFile>;

  constructor(directory: string, cipher: Encryption) {
    this.asr = new CredentialStore(join(directory, 'asr.bin'), cipher);
    this.files = {
      llm: new SealedFile(join(directory, 'llm.bin'), cipher),
      embedding: new SealedFile(join(directory, 'embedding.bin'), cipher),
      vision: new SealedFile(join(directory, 'vision.bin'), cipher),
    };
  }

  file(slot: ModelSlot): SealedFile {
    if (!Object.hasOwn(this.files, slot)) throw new CredentialError('MODEL_INVALID');
    return this.files[slot];
  }
}

/** 每个实例拥有独立队列，单槽恢复/保存/清除串行，失败不阻断后续清除。 */
class SerialSlot {
  private queue = Promise.resolve();

  protected run<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.queue.then(operation);
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }
}

export class AsrCredentials extends SerialSlot {
  private syncError?: CredentialError;

  constructor(private readonly provider: Provider, private readonly store?: CredentialStore) { super(); }

  restore(): Promise<void> {
    return this.run(async () => {
      this.syncError = undefined;
      try {
        const config = await this.store?.read();
        // 短暂断线不代表服务进程重启；已有内存配置时不干扰正在工作的音轨。
        if (config && !(await this.provider.get()).configured) await this.provider.put(config);
      } catch (error) {
        this.syncError = error instanceof CredentialError ? error : new CredentialError('ASR_SYNC_FAILED');
      }
    });
  }

  status(): Promise<AsrProviderStatus> {
    return this.run(async () => {
      const value = publicStatus(await this.provider.get());
      if (this.syncError && !value.configured) throw this.syncError;
      return value;
    });
  }

  save(input: AsrInput): Promise<AsrProviderStatus> {
    return this.run(async () => {
      if (!this.store) throw new CredentialError('ASR_STORAGE_UNAVAILABLE');
      this.store.ensureAvailable();
      const previous = await this.store.read();
      const endpoint = input.endpoint ?? previous?.endpoint ?? ASR_DEFAULTS.endpoint;
      const model = input.model ?? previous?.model ?? ASR_DEFAULTS.model;
      const silenceDurationMs = input.silenceDurationMs ?? previous?.silenceDurationMs ??
          ASR_DEFAULTS.silenceDurationMs;
      // 只有投递地址不变时才允许复用密钥，模型或断句参数变化不影响此边界。
      if (!input.apiKey && (!previous || previous.endpoint !== endpoint)) {
        throw new CredentialError('ASR_KEY_REQUIRED');
      }
      const apiKey = input.apiKey || previous?.apiKey;
      if (!apiKey || typeof apiKey !== 'string' || !validSecret(apiKey) ||
          typeof endpoint !== 'string' ||
          typeof model !== 'string' || !isSilenceDuration(silenceDurationMs)) {
        throw new CredentialError('ASR_INVALID');
      }
      const config = {apiKey, endpoint, model, silenceDurationMs};
      const result = publicStatus(await this.provider.put(config));
      try {
        await this.store.write(config);
      } catch (error) {
        // 校验后落盘失败则尽力复原内存，绝不降级为明文保存。
        await this.provider.put(previous ?? {...ASR_DEFAULTS, apiKey: ''}).catch(() => undefined);
        throw error;
      }
      this.syncError = undefined;
      return result;
    });
  }

  clear(): Promise<AsrProviderStatus> {
    return this.run(async () => {
      // 有活动音轨时 Core 返回 409，必须保留原有密文。
      const result = publicStatus(await this.provider.put({...ASR_DEFAULTS, apiKey: ''}));
      await this.store?.remove();
      this.syncError = undefined;
      return result;
    });
  }
}

/** 主进程独立校验，禁止绕过密码框将脱敏字符或非法请求头写进任一密文槽。 */
export function validSecret(value: string): boolean {
  return !safeMask(value) && !value.includes('•') && /^[\x21-\x7e]+$/.test(value);
}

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
function normalize(slot: ModelSlot, input: Input, previous?: Saved, directory?: string): Saved {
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
  if (slot !== 'embedding' && 'preset' in input) {
    return {preset: input.preset, baseUrl, model, translationModel: input.translationModel, apiKey};
  }
  if (slot === 'embedding' && 'mode' in input && input.mode === 'cloud') {
    return {mode: 'cloud', baseUrl, model, dimension: input.dimension, apiKey};
  }
  throw new CredentialError('MODEL_INVALID');
}

/** Core 先校验，再原子替换密文；落盘失败时恢复上一份，不产生明文备份。 */
export class ModelCredentials<I extends Input, S> extends SerialSlot {
  private failed = false;

  constructor(private readonly slot: ModelSlot, private readonly store: SealedFile|undefined,
      private readonly sync: (data?: Saved) => Promise<S>, private readonly sanitize: (value: S) => S) { super(); }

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
      const empty: Saved = this.slot === 'vision' ?
          {preset: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            model: 'qwen2.5-vl-72b-instruct', apiKey: ''} : this.slot !== 'embedding' ?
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
