/** 只依赖窗口端口，显示器坐标均为 Electron 的逻辑像素。 */
import {BAR_HEIGHT, type Layout, type WindowAction, type WindowState} from '../bridge';

interface Rect {x: number; y: number; width: number; height: number;}
interface Display {id: number; workArea: Rect;}
interface Displays {
  getPrimaryDisplay(): Display;
  getAllDisplays(): Display[];
  getDisplayMatching(bounds: Rect): Display;
  getCursorScreenPoint(): {x: number; y: number};
}
interface Surface {
  getBounds(): Rect;
  setBounds(bounds: Rect): void;
  setContentProtection(enable: boolean): void;
  setIgnoreMouseEvents(ignore: boolean, options?: {forward?: boolean}): void;
  setAlwaysOnTop(enable: boolean): void;
  setResizable(enable: boolean): void;
  setMinimumSize(width: number, height: number): void;
  hide(): void;
  show(): void;
  focus(): void;
  minimize(): void;
  isMinimized(): boolean;
  restore(): void;
  isMaximized(): boolean;
  maximize(): void;
  unmaximize(): void;
}
interface Placement {
  displayId: number;
  relative: Rect;
}
const sizes = {
  normal: [1120, 740], workbench: [1280, 780], compact: [520, 540],
  collapsed: [780, BAR_HEIGHT.collapsed],
};

function fit(rect: Rect, area: Rect): Rect {
  const width = Math.min(area.width, rect.width);
  const height = Math.min(area.height, rect.height);
  return {
    x: Math.max(area.x, Math.min(rect.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(rect.y, area.y + area.height - height)),
    width, height,
  };
}

export class WindowManager {
  private preCodingBounds?: Rect;
  private restoredQuestion = '';
  private codingQuestion = '';

  /** 以题目为单位记忆手动复原，增量与重答不会反复加宽。 */
  setCodingWidth(expand: boolean, questionId = this.codingQuestion): void {
    this.codingQuestion = questionId;
    if (!expand) {
      if (!this.preCodingBounds) return;
      const area = this.displays.getDisplayMatching(this.win.getBounds()).workArea;
      this.win.setBounds(fit(this.preCodingBounds, area));
      this.preCodingBounds = undefined;
      this.state.codingWidth = false;
    } else {
      const rect = this.win.getBounds();
      if (this.preCodingBounds || (questionId && this.restoredQuestion === questionId) ||
          !this.state.visible || this.win.isMaximized() ||
          !(this.state.layout === 'compact' ||
            (this.state.layout === 'workbench' && rect.width < 1100))) return;
      const area = this.displays.getDisplayMatching(rect).workArea;
      const next = fit({...rect, width: rect.width + 240}, area);
      if (next.width <= rect.width) return;
      this.preCodingBounds = rect;
      this.win.setBounds(next);
      this.state.codingWidth = true;
    }
    this.notify(this.snapshot());
  }

  restoreCodingWidth(): void {
    this.restoredQuestion = this.codingQuestion;
    this.setCodingWidth(false);
  }

  private readonly positions = new Map<Layout, Placement>();
  private expanded: Layout = 'normal';
  private pointerTimer?: ReturnType<typeof setInterval>;
  private ignoring = false;
  private state: WindowState = {
    layout: 'normal', visible: false, protectionRequested: false,
    passThrough: false, stopped: false,
  };

  constructor(private readonly win: Surface, private readonly displays: Displays,
      private readonly notify: (state: WindowState) => void,
      private readonly stopCore: () => Promise<void>) {
    // 仅记录请求是否成功发出；操作系统和共享客户端实际效果必须另测。
    try {
      win.setContentProtection(true);
      this.state.protectionRequested = true;
    } catch {
      this.state.protectionRequested = false;
    }
  }

  snapshot(): WindowState {
    return {...this.state};
  }

  private remember(): void {
    if (!this.state.visible || this.win.isMinimized()) return;
    const rect = this.preCodingBounds ?? this.win.getBounds();
    const {id, workArea} = this.displays.getDisplayMatching(rect);
    this.positions.set(this.state.layout, {displayId: id, relative: {
      ...rect, x: rect.x - workArea.x, y: rect.y - workArea.y,
    }});
  }

  private place(): void {
    const {layout} = this.state;
    const saved = this.positions.get(layout);
    const primary = this.displays.getPrimaryDisplay();
    const display = saved ?
        this.displays.getAllDisplays().find(item => item.id === saved.displayId) ?? primary :
        this.displays.getDisplayMatching(this.win.getBounds());
    const area = display.workArea;
    const [width, height] = sizes[layout];
    const local = saved?.relative ?? {width, height,
      x: Math.round((area.width - width) / 2),
      y: layout === 'collapsed' ? 12 : Math.round((area.height - height) / 2)};
    // 原工作区已缩小或窗口原来跨屏时，不把标题栏留在不可达区域。
    const outside = local.x < 0 || local.y < 0 ||
        local.x + local.width > area.width || local.y + local.height > area.height;
    const target = outside ? primary.workArea : area;
    const bounds = fit({...local, x: target.x + local.x, y: target.y + local.y}, target);
    this.win.setResizable(true);
    this.win.setMinimumSize(Math.min(bounds.width, layout === 'compact' ? 460 : 720),
        Math.min(bounds.height, 440));
    this.win.setBounds(bounds);
    this.win.setResizable(layout !== 'collapsed');
    this.win.setAlwaysOnTop(layout !== 'normal');
  }

  private hide(): void {
    this.remember();
    this.stopPointerTracking();
    this.win.hide();
    this.state.visible = false;
  }

  private show(): void {
    if (this.win.isMinimized()) this.win.restore();
    if (!this.state.visible && !this.win.isMaximized() && !this.preCodingBounds) this.place();
    this.win.show();
    this.win.focus();
    this.state.visible = true;
    this.syncPointerTracking();
  }

  /** 逻辑开关与原生命中状态分离。切换热区不触发窗口状态广播或重绘。 */
  setInteractiveZone(inside: boolean): void {
    const ignore = !inside;
    if (!this.state.passThrough || !this.state.visible || this.ignoring === ignore) return;
    if (ignore) this.win.setIgnoreMouseEvents(true, {forward: true});
    else this.win.setIgnoreMouseEvents(false);
    this.ignoring = ignore;
  }

  private checkPointer(): void {
    // 直接从窗口外进入标题栏时，Windows 可能不转发首次移动。两端都使用
    // 屏幕逻辑像素而非物理像素，支持负坐标和不同缩放比例的副屏。
    const {x, y} = this.displays.getCursorScreenPoint();
    const bounds = this.win.getBounds();
    this.setInteractiveZone(x >= bounds.x && x < bounds.x + bounds.width &&
        y >= bounds.y && y < bounds.y + Math.min(bounds.height, BAR_HEIGHT[this.state.layout]));
  }

  stopPointerTracking(): void {
    clearInterval(this.pointerTimer);
    this.pointerTimer = undefined;
  }

  syncPointerTracking(): void {
    if (!this.state.passThrough || !this.state.visible || this.win.isMinimized()) {
      this.stopPointerTracking();
      return;
    }
    this.checkPointer();
    this.pointerTimer ??= setInterval(() => this.checkPointer(), 60);
  }

  private setPassThrough(value: boolean): void {
    this.state.passThrough = value;
    this.syncPointerTracking();
    if (!value) {
      // 即使光标正位于工具条，也强制撤销系统忽略状态，迟到的离开事件无权重开。
      this.win.setIgnoreMouseEvents(false);
      this.ignoring = false;
    }
  }

  /** 仅在新的会话启动成功后解除紧停，显示窗口本身不得重开会话。 */
  started(): void {
    this.state.stopped = false;
    this.control('workbench');
  }

  control(action: WindowAction): void {
    switch (action) {
      case 'emergency':
        this.hide();
        this.setPassThrough(false);
        this.preCodingBounds = undefined;
        this.state.codingWidth = false;
        this.state.stopped = true;
        this.state.layout = 'normal';
        this.notify(this.snapshot());
        void this.stopCore().catch(() => {
          // 服务离线也不回滚本地停机；后端健康状态由监督器独立报告。
        });
        return;
      case 'visibility':
        if (this.state.visible && !this.win.isMinimized()) this.hide();
        else this.show();
        break;
      case 'show': this.show(); break;
      case 'hide': this.hide(); break;
      case 'restoreClick': this.setPassThrough(false); this.show(); break;
      case 'passThrough': this.setPassThrough(!this.state.passThrough); break;
      case 'minimize': this.stopPointerTracking(); this.win.minimize(); break;
      case 'maximize':
        if (this.win.isMaximized()) this.win.unmaximize();
        else if (this.state.layout !== 'collapsed') this.win.maximize();
        break;
      case 'collapse':
        this.control(this.state.layout === 'collapsed' ? this.expanded : 'collapsed');
        return;
      case 'normal':
      case 'compact':
      case 'workbench':
      case 'collapsed':
        if (this.state.layout !== action) {
          this.setCodingWidth(false);
          if (this.win.isMaximized()) this.win.unmaximize();
          this.remember();
          if (action === 'collapsed') this.expanded = this.state.layout;
          this.state.layout = action;
          if (this.state.visible) this.place();
          this.syncPointerTracking();
        }
        break;
      default: throw new Error('不支持的窗口操作');
    }
    this.notify(this.snapshot());
  }
}
