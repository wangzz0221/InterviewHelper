/** 使用可变显示器与无响应后端验证窗口状态机，不把模拟结果当作平台验收。 */
import {describe, expect, it, vi} from 'vitest';
import {WindowManager} from '../src/main/windowManager';
import {HotkeyManager} from '../src/main/hotkeyManager';

function fixture() {
  const main = {id: 1, workArea: {x: 0, y: 20, width: 1000, height: 700}};
  const external = {id: 2, workArea: {x: 1000, y: 0, width: 1920, height: 1080}};
  const displays = [main, external];
  const cursor = {x: 0, y: 0};
  const getCursorScreenPoint = vi.fn(() => cursor);
  let bounds = {...external.workArea};
  const win = {
    getBounds: () => bounds,
    setBounds: (next: typeof bounds) => { bounds = next; },
    hide: vi.fn(), show: vi.fn(), focus: vi.fn(), minimize: vi.fn(), restore: vi.fn(),
    isMinimized: () => false, maximize: vi.fn(), unmaximize: vi.fn(), isMaximized: () => false,
    setIgnoreMouseEvents: vi.fn(), setContentProtection: vi.fn(), setAlwaysOnTop: vi.fn(),
    setMinimumSize: vi.fn(), setResizable: vi.fn(),
  };
  const notify = vi.fn();
  const stop = vi.fn(() => new Promise<void>(() => {}));
  const manager = new WindowManager(win, {
    getPrimaryDisplay: () => main, getAllDisplays: () => displays,
    getCursorScreenPoint,
    getDisplayMatching: rect => rect.x >= 1000 && displays.length > 1 ? external : main,
  }, notify, stop);
  manager.control('show');
  return {manager, win, displays, external, notify, stop, cursor, getCursorScreenPoint};
}

describe('单业务窗口', () => {
  it('WIN-01/05 保护请求、显隐、穿透、折叠再展开保留精简布局', () => {
    const {manager, win} = fixture();
    expect(win.setContentProtection).toHaveBeenCalledWith(true);
    manager.control('compact');
    expect(win.getBounds()).toMatchObject({width: 520, height: 540});
    manager.control('passThrough');
    manager.control('collapse');
    expect(manager.snapshot().layout).toBe('collapsed');
    manager.control('visibility');
    expect(win.hide).toHaveBeenCalledOnce();
    manager.control('visibility');
    expect(win.show).toHaveBeenCalledTimes(2);
    manager.control('collapse');
    expect(manager.snapshot()).toMatchObject({visible: true, layout: 'compact', passThrough: true});
    manager.control('restoreClick');
    expect(win.setIgnoreMouseEvents.mock.calls).toEqual([[true, {forward: true}], [false]]);
  });

  it('WIN-05 工具条临时恢复点击，离开恢复转发，点击关闭后迟到消息无效', () => {
    const {manager, win, notify} = fixture();
    manager.control('passThrough');
    expect(win.setIgnoreMouseEvents).toHaveBeenCalledWith(true, {forward: true});
    notify.mockClear();
    manager.setInteractiveZone(true);
    expect(manager.snapshot().passThrough).toBe(true);
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    manager.setInteractiveZone(true);
    manager.setInteractiveZone(false);
    expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, {forward: true});
    expect(notify).not.toHaveBeenCalled();
    manager.setInteractiveZone(true);
    manager.control('passThrough');
    manager.setInteractiveZone(false);
    expect(manager.snapshot().passThrough).toBe(false);
    expect(win.setIgnoreMouseEvents.mock.calls).toEqual([
      [true, {forward: true}], [false], [true, {forward: true}], [false], [false],
    ]);
  });

  it('WIN-05 漏报时按布局高度和窗口边界补命中，隐藏、紧停和退出穿透停止轮询', () => {
    vi.useFakeTimers();
    try {
      const {manager, win, cursor, getCursorScreenPoint} = fixture();
      manager.control('passThrough');
      for (const [layout, height] of [
        ['normal', 42], ['workbench', 92], ['compact', 118], ['collapsed', 52],
      ] as const) {
        manager.control(layout);
        const {x, y, width} = win.getBounds();
        cursor.x = x + width - 1;
        cursor.y = y + height - 1;
        vi.advanceTimersByTime(60);
        expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
        cursor.y++;
        vi.advanceTimersByTime(60);
        expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, {forward: true});
        expect(vi.getTimerCount()).toBe(1);
      }
      manager.control('hide');
      getCursorScreenPoint.mockClear();
      vi.advanceTimersByTime(300);
      expect(getCursorScreenPoint).not.toHaveBeenCalled();
      manager.control('show');
      expect(vi.getTimerCount()).toBe(1);
      manager.control('restoreClick');
      expect(vi.getTimerCount()).toBe(0);
      manager.control('passThrough');
      manager.control('emergency');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('WIN-02 同屏移动使用相对位置，拔屏后归入主工作区', () => {
    const {win, manager, external, displays} = fixture();
    manager.control('workbench');
    win.setBounds({x: 1120, y: 60, width: 1150, height: 740});
    manager.control('hide');
    external.workArea.x += 200;
    manager.control('show');
    expect(win.getBounds().x).toBe(1320);
    manager.control('hide');
    displays.pop();
    manager.control('show');
    expect(win.getBounds()).toEqual({x: 0, y: 20, width: 1000, height: 700});
    expect(manager.snapshot().layout).toBe('workbench');
  });

  it('WIN-02 仍连接但超出边界时校正，保留小窗口尺寸', () => {
    const {manager, win} = fixture();
    win.setBounds({x: 2900, y: -20, width: 520, height: 540});
    manager.control('hide');
    manager.control('show');
    expect(win.getBounds()).toEqual({x: 480, y: 20, width: 520, height: 540});
  });

  it('WIN-04/IPC-03 后端一直挂起，先隐藏、退出穿透、通知停机，再发取消', () => {
    const {manager, win, notify, stop} = fixture();
    manager.started();
    manager.control('passThrough');
    manager.control('emergency');
    expect(manager.snapshot()).toMatchObject({visible: false, passThrough: false, stopped: true});
    expect(win.hide).toHaveBeenCalledBefore(stop);
    expect(win.setIgnoreMouseEvents.mock.invocationCallOrder.at(-1))
        .toBeLessThan(notify.mock.invocationCallOrder.at(-1)!);
    expect(notify.mock.invocationCallOrder.at(-1)).toBeLessThan(stop.mock.invocationCallOrder[0]);
    manager.control('show');
    expect(manager.snapshot().stopped).toBe(true);
  });

  it('WIN-06 分别上报返回失败和抛错的热键，持续按住只触发一次', () => {
    let time = 0;
    const dispatch = vi.fn();
    const callbacks = new Map<string, () => void>();
    const keys = {
      register: (key: string, fn: () => void) => {
        if (key.endsWith('I')) return false;
        if (key.endsWith('M')) throw new Error('占用');
        callbacks.set(key, fn);
        return true;
      },
      unregister: vi.fn(),
    };
    const hotkeys = new HotkeyManager(keys, dispatch, () => time);
    expect(hotkeys.register().map(key => key.registered)).toEqual(
        [true, false, true, false, false, false, false, false, false]);
    const hide = callbacks.get('CommandOrControl+Shift+H')!;
    for (; time < 3000; time += 50) hide();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('visibility');
    callbacks.get('CommandOrControl+Alt+X')!();
    time += 700;
    hide();
    expect(dispatch.mock.calls).toEqual([['visibility'], ['emergency'], ['visibility']]);
    hotkeys.dispose();
    expect(keys.unregister).toHaveBeenCalledTimes(2);
  });
});
