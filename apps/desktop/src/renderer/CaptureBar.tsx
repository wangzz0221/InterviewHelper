/** 只接收屏幕元数据和队列计数，界面不持有图像。 */
import {Camera, Scan, GalleryHorizontalEnd, Undo2, Send, X} from 'lucide-react';
import {useHotkey} from './HotkeyEditor';
import {useEffect, useState} from 'react';
import type {CaptureDisplay, CaptureState} from '../bridge';
import {StealthSelect} from './StealthSelect';

export const languages = ['Python 3', 'C++17', 'Java', 'Go', 'TypeScript', 'Rust', 'C'];

export function useCapture() {
  const [state, set] = useState<CaptureState>();
  const [screens, list] = useState<CaptureDisplay[]>([]);
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const update = (next: CaptureState) => {
      if (!active) return;
      set(next);
      const ticket = ++sequence;
      void window.shida.displays().then(rows => {
        if (active && ticket === sequence) list(rows);
      }).catch(() => {});
    };
    const off = window.shida.onCapture(update);
    void window.shida.captureState().then(next => { if (!sequence) update(next); }).catch(() => {});
    return () => { active = false; off(); };
  }, []);
  return {state, screens};
}

export function DisplayPicker({state, screens, cycle, detailed}: ReturnType<typeof useCapture> &
    {cycle?: boolean; detailed?: boolean}) {
  const index = screens.findIndex(s => s.id === state?.targetDisplayId);
  const confirm = state?.displayNeedsConfirm;
  if (cycle) {
    // 穿透时不打开超出标题栏热区的系统下拉框。
    return <button aria-label="切换目标显示器" disabled={!screens.length} onClick={() =>
      void window.shida.selectDisplay(screens[confirm && index >= 0 ? index : (index + 1) % screens.length].id)}>
      {confirm ? '重选屏幕' : screens[index]?.label}</button>;
  }
  return <StealthSelect aria-label="目标显示器"
      value={confirm ? '' : String(state?.targetDisplayId ?? '')}
      onChange={next => void window.shida.selectDisplay(Number(next))}
      options={[
        ...(confirm ? [{value: '', label: '重选屏幕', disabled: true}] : []),
        ...screens.map(s => ({
          value: String(s.id),
          label: s.label + (detailed ? (' · ' + s.width + '×' + s.height + ' · ' +
            Math.round(100 * s.scaleFactor) + '%' + (s.primary ? ' · 主屏' : '')) : ''),
        })),
      ]}/>;
}

/** 本机回执与首字各自计时，二者可能重叠，避免把差值误标成公网耗时。 */
function CaptureTiming({timing}: Pick<CaptureState, 'timing'>) {
  if (!timing) return <small>单图直发</small>;
  const {grabMs, submitMs, base64Size, firstMs} = timing;
  const tip = [
    '取图与压缩 ' + grabMs + ' ms',
    '本机提交 ' + submitMs + ' ms',
    '图片编码 ' + Math.ceil(base64Size / 1024) + ' KiB',
    firstMs === undefined ? '' : '首字含取图、网络和模型等待',
  ].filter(Boolean).join(' · ');
  return <small className="capture-note" data-tip={tip}>
    {firstMs === undefined ? '本机 ' + (grabMs + submitMs) + ' ms' :
      '首字 ' + (firstMs / 1000).toFixed(2) + ' s'}
  </small>;
}

export function CaptureBar({passThrough, manualBusy}: {
  passThrough: boolean; manualBusy: boolean;
}) {
  const data = useCapture();
  const {state} = data;
  const run = window.shida.capture;
  const key = useHotkey();
  const count = state?.queuedCount ?? 0;
  const busy = state?.phase === 'capturing' || state?.phase === 'sending';
  const disabled = busy || state?.displayNeedsConfirm;
  return <div className="capture-bar" aria-label="截图工具" aria-live="polite">
    {state?.held ? <>
      <strong>{manualBusy ? '上一题生成中' : '截图待发'}</strong>
      <button disabled={busy} onClick={() => void run('replace')}>停止上一题并发送</button>
        <button disabled={busy || manualBusy} data-tip={'立即发送 · ' + key('send')}
            onClick={() => void run('release')}>立即发送</button>
      <button onClick={() => void run('cancel')}>丢弃</button>
    </> : <>
      <DisplayPicker {...data} cycle={passThrough}/>
      {(['full', 'region', 'multi'] as const).map((action, i) => {
        const name = ['全屏截图', '区域截图', '连续截图'][i];
        const Icon = [Camera, Scan, GalleryHorizontalEnd][i];
        return <button key={action} aria-label={name} data-tip={name + ' · ' + key(action)}
            disabled={disabled} onClick={() => void run(action)}><Icon/><span>{name}</span></button>;
      })}
      {busy ? <>
        <small>{state?.phase === 'capturing' ? '取图中…' : '提交中…'}</small>
        {count > 0 && state?.phase === 'capturing' &&
          <button aria-label="取消整批" onClick={() => void run('cancel')}><X/><span>取消整批</span></button>}
      </> : count > 0 ? <>
        <strong>{count}/4</strong>
        <button disabled={busy} aria-label="撤回末张" data-tip={'撤回末张 · ' + key('undo')} onClick={() => void run('undo')}>
          <Undo2/><span>撤回</span></button>
        <button className="primary" data-tip={'发送整批 · ' + key('send')} disabled={busy}
            onClick={() => void run('send')}><Send/>发送 {count} 张</button>
        <button aria-label="取消整批" data-tip="取消整批" onClick={() => void run('cancel')}><X/><span>取消</span></button>
      </> : !state?.message && <CaptureTiming timing={state?.timing}/>}
      {state?.message && <div data-tip={state.message} className="capture-note">{state.message}</div>}
    </>}
  </div>;
}
