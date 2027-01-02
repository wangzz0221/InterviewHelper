/** 主进程与录制界面共享同一份动作和按键白名单。 */
import {CAPTURE_SHORTCUTS, type Binding, type CaptureShortcut} from './bridge';

export const DEFAULT_KEYS: Binding[] = [
  {action: 'visibility', label: '隐藏 / 显示', accelerator: 'CommandOrControl+Shift+H', registered: false},
  {action: 'passThrough', label: '鼠标穿透', accelerator: 'CommandOrControl+Shift+I', registered: false},
  {action: 'emergency', label: '紧急停止', accelerator: 'CommandOrControl+Alt+X', registered: false},
  {action: 'collapse', label: '折叠 / 展开', accelerator: 'CommandOrControl+Alt+M', registered: false},
  ...CAPTURE_SHORTCUTS.map(([key, action, label]) =>
    ({action, label, accelerator: 'Control+Shift+' + key, registered: false})),
];

export function isCapture(action: Binding['action']): action is CaptureShortcut {
  return CAPTURE_SHORTCUTS.some(([, id]) => id === action);
}

export class HotkeyError extends Error {}

/** 在 Windows 上统一 Ctrl 别名与修饰键顺序，避免同一物理键被重复分配。 */
export function keyId(accelerator: string): string {
  const parts = accelerator.split('+');
  const key = parts.pop()!;
  const modifiers = parts.map(part => part === 'CommandOrControl' ? 'Control' : part);
  if (!modifiers.length) throw new HotkeyError('快捷键至少需要一个修饰键');
  if (modifiers.some(part => !['Control', 'Alt', 'Shift'].includes(part)) ||
      new Set(modifiers).size !== modifiers.length ||
      !/^(?:[A-Z0-9]|F(?:[1-9]|1\d|2[0-4])|Space|Tab|Enter|Backspace|Delete|Insert|Escape|Home|End|PageUp|PageDown|Up|Down|Left|Right)$/.test(key)) {
    throw new HotkeyError('不支持的快捷键组合');
  }
  return [...modifiers.sort(), key].join('+');
}

export function validateKeys(keys: Binding[]): void {
  if (!Array.isArray(keys) || keys.length !== DEFAULT_KEYS.length) {
    throw new HotkeyError('快捷键配置不完整');
  }
  const actions = new Set(DEFAULT_KEYS.map(item => item.action));
  const used = new Set<string>();
  for (const item of keys) {
    if (!item || !actions.delete(item.action) || typeof item.accelerator !== 'string' ||
        item.accelerator.length > 48) throw new HotkeyError('快捷键动作或按键无效');
    const id = keyId(item.accelerator);
    if (used.has(id)) throw new HotkeyError('快捷键重复：' + item.accelerator);
    used.add(id);
  }
}
