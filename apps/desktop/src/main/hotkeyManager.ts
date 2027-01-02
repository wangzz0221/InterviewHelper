/** 快捷键先占用新组合再提交配置，冲突期间保留原紧停键。 */
import {readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import type {Binding, CaptureShortcut, WindowAction} from '../bridge';
import {DEFAULT_KEYS, HotkeyError, isCapture, keyId, validateKeys} from '../hotkeys';

interface Shortcuts {
  register(key: string, callback: () => void): boolean;
  unregister(key: string): void;
}

/** 仅接受动作与组合，界面文案和注册状态不能由磁盘或 IPC 指定。 */
function normalize(input: Binding[]): Binding[] {
  validateKeys(input);
  return DEFAULT_KEYS.map(item => ({
    ...item, accelerator: input.find(entry => entry.action === item.action)!.accelerator,
  }));
}

export class HotkeyManager {
  private bindings = normalize(DEFAULT_KEYS);
  private readonly held = new Map<string, string>();
  private session?: (action: CaptureShortcut) => void;

  constructor(private readonly keys: Shortcuts,
      private readonly dispatch: (action: WindowAction) => void,
      private readonly now = Date.now,
      private readonly file?: string,
      private readonly changed?: (bindings: Binding[]) => void) {}

  snapshot(): Binding[] {
    return this.bindings.map(item => ({...item}));
  }

  register(): Binding[] {
    this.dispose();
    try {
      this.bindings = normalize(this.file ? JSON.parse(readFileSync(this.file, 'utf8')) : DEFAULT_KEYS);
    } catch {
      this.bindings = normalize(DEFAULT_KEYS);
    }
    for (const item of this.bindings) {
      if (!isCapture(item.action)) item.registered = this.acquire(item.accelerator);
    }
    return this.snapshot();
  }

  /** 回调按当前配置查动作，允许互换两个已注册的键而不先释放它们。 */
  private acquire(accelerator: string): boolean {
    const id = keyId(accelerator);
    if (this.held.has(id)) return true;
    let last = -Infinity;
    let previous: Binding|undefined;
    try {
      if (!this.keys.register(accelerator, () => {
        const item = this.bindings.find(entry => entry.registered && keyId(entry.accelerator) === id);
        if (!item) return;
        const time = this.now();
        const quiet = previous === item ? time - last : Infinity;
        last = time;
        previous = item;
        if (isCapture(item.action)) {
          if (quiet >= 350) this.session?.(item.action);
        } else if (quiet >= 650) this.dispatch(item.action);
      })) return false;
      this.held.set(id, accelerator);
      return true;
    } catch {
      return false;
    }
  }

  private releaseUnused(): void {
    const active = new Set(this.bindings.filter(item => item.registered).map(item => keyId(item.accelerator)));
    for (const [id, accelerator] of this.held) {
      if (active.has(id)) continue;
      this.keys.unregister(accelerator);
      this.held.delete(id);
    }
  }

  save(input: Binding[]): Binding[] {
    const next = normalize(input);
    try {
      for (const item of next) {
        // 会话外也短暂试注册截图键，避免下一场面试才发现系统占用。
        if (!this.acquire(item.accelerator)) {
          throw new HotkeyError('快捷键冲突：' + item.label + ' ' + item.accelerator);
        }
        item.registered = !isCapture(item.action) || !!this.session;
      }
      if (this.file) {
        const temp = this.file + '.tmp';
        try {
          writeFileSync(temp, JSON.stringify(next.map(({action, accelerator}) => ({action, accelerator}))));
          renameSync(temp, this.file);
        } catch {
          try { unlinkSync(temp); } catch { /* 临时文件可能未创建。 */ }
          throw new HotkeyError('快捷键配置写入失败，已保留原键位');
        }
      }
      this.bindings = next;
    } finally {
      // 仅释放未被已提交配置引用的键，失败时无需重新争抢旧键。
      this.releaseUnused();
    }
    this.changed?.(this.snapshot());
    return this.snapshot();
  }

  setSession(dispatch?: (action: CaptureShortcut) => void): string[] {
    this.session = dispatch;
    const failed: string[] = [];
    for (const item of this.bindings) {
      if (!isCapture(item.action)) continue;
      item.registered = !!dispatch && this.acquire(item.accelerator);
      if (dispatch && !item.registered) failed.push(item.accelerator);
    }
    this.releaseUnused();
    this.changed?.(this.snapshot());
    return failed;
  }

  dispose(): void {
    this.session = undefined;
    for (const item of this.bindings) item.registered = false;
    this.releaseUnused();
  }
}
