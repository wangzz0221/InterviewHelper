/** 只在主进程中解密；整份配置一并密封，防止替换端点后把旧密钥投递给其他服务。 */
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

export class AsrCredentials {
  private queue = Promise.resolve();
  private syncError?: CredentialError;

  constructor(private readonly provider: Provider, private readonly store?: CredentialStore) {}

  /** 启动恢复、保存、清除串行，避免慢恢复在用户清除之后重新写入旧密钥。 */
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.queue.then(operation);
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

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
  return !value.includes('•') && /^[\x21-\x7e]+$/.test(value);
}
