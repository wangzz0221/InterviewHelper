/** 透明选区只处理逻辑坐标，页面没有预加载桥和桌面帧访问权。 */
import {BrowserWindow, desktopCapturer, screen, type Rectangle} from 'electron';
import type {Frame, Target} from './captureCoordinator';

export function targets(): Target[] {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map(({id, bounds, scaleFactor}, i) => ({
    id, label: '屏 ' + (i + 1), primary: id === primary, bounds, scaleFactor,
    width: Math.round(bounds.width * scaleFactor), height: Math.round(bounds.height * scaleFactor),
  }));
}

const MAX_EDGE = 1600;

/** 全屏直接向取屏器请求最终尺寸。选区坐标基于物理像素，必须保留原图到裁剪结束。 */
export async function grabScreen(target: Target, area?: Rectangle): Promise<Frame> {
  const {width, height} = target;
  const ratio = area ? 1 : Math.min(1, MAX_EDGE / Math.max(width, height));
  const thumbnailSize = {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
  const sources = await desktopCapturer.getSources({types: ['screen'], thumbnailSize});
  // 屏幕列表与截图源的顺序没有绑定关系，只有单屏且来源唯一时才允许缺少标识。
  const list = targets();
  const current = list.find(d => d.id === target.id);
  if (!current || current.width !== width || current.height !== height ||
      current.scaleFactor !== target.scaleFactor) throw new Error('目标屏已变化');
  const source = sources.find(s => s.display_id === String(target.id)) ??
      (list.length === 1 && sources.length === 1 && !sources[0].display_id ? sources[0] : undefined);
  if (!source || source.thumbnail.isEmpty()) throw new Error('目标屏不可用');
  let image = source.thumbnail;
  if (area) {
    const size = image.getSize();
    if (Math.abs(size.width - width) > 1 || Math.abs(size.height - height) > 1) {
      throw new Error('屏幕缩放已改变');
    }
    image = image.crop(area);
    // 平台裁剪失败或返回整屏时拒绝编码，避免选区外像素外发。
    const cropped = image.getSize();
    if (cropped.width !== area.width || cropped.height !== area.height) {
      throw new Error('裁剪结果无效');
    }
  }
  const size = image.getSize();
  // 选区裁剪后或平台没有遵循缩略图请求时才需要二次缩放。
  if (Math.max(size.width, size.height) > MAX_EDGE) {
    image = image.resize(size.width >= size.height ? {width: MAX_EDGE} : {height: MAX_EDGE});
  }
  return {...image.getSize(), bytes: image.toJPEG(area ? 85 : 80), mimeType: 'image/jpeg'};
}

// 固定本地页面不插值任何服务端或用户文字，仅把最终矩形作为 Promise 结果传回。
const page = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>html,body{margin:0;width:100%;height:100%;cursor:default;overflow:hidden;user-select:none}
div{position:fixed;box-sizing:border-box;border:1.5px solid #2fa9ff;display:none;
color:white;text-shadow:0 1px 3px #111;font:13px sans-serif;white-space:nowrap}</style><div></div>`;

const selection = `new Promise(resolve=>{
  const box=document.querySelector('div');
  let start, rect;
  const cancel=()=>resolve(null);
  oncontextmenu=e=>{e.preventDefault();cancel()};
  onkeydown=e=>{if(e.key==='Escape')cancel()};
  onpointercancel=onblur=cancel;
  onpointerdown=e=>{
    if(e.button!==0)return cancel();
    document.body.setPointerCapture(e.pointerId);
    start=[e.clientX,e.clientY];
  };
  onpointermove=e=>{
    if(!start)return;
    const x=Math.min(start[0],e.clientX),y=Math.min(start[1],e.clientY);
    const width=Math.abs(start[0]-e.clientX),height=Math.abs(start[1]-e.clientY);
    rect={x,y,width,height};
    Object.assign(box.style,{display:'block',left:x+'px',top:y+'px',width:width+'px',height:height+'px'});
    box.textContent=Math.round(width)+' × '+Math.round(height);
  };
  onpointerup=e=>{onpointermove(e);resolve(rect||null)};
})`;

export class RegionSelectorWindow {
  private active?: BrowserWindow;

  close(): void {
    const win = this.active;
    this.active = undefined;
    if (win && !win.isDestroyed()) win.destroy();
  }

  async select(target: Target): Promise<Rectangle|null> {
    this.close();
    const win = new BrowserWindow({...target.bounds, show: false, transparent: true,
      backgroundColor: '#00000000', frame: false, alwaysOnTop: true, skipTaskbar: true,
      focusable: true, resizable: false, hasShadow: false, enableLargerThanScreen: true,
      webPreferences: {sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false},
    });
    this.active = win;
    try {
      win.setContentProtection(true);
      win.setBounds(target.bounds);
      win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
      win.webContents.on('will-navigate', event => event.preventDefault());
      const closed = new Promise<null>(resolve => win.once('closed', () => resolve(null)));
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
      if (this.active !== win) return null;
      const result = win.webContents.executeJavaScript(selection) as Promise<Rectangle|null>;
      win.show();
      return await Promise.race([closed, result]);
    } catch {
      return null;
    } finally {
      // 先销毁再让调用方取帧，旧窗口的迟到结果不能关闭下一次框选。
      if (this.active === win) this.close();
    }
  }
}
