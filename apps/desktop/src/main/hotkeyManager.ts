/** 按键、按钮和托盘均分派窗口动作；单项失败不能阻止紧停键注册。 */
import type {Binding, WindowAction} from '../bridge';

const defaults: Array<Omit<Binding, 'registered'>> = [
  {action: 'visibility', label: '隐藏 / 显示', accelerator: 'CommandOrControl+Shift+H'},
  {action: 'passThrough', label: '鼠标穿透', accelerator: 'CommandOrControl+Shift+I'},
  {action: 'emergency', label: '紧急停止', accelerator: 'CommandOrControl+Alt+X'},
  {action: 'collapse', label: '折叠 / 展开', accelerator: 'CommandOrControl+Alt+M'},
];

interface Shortcuts {
  register(key: string, callback: () => void): boolean;
  unregister(key: string): void;
}

export class HotkeyManager {
  private bindings: Binding[] = [];

  constructor(private readonly keys: Shortcuts,
      private readonly dispatch: (action: WindowAction) => void,
      private readonly now = Date.now) {}

  register(): Binding[] {
    this.dispose();
    this.bindings = defaults.map(binding => {
      let last = -Infinity;
      let registered = false;
      try {
        registered = this.keys.register(binding.accelerator, () => {
          // 全局快捷键没有抬键事件；每个重复信号都续期，按住不会周期翻转。
          const time = this.now();
          const quiet = time - last;
          last = time;
          if (quiet >= 650) this.dispatch(binding.action);
        });
      } catch {
        registered = false;
      }
      return {...binding, registered};
    });
    return this.bindings;
  }

  dispose(): void {
    for (const key of this.bindings) {
      if (key.registered) this.keys.unregister(key.accelerator);
    }
    this.bindings = [];
  }
}
