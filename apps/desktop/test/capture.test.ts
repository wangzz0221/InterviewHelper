/** 所有屏幕、窗口和传输均为内存替身，不启动 Electron 或访问用户目录。 */
import {afterEach, expect, it, vi} from 'vitest';
import {CaptureCoordinator, physicalRect, type Frame, type Target} from '../src/main/captureCoordinator';
import {HotkeyManager} from '../src/main/hotkeyManager';
import {CoreSupervisor} from '../src/main/coreSupervisor';
import {WindowManager} from '../src/main/windowManager';
import type {Rectangle} from 'electron';
import {SCHEMA_VERSION, type VisualSubmission} from '@shida/contracts';
import type {StreamUpdate} from '../src/bridge';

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
const frame = (value = 1): Frame => ({
  bytes: Buffer.from([value]), mimeType: 'image/jpeg', width: 4, height: 4,
});

function fixture() {
  let count = 0;
  const ports = {
    displays: () => screens,
    select: vi.fn(async (): Promise<Rectangle|null> => area),
    visionReady: vi.fn(() => true),
    grab: vi.fn(async (_target: Target, _area?: Rectangle): Promise<Frame> => frame(++count)),
    closeSelector: vi.fn(), changed: vi.fn(),
    submit: vi.fn(async (_batch: VisualSubmission): Promise<{taskId: string}|'busy'> => ({taskId: 't'})),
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
  const bytes = Buffer.from([12]);
  const out = {getSize: () => ({width: 1600, height: 800}), toJPEG: vi.fn(() => bytes)};
  const cropped = {getSize: () => ({width: 3000, height: 1500}), resize: vi.fn(() => out)};
  const source = {isEmpty: () => false, getSize: () => ({width: 3840, height: 2160}),
    crop: vi.fn(() => cropped)};
  electron.desktopCapturer.getSources.mockResolvedValue([
    {display_id: '1', thumbnail: source}, {display_id: '0', thumbnail: null},
  ]);
  const crop = {x: 100, y: 200, width: 3000, height: 1500};
  expect(await grabScreen(targets()[1], crop)).toEqual({...out.getSize(), bytes, mimeType: 'image/jpeg'});
  expect(out.toJPEG).toHaveBeenCalledWith(85);
  expect(electron.desktopCapturer.getSources).toHaveBeenCalledWith({
    types: ['screen'], thumbnailSize: {width: 3840, height: 2160},
  });
  expect(source.crop).toHaveBeenCalledWith(crop);
  expect(cropped.resize).toHaveBeenCalledWith({width: 1600});
  electron.desktopCapturer.getSources.mockResolvedValue([{display_id: '0', thumbnail: source}]);
  await expect(grabScreen(targets()[1], crop)).rejects.toThrow('目标屏不可用');
  electron.desktopCapturer.getSources.mockResolvedValue([
    {display_id: '', thumbnail: source}, {display_id: '', thumbnail: source},
  ]);
  await expect(grabScreen(targets()[1], crop)).rejects.toThrow('目标屏不可用');
  expect(source.crop).toHaveBeenCalledOnce();
});

it('VIS-01 全屏直接请求最终尺寸，返回目标图后只编码一次', async () => {
  const {grabScreen, targets} = await import('../src/main/regionSelector');
  const display = {...screens[0], scaleFactor: 1.5, bounds: {x: 0, y: 0, width: 2560, height: 1440}};
  electron.screen.getAllDisplays.mockReturnValue([display]);
  electron.screen.getPrimaryDisplay.mockReturnValue(display);
  const toJPEG = vi.fn(() => Buffer.from([1]));
  const thumbnail = {isEmpty: () => false, getSize: () => ({width: 1600, height: 900}), toJPEG};
  electron.desktopCapturer.getSources.mockResolvedValue([{display_id: '0', thumbnail}]);
  await grabScreen(targets()[0]);
  expect(electron.desktopCapturer.getSources).toHaveBeenLastCalledWith({
    types: ['screen'], thumbnailSize: {width: 1600, height: 900},
  });
  expect(toJPEG).toHaveBeenCalledOnce();
  expect(toJPEG).toHaveBeenCalledWith(80);
});

it.each([1600, 2400])('VIS-01 竖屏长边 %i 像素，仅超限才缩放', async height => {
  const {grabScreen, targets} = await import('../src/main/regionSelector');
  const display = {...screens[0], scaleFactor: 1, bounds: {x: 0, y: 0, width: height / 2, height}};
  electron.screen.getAllDisplays.mockReturnValue([display]);
  electron.screen.getPrimaryDisplay.mockReturnValue(display);
  const toJPEG = vi.fn(() => Buffer.from([1]));
  const resize = vi.fn(() => ({getSize: () => ({width: 800, height: 1600}), toJPEG}));
  const thumbnail = {isEmpty: () => false, getSize: () => display.bounds, resize, toJPEG};
  electron.desktopCapturer.getSources.mockResolvedValue([{display_id: '0', thumbnail}]);
  expect(await grabScreen(targets()[0])).toMatchObject({width: 800, height: 1600, mimeType: 'image/jpeg'});
  if (height === 1600) expect(resize).not.toHaveBeenCalled();
  else expect(resize).toHaveBeenCalledWith({height: 1600});
  expect(electron.desktopCapturer.getSources).toHaveBeenLastCalledWith({
    types: ['screen'], thumbnailSize: {width: 800, height: 1600},
  });
  expect(toJPEG).toHaveBeenCalledWith(80);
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

it('连拍计时排除撤回帧和用户操作间隔，换场后清空', async () => {
  vi.useFakeTimers();
  const {capture, grab, submit} = fixture();
  grab.mockImplementation(async () => { vi.advanceTimersByTime(24); return frame(); });
  submit.mockImplementation(async () => { vi.advanceTimersByTime(12); return {taskId: 't'}; });
  await capture.run('multi');
  vi.advanceTimersByTime(2000);
  await capture.run('multi');
  await capture.run('undo');
  await capture.run('send');
  expect(capture.state()).toMatchObject({timing: {grabMs: 24, submitMs: 12, base64Size: 4}});
  capture.setSession('another');
  expect(capture.state()).not.toHaveProperty('timing.grabMs');
});

it.each([true, false])('首字早于回执 %s，仅计入本场本题首次正文', async early => {
  vi.useFakeTimers();
  const {capture, submit} = fixture();
  const delta = (sessionId: string, taskId: string, text = '正文'): StreamUpdate => ({
    kind: 'delta', event: {type: 'Answer.Delta', sessionId, serviceEpoch: 'e', eventId: 'event',
      occurredAt: '', schemaVersion: SCHEMA_VERSION, payload: {taskId, questionId: 'q',
        questionVersionId: 'v', questionRevision: 1, answerVersionId: 'a', delta: text, fromSeq: 1,
        deltaSeq: 1, citations: [], attempt: 1, contentFormat: 'markdown', status: 'running'}},
  });
  submit.mockImplementation(async () => {
    vi.advanceTimersByTime(5);
    if (early) capture.observe(delta('s', 't'));
    vi.advanceTimersByTime(5);
    return {taskId: 't'};
  });
  await capture.run('full');
  capture.observe(delta('old', 't'));
  capture.observe(delta('s', 'other'));
  capture.observe(delta('s', 't', ' '));
  vi.advanceTimersByTime(800);
  capture.observe(delta('s', 't'));
  vi.advanceTimersByTime(5);
  capture.observe(delta('s', 't'));
  expect(capture.state().timing).toEqual({grabMs: 0, submitMs: 10, base64Size: 4, firstMs: early ? 5 : 810});
});

it('首段被合入快照时，空回答不计时，有正文后立刻记录', async () => {
  vi.useFakeTimers();
  const {capture} = fixture();
  await capture.run('full');
  const update: StreamUpdate = {kind: 'snapshot', snapshot: {
    sessionId: 's', serviceEpoch: 'e', scenario: 'general', status: 'active', startedAt: '',
    committedSeq: 2, questionCount: 1, triggerMode: 'auto', grants: [], tracks: [], segments: [],
    candidates: [], translations: {}, translation: {enabled: false, source: 'system', targetLanguage: 'zh-CN'},
    questions: [{questionId: 'q', versions: [{text: '', questionVersionId: 'v', questionRevision: 1,
      answers: [{questionId: 'q', questionVersionId: 'v', questionRevision: 1, taskId: 't',
        answerVersionId: 'a', deltaSeq: 0, citations: [], attempt: 1, contentFormat: 'markdown',
        status: 'running', sourceText: ''}]}]}],
  }};
  capture.observe(update);
  vi.advanceTimersByTime(57);
  update.snapshot.questions[0].versions[0].answers[0].sourceText = '第一段';
  capture.observe(update);
  expect(capture.state().timing?.firstMs).toBe(57);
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
  expect(JSON.stringify(changed.mock.calls)).not.toMatch(/png|jpeg|images|bytes|dataBase64|Buffer/);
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

it('普通隐藏的整组热键实际取图、框选、连拍、撤回和发送，渲染器和最小化仍被拒绝', async () => {
  const {capture, grab, submit, select} = fixture();
  const callbacks = new Map<string, () => void>();
  const keys = new HotkeyManager({register: (name, handler) => {
    callbacks.set(name, handler); return true;
  }, unregister: name => callbacks.delete(name)}, () => {});
  keys.setSession(action => { void capture.shortcut(action); });
  capture.setVisible(false, true);
  await capture.run('full');
  await capture.run('region');
  expect(grab).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  callbacks.get('Control+Shift+F')!();
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0][0].images).toHaveLength(1);
  callbacks.get('Control+Shift+M')!();
  await vi.waitFor(() => expect(capture.state().queuedCount).toBe(1));
  callbacks.get('Control+Shift+A')!();
  await vi.waitFor(() => expect(capture.state().queuedCount).toBe(2));
  expect(select).toHaveBeenCalledOnce();
  expect(grab.mock.calls.at(-1)?.[1]).toEqual(physicalRect(screens[0], area));
  callbacks.get('Control+Shift+Backspace')!();
  expect(capture.state().queuedCount).toBe(1);
  callbacks.get('Control+Shift+Enter')!();
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1][0].images.map(item => item.dataBase64)).toEqual(['Ag==']);
  await vi.waitFor(() => expect(capture.state().queuedCount).toBe(0));
  capture.setVisible(false);
  await capture.shortcut('full');
  expect(grab).toHaveBeenCalledTimes(3);
});

it('隐藏继续连拍，重新显示或紧停后迟到的画面清零', async () => {
  const {capture, grab, submit} = fixture();
  await capture.run('multi');
  capture.setVisible(false, true);
  await capture.shortcut('full');
  expect(capture.state().queuedCount).toBe(2);
  capture.clear();
  for (const stop of [false, true]) {
    capture.setVisible(false, true);
    const image = frame();
    grab.mockResolvedValueOnce(image);
    const pending = capture.shortcut('full');
    if (stop) capture.setSession();
    else capture.setVisible(true);
    await pending;
    expect(image.bytes[0]).toBe(0);
  }
  await capture.shortcut('full');
  expect(grab).toHaveBeenCalledTimes(4);
  expect(submit).not.toHaveBeenCalled();
});

it('隐藏后可主动重试待发批次，撤回后生成新批次且不覆盖上一题', async () => {
  const {capture, submit} = fixture();
  capture.setVisible(false, true);
  submit.mockResolvedValueOnce('busy').mockResolvedValueOnce('busy');
  await capture.shortcut('multi');
  await capture.shortcut('region');
  await capture.shortcut('send');
  expect(capture.state().held).toBe(true);
  await capture.shortcut('send');
  expect(submit.mock.calls[1][0].batchId).toBe(submit.mock.calls[0][0].batchId);
  await capture.shortcut('undo');
  expect(capture.state()).toMatchObject({queuedCount: 1, held: false});
  await capture.shortcut('send');
  expect(submit.mock.calls[2][0].batchId).not.toBe(submit.mock.calls[1][0].batchId);
  expect(submit.mock.calls[2][0].images).toHaveLength(1);
  expect(submit.mock.calls.every(([batch]) => !batch.replaceRunningManual)).toBe(true);
  expect(capture.state().queuedCount).toBe(0);
});

it('普通隐藏保留已有连拍，结束会话时清空且不发送', async () => {
  const {capture, submit} = fixture();
  await capture.run('multi');
  capture.setVisible(false);
  capture.setVisible(true);
  expect(capture.state().queuedCount).toBe(1);
  capture.setSession(undefined);
  expect(capture.state().queuedCount).toBe(0);
  expect(submit).not.toHaveBeenCalled();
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

it('VIS-03 缺槽位或显示器变化不取图，已配置立即框选、默认直发', async () => {
  const {capture, grab, select, submit, visionReady} = fixture();
  visionReady.mockReturnValueOnce(false).mockReturnValueOnce(false);
  await capture.run('full');
  expect(capture.state().message).toContain('配置视觉模型');
  await capture.run('region');
  expect(select).not.toHaveBeenCalled();
  capture.displayChanged(0);
  await capture.run('full');
  expect(grab).not.toHaveBeenCalled();
  capture.selectDisplay(0);
  const pending = capture.run('region');
  // 不让出一次微任务，确保选区前不会阻塞等待网络或会话快照。
  expect(select).toHaveBeenCalledOnce();
  await pending;
  expect(grab).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0][0]).not.toHaveProperty('grantVersion');
  expect(submit.mock.calls[0][0].images[0].mimeType).toBe('image/jpeg');
  expect(capture.state().phase).toBe('idle');
});

it('VIS-05 热插拔、切题和停机丢弃迟到帧与回包，五分钟清零', async () => {
  vi.useFakeTimers();
  const {capture, grab, submit} = fixture();
  const late = frame();
  grab.mockImplementationOnce(async () => { capture.displayChanged(0); return late; });
  await capture.run('full');
  expect(late.bytes[0]).toBe(0);
  expect(submit).not.toHaveBeenCalled();
  capture.selectDisplay(1);
  const queued = frame();
  grab.mockResolvedValueOnce(queued);
  await capture.run('multi');
  vi.advanceTimersByTime(300000);
  expect(queued.bytes[0]).toBe(0);
  await capture.run('multi');
  capture.clear();
  expect(capture.state().queuedCount).toBe(0);
  submit.mockImplementationOnce(async () => { capture.setSession(); return 'busy'; });
  await capture.run('full');
  expect(capture.state().held).toBe(false);
});

it('VIS-03 更换视觉槽清空旧图，修改期间禁止采集，完成后无须授权即可直发', async () => {
  const {capture, grab, select, submit} = fixture();
  const queued = frame();
  grab.mockResolvedValueOnce(queued);
  await capture.run('multi');
  const pending = capture.changeVision(async () => {});
  expect(queued.bytes[0]).toBe(0);
  await capture.run('region');
  expect(select).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  await pending;
  await capture.run('full');
  expect(submit).toHaveBeenCalledOnce();
});

it('VIS-07 Core 明确返回 409 MANUAL_BUSY 才保留待发批次', async () => {
  const core = new CoreSupervisor(() => {});
  Object.assign(core, {base: 'http://127.0.0.1:1'});
  const request = vi.fn().mockResolvedValue({status: 409, json: async () => ({code: 'MANUAL_BUSY'})});
  vi.stubGlobal('fetch', request);
  const {capture, submit} = fixture();
  submit.mockImplementation(batch => core.submitVisual(batch));
  await capture.run('full');
  expect(capture.state()).toMatchObject({phase: 'held', held: true, queuedCount: 1});
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toBe('http://127.0.0.1:1/v1/visual-submissions');
  capture.clear();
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
    ok: true, json: async () => ({code: 'OK', commandId: 'c', sessionId: 's', result: {taskId: 't'}}),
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
