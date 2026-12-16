/** 单实例入口。窗口、托盘与快捷键先就绪，服务启动或退出期间仍有本地控制权。 */
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {app, BrowserWindow, globalShortcut, Menu, nativeImage, safeStorage, screen, Tray} from 'electron';
import {CaptureCoordinator} from './captureCoordinator';
import {targets, grabScreen, RegionSelectorWindow} from './regionSelector';
import {CredentialVault} from './credentialVault';
import {CoreSupervisor} from './coreSupervisor';
import {HotkeyManager} from './hotkeyManager';
import {registerIpc, SessionRoute} from './ipc';
import {WindowManager} from './windowManager';

let tray: Tray|undefined;
let windows: WindowManager|undefined;
let quitting = false;

/** 内嵌位图避免托盘依赖远端资源；蓝底白色声纹与标题栏一致。 */
function trayIcon() {
  const pixels = Buffer.alloc(32 * 32 * 4);
  for (let y = 0; y < 32; ++y) {
    for (let x = 0; x < 32; ++x) {
      const bar = [6, 12, 18, 24].some((start, index) =>
        x >= start && x < start + 3 && Math.abs(y - 16) <= [4, 10, 7, 3][index]);
      pixels.writeUInt32LE(bar ? 0xffffffff : 0xff2864ec, (y * 32 + x) * 4);
    }
  }
  return nativeImage.createFromBitmap(pixels, {width: 32, height: 32});
}

function run(): void {
  const icon = trayIcon();
  const win = new BrowserWindow({
    width: 1120, height: 740, show: false, frame: false, title: '拾答', icon,
    transparent: true, backgroundColor: '#00000000',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      webSecurity: true, devTools: false,
    },
  });
  const contents = win.webContents;
  const vault = new CredentialVault(app.getPath('userData'), safeStorage);
  const core = new CoreSupervisor(value => {
    if (!contents.isDestroyed()) contents.send('core:health', value);
  }, vault);
  const selector = new RegionSelectorWindow();
  const capture = new CaptureCoordinator({
    displays: targets, grab: grabScreen, select: target => selector.select(target),
    closeSelector: () => selector.close(),
    async permission(id) {
      const [vision, session] = await Promise.all([core.vision.status(), core.snapshot(id)]);
      if (session.status !== 'active') throw new Error('会话已结束');
      const grant = session.grants.find(g => g.active && g.capability === 'vision_cloud');
      const manualBusy = session.questions.some(q => q.triggerSource !== 'auto' &&
        q.versions.at(-1)?.answers.at(-1)?.status === 'running');
      return {configured: vision.configured, grant: grant?.grantVersion, manualBusy,
        recipient: new URL(vision.baseUrl).host + ' (' + vision.model + ')'};
    },
    submit: batch => core.submitVisual(batch),
    changed: state => {
      if (!contents.isDestroyed()) contents.send('capture:changed', state);
    },
  });
  screen.on('display-added', () => capture.displayChanged());
  screen.on('display-removed', (_, display) => capture.displayChanged(display.id));
  screen.on('display-metrics-changed', (_, display, metrics) => {
    if (metrics.some(m => m !== 'workArea')) capture.displayChanged(display.id);
  });
  const route = new SessionRoute(core, id => {
    capture.setSession(id);
    const failed = keys.setSession(id ? action => { void capture.run(action); } : undefined);
    if (failed.length) capture.clear('截图热键冲突 ' + failed.join('、'));
  });
  const manager = new WindowManager(win, screen, state => {
    capture.setVisible(state.visible && !state.stopped && !win.isMinimized());
    if (!contents.isDestroyed()) contents.send('window:changed', state);
  }, () => route.stop());
  windows = manager;
  win.on('minimize', () => { capture.setVisible(false); manager.stopPointerTracking(); });
  win.on('restore', () => {
    capture.setVisible(manager.snapshot().visible);
    manager.syncPointerTracking();
  });
  win.on('closed', () => manager.stopPointerTracking());
  const keys = new HotkeyManager(globalShortcut, action => manager.control(action));
  const bindings = keys.register();
  const conflicts = bindings.filter(item => !item.registered);
  tray = new Tray(icon);
  tray.setToolTip('拾答 · ' + (conflicts.length ? '热键冲突，请查看菜单' : '面试助手'));
  tray.setContextMenu(Menu.buildFromTemplate([
    {label: '显示拾答', click: () => manager.control('show')},
    {label: '恢复可点', click: () => manager.control('restoreClick')},
    {label: '紧急停止', click: () => manager.control('emergency')},
    ...conflicts.map(key => ({label: '快捷键冲突：' + key.label + ' ' + key.accelerator, enabled: false})),
    {type: 'separator'}, {label: '退出', click: () => app.quit()},
  ]));
  tray.on('double-click', () => manager.control('restoreClick'));
  win.on('close', event => {
    if (!quitting) {
      event.preventDefault();
      manager.control('hide');
    }
  });
  contents.setWindowOpenHandler(() => ({action: 'deny'}));
  contents.on('will-navigate', event => event.preventDefault());
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  const html = join(__dirname, '../renderer/index.html');
  registerIpc(contents, pathToFileURL(html).href, manager, bindings, core, route, capture);
  manager.control('show');
  void win.loadFile(html);
  const coreDir = join(app.getAppPath(), '../../services/core');
  void core.start(coreDir, join(app.getPath('userData'), 'core')).catch(() => {
    // 监督器已报告离线；界面和托盘仍可用，不自动重启或恢复业务。
  });

  app.on('before-quit', event => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    manager.control('hide');
    keys.dispose();
    tray?.destroy();
    void route.stop().catch(() => undefined).then(() => core.close()).finally(() => app.quit());
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => windows?.control('show'));
  app.on('activate', () => windows?.control('show'));
  void app.whenReady().then(run);
}
