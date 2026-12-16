/** 所有屏幕、窗口和传输均为内存替身，不启动 Electron 或访问用户目录。 */
import {afterEach, expect, it, vi} from 'vitest';
import {CaptureCoordinator, type Frame, type Target} from '../src/main/captureCoordinator';
import {HotkeyManager} from '../src/main/hotkeyManager';
import {CoreSupervisor} from '../src/main/coreSupervisor';
import {WindowManager} from '../src/main/windowManager';
import type {Rectangle} from 'electron';
import type {VisualSubmission} from '@shida/contracts';

const electron = vi.hoisted(() => ({
  screen: {getPrimaryDisplay: vi.fn(), getAllDisplays: vi.fn()},
  desktopCapturer: {getSources: vi.fn()},
  BrowserWindow: vi.fn(),
}));
vi.mock('electron', () => electron);

const area = {x: 20, y: 40, width: 200, height: 100};
const screens: Target[] = [1.25, 1.5].map((scaleFactor, id) => ({
  id, scaleFactor, primary: !id, label: '屏 ' + id,
  width: 1200 * scaleFactor, height: 800 * scaleFactor,
  bounds: {x: -1200 * id, y: 0, width: 1200, height: 800},
}));
const frame = (value = 1) => ({png: Buffer.from([value]), width: 4, height: 4});

function fixture() {
  let count = 0;
  const ports = {
    displays: () => screens,
    select: vi.fn(async (): Promise<Rectangle|null> => area),
    permission: vi.fn(async (): Promise<{configured: boolean; grant?: number; recipient: string; manualBusy?: boolean}> =>
      ({configured: true, grant: 2, recipient: 'host (model)'})),
    grab: vi.fn(async (_target: Target, _area?: Rectangle): Promise<Frame> => frame(++count)),
    closeSelector: vi.fn(), changed: vi.fn(),
    submit: vi.fn(async (_batch: VisualSubmission): Promise<'accepted'|'busy'> => 'accepted'),
  };
  const capture = new CaptureCoordinator(ports);
  capture.setSession('s');
  capture.setVisible(true);
  return {capture, ...ports};
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('VIS-01 主进程按 display_id 匹配乱序屏幕，先裁剪再缩放编码', async () => {
  const {grabScreen, targets} = await import('../src/main/regionSelector');
  const large = {...screens[1], bounds: {x: -2560, y: 0, width: 2560, height: 1440}};
  electron.screen.getAllDisplays.mockReturnValue([screens[0], large]);
  electron.screen.getPrimaryDisplay.mockReturnValue(screens[0]);
  const png = Buffer.from([12]);
  const out = {getSize: () => ({width: 2048, height: 1024}), toPNG: vi.fn(() => png)};
  const cropped = {getSize: () => ({width: 3000, height: 1500}), resize: vi.fn(() => out)};
  const source = {isEmpty: () => false, getSize: () => ({width: 3840, height: 2160}),
    crop: vi.fn(() => cropped)};
  electron.desktopCapturer.getSources.mockResolvedValue([
    {display_id: '1', thumbnail: source}, {display_id: '0', thumbnail: null},
  ]);
  const crop = {x: 100, y: 200, width: 3000, height: 1500};
  expect(await grabScreen(targets()[1], crop)).toEqual({...out.getSize(), png});
  expect(electron.desktopCapturer.getSources).toHaveBeenCalledWith({
    types: ['screen'], thumbnailSize: {width: 3840, height: 2160},
  });
  expect(source.crop).toHaveBeenCalledWith(crop);
  expect(cropped.resize).toHaveBeenCalledWith({width: 2048});
  electron.desktopCapturer.getSources.mockResolvedValue([{display_id: '0', thumbnail: source}]);
  await expect(grabScreen(targets()[1], crop)).rejects.toThrow('目标屏不可用');
});

it('VIS-01/07 选区窗先请求保护再显示，关闭同步销毁且迟到矩形无效', async () => {
  const {RegionSelectorWindow} = await import('../src/main/regionSelector');
  let closed!: () => void;
  const win = {
    setContentProtection: vi.fn(), setBounds: vi.fn(), show: vi.fn(), loadURL: vi.fn(),
    isDestroyed: () => false, destroy: vi.fn(() => closed()),
    once: (_: string, callback: () => void) => { closed = callback; },
    webContents: {on: vi.fn(), setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(() => new Promise(() => {}))},
  };
  electron.BrowserWindow.mockImplementation(function() { return win; });
  const selector = new RegionSelectorWindow();
  const pending = selector.select(screens[1]);
  await Promise.resolve();
  expect(electron.BrowserWindow).toHaveBeenCalledWith(expect.objectContaining({
    frame: false, skipTaskbar: true, transparent: true, alwaysOnTop: true,
    webPreferences: expect.objectContaining({sandbox: true, nodeIntegration: false, contextIsolation: true}),
  }));
  expect(win.setContentProtection).toHaveBeenCalledWith(true);
  expect(win.setContentProtection).toHaveBeenCalledBefore(win.show);
  expect(win.setBounds).toHaveBeenCalledWith(screens[1].bounds);
  selector.close();
  expect(win.destroy).toHaveBeenCalledOnce();
  await expect(pending).resolves.toBeNull();
});

it('VIS-01/03 锁屏、混合 DPI 和区域松手直发，状态无图片', async () => {
  const {capture, grab, submit, changed} = fixture();
  await capture.run('full');
  expect(grab).toHaveBeenCalledWith(screens[0], undefined);
  await capture.run('region');
  expect(grab).toHaveBeenCalledWith(screens[0], {x: 25, y: 50, width: 250, height: 125});
  capture.selectDisplay(1);
  await capture.run('region');
  expect(grab).toHaveBeenCalledWith(screens[1], {x: 30, y: 60, width: 300, height: 150});
  expect(submit).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(changed.mock.calls)).not.toMatch(/png|images|dataBase64|Buffer/);
});

it('VIS-01/07 取消、空框、越界和隐藏都不能退回整屏', async () => {
  const {capture, grab, submit, select, closeSelector} = fixture();
  for (const box of [null, {...area, width: 11}, {...area, x: -1}, {...area, y: 780}]) {
    select.mockResolvedValueOnce(box);
    await capture.run('region');
  }
  let finish!: (area: Rectangle) => void;
  select.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const pending = capture.run('region');
  await Promise.resolve();
  closeSelector.mockClear();
  capture.setVisible(false);
  expect(closeSelector).toHaveBeenCalledOnce();
  finish(area);
  await pending;
  expect(grab).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(capture.state().queuedCount).toBe(0);
});

it('VIS-02 连续一张也不直发，撤回、补拍和双击整批只交一次', async () => {
  const {capture, submit, grab} = fixture();
  for (const action of ['multi', 'full', 'region', 'undo', 'multi'] as const) await capture.run(action);
  expect(submit).not.toHaveBeenCalled();
  await Promise.all([capture.run('send'), capture.run('send')]);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0][0].images.map(i => i.dataBase64)).toEqual(['AQ==', 'Ag==', 'BA==']);
  for (let i = 0; i < 5; ++i) await capture.run('multi');
  expect(grab).toHaveBeenCalledTimes(8);
  expect(capture.state().queuedCount).toBe(4);
  await capture.run('send');
  expect(submit.mock.calls[1][0].images[0].dataBase64).toBe('BQ==');
});

it('VIS-03 缺槽位或缺授权不取图，重选目标前禁止取图', async () => {
  const {capture, grab, permission} = fixture();
  permission.mockResolvedValueOnce({configured: false, recipient: ''})
      .mockResolvedValueOnce({configured: true, recipient: 'host (model)'});
  await capture.run('full');
  expect(capture.state().message).toContain('配置视觉模型');
  await capture.run('region');
  expect(capture.state().phase).toBe('grant');
  capture.displayChanged(0);
  await capture.run('full');
  expect(grab).not.toHaveBeenCalled();
  capture.selectDisplay(0);
  await capture.run('full');
  expect(grab).toHaveBeenCalledOnce();
});

it('VIS-05 热插拔、切题和停机丢弃迟到帧与回包，五分钟清零', async () => {
  vi.useFakeTimers();
  const {capture, grab, submit} = fixture();
  const late = frame();
  grab.mockImplementationOnce(async () => { capture.displayChanged(0); return late; });
  await capture.run('full');
  expect(late.png[0]).toBe(0);
  expect(submit).not.toHaveBeenCalled();
  capture.selectDisplay(1);
  const queued = frame();
  grab.mockResolvedValueOnce(queued);
  await capture.run('multi');
  vi.advanceTimersByTime(300000);
  expect(queued.png[0]).toBe(0);
  await capture.run('multi');
  capture.clear();
  expect(capture.state().queuedCount).toBe(0);
  submit.mockImplementationOnce(async () => { capture.setSession(); return 'busy'; });
  await capture.run('full');
  expect(capture.state().held).toBe(false);
});

it('VIS-07 已知手动忙的截图留在主进程，主动发送时才传输一次', async () => {
  const {capture, permission, submit} = fixture();
  permission.mockResolvedValueOnce({configured: true, grant: 2, recipient: 'host', manualBusy: true});
  await capture.run('full');
  expect(submit).not.toHaveBeenCalled();
  expect(capture.state().held).toBe(true);
  await capture.run('release');
  expect(submit).toHaveBeenCalledOnce();
});

it('VIS-07 待发不自动补发，只有明确替换才取消上题', async () => {
  vi.useFakeTimers();
  const {capture, submit} = fixture();
  submit.mockResolvedValueOnce('busy').mockResolvedValueOnce('busy');
  await capture.run('full');
  vi.advanceTimersByTime(240000);
  await capture.run('send');
  expect(submit).toHaveBeenCalledOnce();
  expect(capture.state().held).toBe(true);
  await capture.run('release');
  await capture.run('replace');
  expect(submit.mock.calls.map(([b]) => b.replaceRunningManual)).toEqual([false, false, true]);
  expect(new Set(submit.mock.calls.map(([b]) => b.batchId)).size).toBe(1);
  expect(capture.state().queuedCount).toBe(0);
});

it('IPC-01 提交超时只查原回执', async () => {
  const core = new CoreSupervisor(() => {});
  Object.assign(core, {base: 'http://127.0.0.1:1'});
  const request = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({
    ok: true, json: async () => ({code: 'OK', commandId: 'c', sessionId: 's'}),
  });
  vi.stubGlobal('fetch', request);
  await core.submitVisual({sessionId: 's', commandId: 'c', batchId: 'b', grantVersion: 1,
    images: [{mimeType: 'image/png', width: 1, height: 1, dataBase64: 'AA=='}]});
  expect(request.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
    ['http://127.0.0.1:1/v1/visual-submissions', 'POST'],
    ['http://127.0.0.1:1/v1/commands/c', 'GET'],
  ]);
  expect(request.mock.calls[1][1].body).toBeUndefined();
});

it('WIN-06 会话结束只释放五个临时热键', () => {
  const keys = {register: vi.fn(() => true), unregister: vi.fn()};
  const manager = new HotkeyManager(keys, vi.fn());
  manager.register();
  manager.setSession(vi.fn());
  expect(keys.register).toHaveBeenCalledTimes(9);
  manager.setSession();
  expect(keys.unregister.mock.calls.flat()).toEqual(
      ['F', 'A', 'M', 'Enter', 'Backspace'].map(key => 'Control+Shift+' + key));
  manager.dispose();
  expect(keys.unregister).toHaveBeenCalledTimes(9);
});

it('UI-05 受工作区限制，手动恢复本题不再扩，下道普通题自动复原', () => {
  const display = {id: 1, workArea: screens[1].bounds};
  let bounds = {...display.workArea};
  const win = {
    getBounds: () => bounds, setBounds: (next: Rectangle) => { bounds = next; },
    isMinimized: () => false, isMaximized: () => false, setAlwaysOnTop: vi.fn(),
    setResizable: vi.fn(), setMinimumSize: vi.fn(), setIgnoreMouseEvents: vi.fn(),
    setContentProtection: vi.fn(), hide: vi.fn(), show: vi.fn(), focus: vi.fn(), restore: vi.fn(),
    minimize: vi.fn(), maximize: vi.fn(), unmaximize: vi.fn(),
  };
  const manager = new WindowManager(win, {getAllDisplays: () => [display],
    getDisplayMatching: () => display, getPrimaryDisplay: () => display,
    getCursorScreenPoint: () => ({x: 0, y: 0})}, vi.fn(), async () => {});
  manager.control('show');
  manager.control('compact');
  const original = bounds;
  manager.setCodingWidth(true, 'q');
  expect(bounds.width).toBe(original.width + 240);
  manager.restoreCodingWidth();
  manager.setCodingWidth(true, 'q');
  expect(bounds).toEqual(original);
  manager.setCodingWidth(true, 'next');
  expect(bounds.width).toBe(760);
  manager.setCodingWidth(false, 'normal');
  expect(bounds).toEqual(original);
  manager.control('workbench');
  bounds = {...bounds, width: 1099};
  manager.setCodingWidth(true, 'other');
  expect(bounds.width).toBe(1200);
  expect(bounds.x).toBe(-1200);
});
