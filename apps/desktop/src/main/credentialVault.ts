/** 四槽白名单独立加密；旧版文件保持原名和密文格式，主进程之外只返回脱敏状态。 */
import {basename, join} from 'node:path';
import type {EmbeddingProviderStatus, LlmProviderStatus} from '@shida/contracts';
import type {EmbeddingInput, LlmInput} from '../bridge';
import {modelDefaults, presets} from '../modelPresets';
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
  const {preset, configured, baseUrl, model, translationModel, customName} = status;
  return {preset, configured, baseUrl, model, translationModel, customName,
    thinkingMode: status.thinkingMode,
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
  const {model} = input;
  // Core 在公开模型地址时去掉结尾斜杠。读取旧密文也做同一处理，保持同址复用。
  const baseUrl = slot === 'embedding' ? input.baseUrl : input.baseUrl.replace(/\/+$/, '');
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new CredentialError('MODEL_INVALID'); }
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
    const {preset, customName, translationModel} = input;
    // 密钥可能来自旧密文，必须在确认本次实际使用的密钥之后校验展示名。
    if (typeof preset !== 'string' || !Object.hasOwn(presets, preset) ||
        (customName !== undefined && (typeof customName !== 'string' || !customName.trim() ||
          Array.from(customName).length > 40 || /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/u.test(customName) ||
          customName.includes(apiKey)))) {
      throw new CredentialError('MODEL_INVALID');
    }
    const {thinkingMode} = input;
    if (thinkingMode !== undefined && !['off', 'low', 'high', 'max'].includes(thinkingMode)) {
      throw new CredentialError('MODEL_INVALID');
    }
    return {preset, customName, baseUrl, model, translationModel, thinkingMode, apiKey};
  }
  if (slot === 'embedding' && 'mode' in input && input.mode === 'cloud') {
    return {mode: 'cloud', baseUrl, model, dimension: input.dimension, apiKey};
  }
  throw new CredentialError('MODEL_INVALID');
}

/** Core 先校验，再原子替换密文；落盘失败时恢复上一份，不产生明文备份。 */
export class ModelCredentials<I extends Input, S> extends SerialSlot {
  private failed = false;
  private linked = false;

  get sharedKey(): boolean { return this.linked; }

  constructor(private readonly slot: ModelSlot, private readonly store: SealedFile|undefined,
      private readonly sync: (data?: Saved) => Promise<S>, private readonly sanitize: (value: S) => S,
      private readonly answer?: ModelCredentials<LlmInput, LlmProviderStatus>) { super(); }

  private async read(): Promise<Saved|undefined> {
    const data = await this.store?.decrypt();
    if (data === undefined) { this.linked = false; return; }
    if (!data || typeof data !== 'object' || !('slot' in data) || data.slot !== this.slot ||
        !('config' in data)) throw new CredentialError('ASR_STORAGE_FAILED');
    const saved = data.config as Saved;
    if (!saved || typeof saved !== 'object') throw new CredentialError('ASR_STORAGE_FAILED');
    this.linked = 'sharedKey' in data && data.sharedKey === true;
    if (this.linked) {
      // 只解析固定的视觉→问答引用。地址或服务商发生变化时，禁止套用新密钥。
      if (this.slot !== 'vision' || !this.answer || this.answer.failed ||
          !('preset' in saved) || 'apiKey' in saved) throw new CredentialError('MODEL_SYNC_FAILED');
      return normalize('vision', saved, await this.answer.read());
    }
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
    return this.run(() => this.commit(input, directory));
  }

  clear(): Promise<S> {
    return this.run(() => this.commit());
  }

  /** 固定先锁问答、再锁视觉。未选择共享时，保留现有独立视觉和待发送的截图。 */
  saveGeneration(this: ModelCredentials<LlmInput, LlmProviderStatus>,
      vision: ModelCredentials<LlmInput, LlmProviderStatus>,
      input: (LlmInput & {visionModel?: string})|undefined,
      protect: (update: () => Promise<LlmProviderStatus>) => Promise<LlmProviderStatus>) {
    return this.run(() => vision.run(async () => {
      if (vision.answer !== this || this.slot !== 'llm' || vision.slot !== 'vision' ||
          (input !== undefined && (!input || typeof input !== 'object' || !('preset' in input) ||
            'localModelDir' in input || (input.visionModel !== undefined &&
              typeof input.visionModel !== 'string')))) throw new CredentialError('MODEL_INVALID');
      const model = input?.visionModel?.trim();
      if (!model && !vision.linked) return this.commit(input);
      // 共享状态下要求明确给出视觉型号或空串，拒绝旧页面悄悄切换投递地址。
      if (input && model === undefined) throw new CredentialError('MODEL_INVALID');
      if (!this.store || !vision.store) throw new CredentialError('ASR_STORAGE_UNAVAILABLE');
      const chatFile = this.store;
      const visionFile = vision.store;
      if (input) { chatFile.ensureAvailable(); visionFile.ensureAvailable(); }
      const previous = await this.read().catch(error => { if (input) throw error; return undefined; });
      const priorVision = await vision.read().catch(error => { if (input) throw error; return undefined; });
      const empty = {...modelDefaults('deepseek', false), apiKey: ''};
      const disabled = {...modelDefaults('deepseek', true), apiKey: ''};
      const chat = input ? normalize('llm', input, previous) : empty;
      if (!('preset' in chat)) throw new CredentialError('MODEL_INVALID');
      const {preset, baseUrl, customName} = chat;
      const reference = model ? {preset, baseUrl, customName, model, thinkingMode: chat.thinkingMode} : undefined;
      const visual = reference ? normalize('vision', reference, chat) : disabled;
      return protect(async () => {
        let written = false;
        try {
          const status = this.sanitize(await this.sync(chat));
          await vision.sync(visual);
          if (input) await chatFile.write({slot: 'llm', config: chat});
          else await chatFile.remove();
          written = true;
          // 视觉文件最后原子替换，只含目的地和型号，永远不复制共用密钥。
          if (reference) await visionFile.write({slot: 'vision', sharedKey: true, config: reference});
          else await visionFile.remove();
          vision.linked = !!reference;
          this.failed = vision.failed = false;
          return status;
        } catch (error) {
          if (written) {
            await (previous ? chatFile.write({slot: 'llm', config: previous}) : chatFile.remove())
                .catch(() => { this.failed = true; });
          }
          await this.sync(previous ?? empty).catch(() => { this.failed = true; });
          await vision.sync(priorVision ?? disabled).catch(() => { vision.failed = true; });
          throw error;
        }
      });
    }));
  }

  /** 调用方已持有当前槽的队列，避免同队列嵌套等待。 */
  private async commit(input?: I, directory?: string): Promise<S> {
    if (!this.store) throw new CredentialError('ASR_STORAGE_UNAVAILABLE');
    if (input) this.store.ensureAvailable();
    const previous = input ? await this.read() : await this.read().catch(() => undefined);
    const empty: Saved = this.slot !== 'embedding' ?
        {...modelDefaults('deepseek', this.slot === 'vision'), apiKey: ''} :
        {mode: 'local', localModelDir: ''};
    // 从共享切回独立服务时，必须重新输入独立密钥。
    const config = input ? normalize(this.slot, input, this.linked ? undefined : previous, directory) : empty;
    const result = this.sanitize(await this.sync(config));
    try {
      if (input) await this.store.write({slot: this.slot, config});
      else await this.store.remove();
    } catch (error) {
      await this.sync(previous ?? empty).catch(() => { this.failed = true; });
      throw error;
    }
    this.failed = false;
    this.linked = false;
    return result;
  }
}
