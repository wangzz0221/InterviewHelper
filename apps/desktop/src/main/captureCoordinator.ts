/** 截图字节的唯一桌面所有者。只对外投影状态，任何异步边界都复核本地代次。 */
import {randomUUID} from 'node:crypto';
import type {Rectangle} from 'electron';
import type {VisualSubmission} from '@shida/contracts';
import type {CaptureAction, CaptureDisplay, CaptureState} from '../bridge';

export interface Target extends CaptureDisplay {bounds: Rectangle;}
export interface Frame {png: Buffer; width: number; height: number;}
interface Ports {
  displays(): Target[];
  permission(id: string): Promise<{configured: boolean; grant?: number; recipient: string; manualBusy?: boolean}>;
  select(target: Target): Promise<Rectangle|null>;
  closeSelector(): void;
  grab(target: Target, area?: Rectangle): Promise<Frame>;
  submit(batch: VisualSubmission): Promise<'accepted'|'busy'>;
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
  private epoch = 0;
  private frames: Frame[] = [];
  private heldSubmission = false;
  private phase: CaptureState['phase'] = 'idle';
  private message = '';
  private timer?: ReturnType<typeof setTimeout>;
  private grant = 0;
  private batchId = '';

  constructor(private readonly ports: Ports) {
    const list = ports.displays();
    this.target = (list.find(d => d.primary) ?? list[0]).id;
  }

  displays(): CaptureDisplay[] {
    return this.ports.displays().map(({bounds: _, ...info}) => info);
  }

  state(): CaptureState {
    return {phase: this.phase, targetDisplayId: this.target, displayNeedsConfirm: this.needsConfirm,
      queuedCount: this.frames.length, maxCount: 4, held: this.heldSubmission,
      mode: this.frames.length && !this.heldSubmission ? 'multi' : 'single', message: this.message};
  }

  private report(message = '', phase: CaptureState['phase'] =
      this.heldSubmission ? 'held' : this.frames.length ? 'collecting' : 'idle'): void {
    this.message = message;
    this.phase = phase;
    this.ports.changed(this.state());
  }

  private idle(): void {
    if (!this.frames.length) {
      clearTimeout(this.timer);
      this.grant = 0;
    }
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
    for (const frame of this.frames) frame.png.fill(0);
    this.frames = [];
    this.grant = 0;
    this.heldSubmission = false;
    this.batchId = '';
    this.report(message);
  }

  setSession(id = ''): void {
    if (this.session !== id) {
      this.session = id;
      this.clear();
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) this.clear();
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

  async run(action: CaptureAction): Promise<void> {
    if (action === 'cancel') return this.clear();
    if (!this.visible || !this.session || this.needsConfirm ||
        this.phase === 'capturing' || this.phase === 'sending') return;
    const held = this.heldSubmission;
    if (held !== (action === 'replace' || action === 'release')) return;
    if (action === 'undo') {
      this.frames.pop()?.png.fill(0);
      if (!this.frames.length) return this.clear();
      this.touch();
      return this.report();
    }
    const send = held || action === 'send';
    if (send && !this.frames.length) return;
    if (!send && this.frames.length >= 4) {
      this.touch();
      return this.report('已满 4 张，请先撤回或发送');
    }
    const target = this.ports.displays().find(d => d.id === this.target);
    if (!target) return this.displayChanged(this.target);
    const epoch = ++this.epoch;
    this.touch();
    let sending = send;
    this.report('', send ? 'sending' : 'capturing');
    try {
      const {configured, grant, recipient, manualBusy} = await this.ports.permission(this.session);
      if (epoch !== this.epoch) return;
      if (!configured) return this.clear('请先在设置中配置视觉模型');
      if (!grant || (this.grant && this.grant !== grant)) {
        this.clear();
        if (!grant) this.report(recipient, 'grant');
        else this.report('本场授权已变化，请重新截图');
        return;
      }
      this.grant = grant;
      if (!send) {
        let area: Rectangle|undefined;
        if (action === 'region') {
          const selected = await this.ports.select(target);
          if (epoch !== this.epoch) return;
          const crop = selected && physicalRect(target, selected);
          if (!crop) return this.idle();
          area = crop;
        }
        const frame = await this.ports.grab(target, area);
        if (epoch !== this.epoch) { frame.png.fill(0); return; }
        const size = this.frames.reduce((sum, f) => sum + f.png.length, frame.png.length);
        // 为 JSON 元数据与 Base64 对齐预留空间，避免到达回环 24 MiB 硬上限。
        if (!frame.png.length || size > 18 * 1024 * 1024 - 2048) {
          frame.png.fill(0);
          return this.report('截图过大，请缩小选区');
        }
        this.frames.push(frame);
        if (action === 'multi' || this.frames.length > 1) return this.report();
      }
      // 已知手动忙时先留在本地，减少无效回环传输。检查后抢入的任务仍由 Core 仲裁。
      if (manualBusy && action !== 'replace') {
        this.heldSubmission = true;
        this.touch();
        return this.report();
      }
      this.report('', 'sending');
      sending = true;
      this.batchId ||= randomUUID();
      const result = await this.ports.submit({
        commandId: randomUUID(), sessionId: this.session, batchId: this.batchId,
        grantVersion: grant, replaceRunningManual: action === 'replace',
        images: this.frames.map(({png, width, height}) => ({
          mimeType: 'image/png', dataBase64: png.toString('base64'), width, height,
        })),
      });
      if (epoch !== this.epoch) return;
      if (result === 'busy') {
        this.heldSubmission = true;
        this.touch();
        this.report();
      } else this.clear();
    } catch {
      if (epoch !== this.epoch) return;
      if (sending) {
        this.clear('提交未确认，请查看题目记录，未自动重发');
      } else this.report('取图失败，请检查目标屏或视觉配置');
    }
  }
}
