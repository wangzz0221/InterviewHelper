/** 截图字节的唯一桌面所有者。只对外投影状态，任何异步边界都复核本地代次。 */
import {randomUUID} from 'node:crypto';
import type {Rectangle} from 'electron';
import type {VisualSubmission} from '@shida/contracts';
import type {CaptureAction, CaptureDisplay, CaptureShortcut, CaptureState, StreamUpdate} from '../bridge';

export interface Target extends CaptureDisplay {bounds: Rectangle;}
export interface Frame {
  bytes: Buffer;
  mimeType: 'image/jpeg'|'image/png';
  width: number;
  height: number;
}
interface Ports {
  displays(): Target[];
  visionReady(): boolean;
  select(target: Target): Promise<Rectangle|null>;
  closeSelector(): void;
  grab(target: Target, area?: Rectangle): Promise<Frame>;
  submit(batch: VisualSubmission): Promise<{taskId: string}|'busy'>;
  changed(state: CaptureState): void;
}

/** 选区相对目标屏左上角，按两个边界取整，禁止越界后偷偷退回整屏。 */
export function physicalRect(target: Target, area: Rectangle): Rectangle|null {
  const {x, y, width, height} = area;
  if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 ||
      width < 12 || height < 12 || x + width > target.bounds.width ||
      y + height > target.bounds.height) return null;
  const px = (n: number) => Math.round(n * target.scaleFactor);
  return {x: px(x), y: px(y), width: px(x + width) - px(x), height: px(y + height) - px(y)};
}

export class CaptureCoordinator {
  private target: number;
  private needsConfirm = false;
  private session = '';
  private visible = false;
  private hiddenShortcut = false;
  private epoch = 0;
  private frames: (Frame & {grabMs: number})[] = [];
  private timing?: CaptureState['timing'];
  private waiting?: {taskId: string; started: number};
  private early?: {taskId: string; at: number};
  private heldSubmission = false;
  private phase: CaptureState['phase'] = 'idle';
  private message = '';
  private timer?: ReturnType<typeof setTimeout>;
  private changingVision = 0;
  private batchId = '';

  constructor(private readonly ports: Ports) {
    const list = ports.displays();
    this.target = (list.find(d => d.primary) ?? list[0]).id;
  }

  displays(): CaptureDisplay[] {
    return this.ports.displays().map(({bounds: _, ...info}) => info);
  }

  state(): CaptureState {
    return {phase: this.phase, timing: this.timing,
      targetDisplayId: this.target, displayNeedsConfirm: this.needsConfirm,
      queuedCount: this.frames.length, maxCount: 4, held: this.heldSubmission,
      mode: this.frames.length && !this.heldSubmission ? 'multi' : 'single', message: this.message};
  }

  /** 仅读现有事件。首片可能已合入快照，也可能早于回环回执抵达。 */
  observe(update: StreamUpdate): void {
    if (!this.waiting && this.phase !== 'sending') return;
    let taskId: string | undefined;
    if (update.kind === 'delta' && update.event.sessionId === this.session &&
        update.event.payload.delta.trim()) {
      taskId = update.event.payload.taskId;
    } else if (update.kind === 'snapshot' && update.snapshot.sessionId === this.session) {
      const answer = update.snapshot.questions.at(-1)?.versions.at(-1)?.answers.at(-1);
      if (answer?.sourceText.trim()) taskId = answer.taskId;
    }
    if (!taskId) return;
    if (this.phase === 'sending') {
      if (this.early?.taskId !== taskId) this.early = {taskId, at: performance.now()};
    } else if (this.waiting?.taskId === taskId && this.timing) {
      this.timing = {...this.timing,
        firstMs: this.timing.grabMs + Math.round(performance.now() - this.waiting.started)};
      this.waiting = undefined;
      this.ports.changed(this.state());
    }
  }

  private report(message = '', phase: CaptureState['phase'] =
      this.heldSubmission ? 'held' : this.frames.length ? 'collecting' : 'idle'): void {
    this.message = message;
    this.phase = phase;
    this.ports.changed(this.state());
  }

  private idle(): void {
    if (!this.frames.length) clearTimeout(this.timer);
    this.report();
  }

  private touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.clear('截图已因空闲 5 分钟清除'), 300000);
  }

  clear(message = ''): void {
    ++this.epoch;
    this.ports.closeSelector();
    clearTimeout(this.timer);
    for (const frame of this.frames) frame.bytes.fill(0);
    this.frames = [];
    this.heldSubmission = false;
    this.batchId = '';
    this.report(message);
  }

  /** 配置变更期间阻止新截图，避免把旧槽位下选定的画面发给新服务商。 */
  async changeVision<T>(update: () => Promise<T>): Promise<T> {
    ++this.changingVision;
    try {
      this.clear();
      return await update();
    } finally {
      --this.changingVision;
    }
  }

  setSession(id = ''): void {
    if (this.session !== id) {
      this.session = id;
      this.timing = this.waiting = this.early = undefined;
      this.clear();
    }
  }

  setVisible(visible: boolean, hiddenShortcut = false): void {
    if (this.visible === visible && this.hiddenShortcut === hiddenShortcut) return;
    this.visible = visible;
    this.hiddenShortcut = hiddenShortcut;
    // 隐藏和重新显示都会改变屏幕内容，在途取图必须作废。已提交的请求继续收取回执。
    if (this.phase === 'capturing') {
      ++this.epoch;
      this.ports.closeSelector();
      this.idle();
    }
  }

  selectDisplay(id: number): void {
    if (!this.ports.displays().some(d => d.id === id)) return;
    this.target = id;
    this.needsConfirm = false;
    this.clear();
  }

  displayChanged(id?: number): void {
    if (id === this.target) {
      this.needsConfirm = true;
      this.clear('显示器已变化，请重新选择目标屏');
    } else this.ports.changed(this.state());
  }

  /** 只有主进程的会话热键可以调用。渲染器的普通指令无法传入这个授权。 */
  shortcut(action: CaptureShortcut): Promise<void> {
    // 明确再次按下发送键才重试待发批次，不允许快捷键替用户中断上一题。
    const request = this.heldSubmission && action === 'send' ? 'release' : action;
    return this.execute(request, this.hiddenShortcut);
  }

  run(action: CaptureAction): Promise<void> {
    return this.execute(action, false);
  }

  private async execute(action: CaptureAction, fromHiddenShortcut: boolean): Promise<void> {
    if (action === 'cancel') return this.clear();
    if ((!this.visible && !fromHiddenShortcut) || !this.session || this.needsConfirm ||
        this.phase === 'capturing' || this.phase === 'sending') return;
    const held = this.heldSubmission;
    if (action === 'undo') {
      this.frames.pop()?.bytes.fill(0);
      if (!this.frames.length) return this.clear();
      // 撤回改变了批次内容，旧待发标识不能再用于新请求。
      this.batchId = '';
      this.heldSubmission = false;
      this.touch();
      return this.report();
    }
    if (held !== (action === 'replace' || action === 'release')) return;
    const send = held || action === 'send';
    if (send && !this.frames.length) return;
    if (!send && this.frames.length >= 4) {
      this.touch();
      return this.report('已满 4 张，请先撤回或发送');
    }
    // 会话由 SessionRoute 同步启停。这里只读主进程缓存，选区窗之前没有回环请求。
    if (this.changingVision) return;
    if (!this.ports.visionReady()) return this.clear('请先在设置中配置视觉模型');
    const target = this.ports.displays().find(d => d.id === this.target);
    if (!target) return this.displayChanged(this.target);
    const epoch = ++this.epoch;
    this.timing = this.waiting = this.early = undefined;
    this.touch();
    let sending = send;
    this.report('', send ? 'sending' : 'capturing');
    try {
      if (!send) {
        let area: Rectangle|undefined;
        if (action === 'region') {
          const selected = await this.ports.select(target);
          if (epoch !== this.epoch) return;
          const crop = selected && physicalRect(target, selected);
          if (!crop) return this.idle();
          area = crop;
        }
        const started = performance.now();
        const frame = await this.ports.grab(target, area);
        const grabMs = performance.now() - started;
        if (epoch !== this.epoch) { frame.bytes.fill(0); return; }
        const size = this.frames.reduce((sum, f) => sum + f.bytes.length, frame.bytes.length);
        // 为 JSON 元数据与 Base64 对齐预留空间，避免到达回环 24 MiB 硬上限。
        if (!frame.bytes.length || size > 18 * 1024 * 1024 - 2048) {
          frame.bytes.fill(0);
          return this.report('截图过大，请缩小选区');
        }
        this.frames.push({...frame, grabMs});
        if (action === 'multi' || this.frames.length > 1) return this.report();
      }
      // 不读取可能滞后的任务快照。仅 Core 的 MANUAL_BUSY 允许本批进入待发槽。
      if (!send) this.report('', 'sending');
      sending = true;
      this.batchId ||= randomUUID();
      const started = performance.now();
      const images = this.frames.map(({bytes, mimeType, width, height}) => ({
        mimeType, dataBase64: bytes.toString('base64'), width, height,
      }));
      const result = await this.ports.submit({
        commandId: randomUUID(), sessionId: this.session, batchId: this.batchId,
        replaceRunningManual: action === 'replace',
        images,
      });
      if (epoch !== this.epoch) return;
      if (result === 'busy') {
        this.heldSubmission = true;
        this.touch();
        this.report();
      } else {
        this.recordSubmission(result.taskId, started,
            images.reduce((size, image) => size + image.dataBase64.length, 0));
        this.clear();
      }
    } catch {
      if (epoch !== this.epoch) return;
      if (sending) {
        this.clear('提交未确认，请查看题目记录，未自动重发');
      } else this.report('取图失败，请检查目标屏或视觉配置');
    }
  }

  /** 只累加实际提交的帧，排除框选、连拍间隔、撤回和等待用户决定的时间。 */
  private recordSubmission(taskId: string, started: number, base64Size: number): void {
    const grabMs = Math.round(this.frames.reduce((sum, frame) => sum + frame.grabMs, 0));
    this.timing = {grabMs, submitMs: Math.round(performance.now() - started), base64Size};
    if (this.early?.taskId === taskId) {
      this.timing.firstMs = grabMs + Math.round(this.early.at - started);
    } else this.waiting = {taskId, started};
    this.early = undefined;
  }
}
