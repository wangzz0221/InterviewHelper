/** 仅主进程可持有回环地址与短期凭据。启动失败不转发原始输出、环境或异常栈。 */
import {spawn, execFile, type ChildProcess} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createInterface} from 'node:readline';
import {
  PROTOCOL_VERSION, SCHEMA_VERSION, type CommandEnvelope, type CommandReceipt,
  type CommandType, type RuntimeInfo, type SessionInfo, type Snapshot,
} from '@shida/contracts';
import type {VisualSubmission, VisionProbe, EmbeddingProviderStatus, LlmProviderStatus} from '@shida/contracts';
import type {AudioDevices, EmbeddingInput, ImportMeta, LlmInput, StreamUpdate} from '../bridge';
import {AsrCredentials, CredentialError, type CredentialVault, ModelCredentials,
  publicEmbedding, publicLlm} from './credentialVault';
import {importSelected, resources} from './management';
import {watchSession} from './eventStream';

interface Ready {
  event: 'ready';
  host: '127.0.0.1';
  port: number;
  protocolVersion: typeof PROTOCOL_VERSION;
  schemaVersion: typeof SCHEMA_VERSION;
  serviceEpoch: string;
}

export function parseReady(line: string): Ready {
  const data: Ready = JSON.parse(line);
  if (data?.event !== 'ready' || data.host !== '127.0.0.1' ||
      !Number.isInteger(data.port) || data.port < 1 || data.port > 65535 ||
      data.protocolVersion !== PROTOCOL_VERSION || data.schemaVersion !== SCHEMA_VERSION ||
      typeof data.serviceEpoch !== 'string' || !data.serviceEpoch.trim()) {
    throw new Error('本机服务握手无效');
  }
  return data;
}

export function launchOptions(coreDir: string, dataDir: string, env = process.env) {
  const python = env.SHIDA_CORE_PYTHON;
  const args = python ? [] : ['run', '--project', coreDir, 'python'];
  args.push('-m', 'shida_core', '--port', '0', '--data-dir', dataDir);
  return {
    file: python || 'uv', args, cwd: coreDir,
    env: {...env, UV_NO_CACHE: '1', SHIDA_CORE_WATCH_STDIN: '1',
      SHIDA_CORE_TOKEN: randomBytes(32).toString('hex')},
  };
}

export class CoreSupervisor {
  private child?: ChildProcess;
  private base = '';
  private authorization = '';
  private heartbeat?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private health: RuntimeInfo|null = null;
  // 落后一次心跳不代表 Core 重启。重复 PUT 向量配置会取消正在执行的重建。
  private restoredEpoch = '';
  private visionConfigured = false;

  readonly asr: AsrCredentials;

  readonly llm: ModelCredentials<LlmInput, LlmProviderStatus>;
  readonly vision: ModelCredentials<LlmInput, LlmProviderStatus>;
  readonly embedding: ModelCredentials<EmbeddingInput, EmbeddingProviderStatus>;
  readonly management = resources(this.request.bind(this));

  constructor(private readonly notify: (value: RuntimeInfo|null) => void, vault?: CredentialVault) {
    const model = (slot: 'llm'|'vision', answer?: ModelCredentials<LlmInput, LlmProviderStatus>) =>
      new ModelCredentials<LlmInput, LlmProviderStatus>(slot, vault?.file(slot),
          async data => {
            // 仅缓存同一进程的槽位可用性，恢复、保存、清除和落盘失败回滚共用此入口。
            const child = this.child;
            const status = await this.request<LlmProviderStatus>(
                '/providers/' + slot, data, data ? 'PUT' : 'GET');
            if (slot === 'vision' && child === this.child) this.visionConfigured = status.configured;
            return status;
          }, publicLlm, answer);
    this.llm = model('llm');
    this.vision = model('vision', this.llm);
    this.embedding = new ModelCredentials<EmbeddingInput, EmbeddingProviderStatus>('embedding', vault?.file('embedding'),
        data => this.request('/providers/embedding', data, data ? 'PUT' : 'GET'), publicEmbedding);
    this.asr = new AsrCredentials({
      get: () => this.request('/providers/asr'),
      put: config => this.request('/providers/asr', config, 'PUT'),
    }, vault?.asr);
  }

  importFile(path: string, meta: ImportMeta) {
    return importSelected(this.request.bind(this), path, meta);
  }

  runtime(): RuntimeInfo|null {
    return this.health;
  }

  /** 只供主进程同步决定是否可以打开选区窗，最终外发仍由 Core 仲裁。 */
  visionReady(): boolean {
    return this.health !== null && this.visionConfigured;
  }

  private report(value: RuntimeInfo|null): void {
    this.health = value;
    this.notify(value);
  }

  async start(coreDir: string, dataDir: string): Promise<void> {
    const {file, args, env, cwd} = launchOptions(coreDir, dataDir);
    const child = spawn(file, args, {
      cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
    });
    // 服务在退出信号送达之前异常离开时，管道断开不应使主进程崩溃。
    child.stdin.on('error', () => child.stdin.destroy());
    this.child = child;
    child.once('exit', () => {
      if (this.child === child) this.reset();
    });
    try {
      const ready = await new Promise<Ready>((resolve, reject) => {
        const lines = createInterface({input: child.stdout});
        const timer = setTimeout(fail, 30000);
        function finish(): void {
          clearTimeout(timer);
          lines.close();
          child.stdout.resume();
          child.off('exit', fail);
        }
        function fail(): void {
          finish();
          reject(new Error('服务启动失败'));
        }
        child.once('error', fail);
        child.once('exit', fail);
        lines.once('line', line => {
          finish();
          try {
            resolve(parseReady(line));
          } catch {
            reject(new Error('握手失败'));
          }
        });
      });
      if (child !== this.child) throw new Error('服务已关闭');
      this.base = 'http://127.0.0.1:' + ready.port;
      this.authorization = 'Bearer ' + env.SHIDA_CORE_TOKEN;
      const info = await this.check(ready.serviceEpoch);
      if (!info || info.serviceEpoch !== ready.serviceEpoch) throw new Error('服务代次不符');
      this.heartbeat = setInterval(() => void this.check(), 5000);
    } catch {
      await this.close();
      throw new Error('本机服务未启动，请检查 uv 或 Python 环境');
    }
  }

  async check(expectedEpoch?: string): Promise<RuntimeInfo|null> {
    const child = this.child;
    try {
      const info = await this.request<RuntimeInfo>('/runtime');
      if (info.status !== 'ready' || info.protocolVersion !== PROTOCOL_VERSION ||
          info.schemaVersion !== SCHEMA_VERSION || !info.serviceEpoch ||
          !Array.isArray(info.capabilities)) throw new Error('服务版本不符');
      // 首次启动必须先核对握手代次，再允许解密并注入服务凭据。
      if (expectedEpoch && info.serviceEpoch !== expectedEpoch) throw new Error('服务代次不符');
      if (child === this.child) {
        const {status, schemaVersion, protocolVersion, serviceEpoch, capabilities} = info;
        // 首次连接或离线恢复仅注入凭据，绝不自动创建、重启音轨。
        if (this.restoredEpoch !== serviceEpoch) {
          // 每个槽独立处理自己的解密/同步错误，不恢复采集、不探测云端。
          for (const slot of [this.asr, this.llm, this.embedding, this.vision]) {
            if (child !== this.child) return this.health;
            await slot.restore();
          }
          if (child === this.child) this.restoredEpoch = serviceEpoch;
        }
        if (child !== this.child) return this.health;
        this.report({status, schemaVersion, protocolVersion, serviceEpoch, capabilities});
      }
    } catch {
      if (child === this.child) this.report(null);
    }
    return this.health;
  }

  private async request<T>(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<T> {
    if (!this.base) throw new Error('本机服务离线');
    const response = await fetch(this.base + '/v1' + path, {
      method,
      headers: {Authorization: this.authorization, 'Content-Type': 'application/json'},
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(
          path === '/providers/vision/probe' ? 95000 :
            /^\/(packages|library|history|providers\/(llm|embedding|asr\/probe))/.test(path) ? 75000 : 4500),
    });
    if (path === '/providers/asr' && method === 'PUT') {
      if (response.status === 409) throw new CredentialError('ASR_CONFLICT');
      if (response.status === 400) throw new CredentialError('ASR_INVALID');
    }
    if (path === '/visual-submissions' && response.status === 409 &&
        (await response.json() as {code?: string}).code === 'MANUAL_BUSY') {
      throw new Error('MANUAL_BUSY');
    }
    if (path === '/commands' && response.status === 409 &&
        (await response.json() as {message?: string}).message === '原图已按隐私策略释放，请重新截图提交') {
      throw new Error('原图已按隐私策略释放，请重新截图提交');
    }
    if (!response.ok) throw new Error('请求失败：' + response.status);
    return await response.json() as T;
  }

  probeVision(): Promise<VisionProbe> {
    return this.request('/providers/vision/probe', {});
  }

  /** 传输异常只查回执，不重发含图请求，也不把供应商异常带入 IPC。 */
  async submitVisual(batch: VisualSubmission): Promise<{taskId: string}|'busy'> {
    let receipt: CommandReceipt<'Question.Ask'>;
    try {
      receipt = await this.request('/visual-submissions', batch);
    } catch (error) {
      if (error instanceof Error && error.message === 'MANUAL_BUSY') return 'busy';
      receipt = await this.request<CommandReceipt<'Question.Ask'>>(
          '/commands/' + encodeURIComponent(batch.commandId));
      if (receipt.code !== 'OK' || receipt.sessionId !== batch.sessionId ||
          receipt.commandId !== batch.commandId) throw new Error('回执未确认');
    }
    return {taskId: receipt.result.taskId};
  }

  sessions(): Promise<SessionInfo[]> {
    return this.request('/sessions');
  }

  audioDevices(): Promise<AudioDevices> {
    return this.request('/audio/devices');
  }

  snapshot(id: string): Promise<Snapshot> {
    return this.request('/sessions/' + encodeURIComponent(id) + '/snapshot');
  }

  command<T extends CommandType>(command: CommandEnvelope<T>): Promise<CommandReceipt<T>> {
    return this.request('/commands', command);
  }

  subscribe(id: string, send: (update: StreamUpdate) => void): void {
    this.unsubscribe?.();
    if (!this.base) {
      send({kind: 'connection', connected: false});
      return;
    }
    this.unsubscribe = watchSession(this.base.replace('http:', 'ws:'),
        this.authorization, id, () => this.snapshot(id), send);
  }

  unsubscribeSession(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private reset(): void {
    this.unsubscribeSession();
    clearInterval(this.heartbeat);
    this.base = '';
    this.authorization = '';
    this.restoredEpoch = '';
    this.visionConfigured = false;
    this.child = undefined;
    this.report(null);
  }

  async close(emergency = false): Promise<void> {
    const child = this.child;
    this.reset();
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const pid = child.pid;
    // uv 可能是 Python 的父进程；仅终止 uv 会遗留监听端口与 SQLite 写者。
    await new Promise<void>(resolve => {
      const timeout = setTimeout(() => {
        if (process.platform !== 'win32') {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* 进程组已退出。 */ }
        } else {
          execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {windowsHide: true},
              error => { if (error) child.kill(); });
        }
        setTimeout(resolve, 1000).unref();
      }, emergency ? 0 : 3000);
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
      // 正常退出时等服务排空。紧停已超时则保留父进程句柄，直接按受管 PID 停止整棵树。
      if (!emergency) child.stdin?.end();
    });
  }
}
