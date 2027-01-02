/** 使用可控的系统注册表，核验失败时旧回调从未释放。 */
import {mkdtempSync, readFileSync, rmdirSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {DEFAULT_KEYS, validateKeys} from '../src/hotkeys';
import {HotkeyManager} from '../src/main/hotkeyManager';

it('拒绝裸键、重复修饰键、非法键、伪造动作和跨类别同键', () => {
  const keys = structuredClone(DEFAULT_KEYS);
  for (const accelerator of ['H', 'Alt+Alt+H', 'Shift+Bad', 'CommandOrControl+Shift+F']) {
    keys[0].accelerator = accelerator;
    expect(() => validateKeys(keys)).toThrow();
  }
  keys[0] = {...DEFAULT_KEYS[0], action: 'show'};
  expect(() => validateKeys(keys)).toThrow();
});

it('保存后重启恢复，截图热键冲突时回滚新键并持续保留原紧停键', () => {
  const directory = mkdtempSync(join(tmpdir(), 'shida-keys-'));
  const file = join(directory, 'hotkeys.json');
  const held = new Map<string, () => void>();
  const dispatch = vi.fn();
  const create = () => new HotkeyManager({
    register(key, callback) {
      if (held.has(key) || key === 'Alt+F9') return false;
      held.set(key, callback);
      return true;
    },
    unregister: key => held.delete(key),
  }, dispatch, Date.now, file);
  try {
    const first = create();
    const keys = first.register();
    keys[2].accelerator = 'Alt+F7';
    keys[4].accelerator = 'Alt+F6';
    const saved = first.save(keys);
    expect(held.size).toBe(4);
    first.dispose();
    const second = create();
    expect(second.register()).toEqual(saved);
    const capture = vi.fn();
    second.setSession(capture);
    held.get('Alt+F6')!();
    expect(capture).toHaveBeenCalledWith('full');
    const before = readFileSync(file, 'utf8');
    const stop = held.get('Alt+F7');
    keys[2].accelerator = 'Alt+F8';
    keys[4].accelerator = 'Alt+F9';
    expect(() => second.save(keys)).toThrow('冲突');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(held.has('Alt+F8')).toBe(false);
    expect(held.get('Alt+F7')).toBe(stop);
    held.get('Alt+F7')!();
    expect(dispatch).toHaveBeenCalledWith('emergency');
    expect(second.save(DEFAULT_KEYS).every(item => item.registered)).toBe(true);
    second.dispose();
  } finally {
    try { unlinkSync(file); } catch { /* 保存失败时没有目标文件。 */ }
    rmdirSync(directory);
  }
});
