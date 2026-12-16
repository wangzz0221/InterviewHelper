/** 只接收屏幕元数据和队列计数，界面不持有图像。 */
import {Camera, Scan, GalleryHorizontalEnd, Undo2, Send, X} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {CaptureDisplay, CaptureState} from '../bridge';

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
  return <select aria-label="目标显示器" value={confirm ? '' : state?.targetDisplayId ?? ''}
      onChange={e => void window.shida.selectDisplay(Number(e.target.value))}>
    {confirm && <option disabled value="">重选屏幕</option>}
    {screens.map(s => <option key={s.id} value={s.id}>
      {s.label}{detailed && (' · ' + s.width + '×' + s.height + ' · ' +
        Math.round(100 * s.scaleFactor) + '%' + (s.primary ? ' · 主屏' : ''))}
    </option>)}
  </select>;
}

export async function allowVision(sessionId: string) {
  return window.shida.command<'Session.SetGrant'>({sessionId, commandId: crypto.randomUUID(),
    type: 'Session.SetGrant', payload: {capability: 'vision_cloud', enabled: true}});
}

export function CaptureBar({sessionId, passThrough, manualBusy}: {
  sessionId: string; passThrough: boolean; manualBusy: boolean;
}) {
  const data = useCapture();
  const {state} = data;
  const [error, warn] = useState('');
  const run = window.shida.capture;
  const count = state?.queuedCount ?? 0;
  const busy = state?.phase === 'capturing' || state?.phase === 'sending';
  const disabled = busy || state?.displayNeedsConfirm;
  return <div className="capture-bar" aria-label="截图工具" aria-live="polite">
    {state?.phase === 'grant' ? <>
      <div className="capture-note recipient" title={state.message}>{error || '允许本场将截图发送至 ' + state.message + '？'}</div>
      <button className="primary" onClick={() => {
        warn('');
        void allowVision(sessionId).then(() => run('cancel')).catch(() => warn('授权失败，请重试'));
      }}>开启本场直发</button>
      <button onClick={() => { warn(''); void run('cancel'); }}>取消</button>
    </> : state?.held ? <>
      <strong>{manualBusy ? '上一题生成中' : '截图待发'}</strong>
      <button disabled={busy} onClick={() => void run('replace')}>停止上一题并发送</button>
      <button disabled={busy || manualBusy} onClick={() => void run('release')}>立即发送</button>
      <button onClick={() => void run('cancel')}>丢弃</button>
    </> : <>
      <DisplayPicker {...data} cycle={passThrough}/>
      {(['full', 'region', 'multi'] as const).map((action, i) => {
        const name = ['全屏截图', '区域截图', '连续截图'][i];
        const Icon = [Camera, Scan, GalleryHorizontalEnd][i];
        return <button key={action} aria-label={name} title={name + ' · Ctrl+Shift+' + 'FAM'[i]}
            disabled={disabled} onClick={() => void run(action)}><Icon/><span>{name}</span></button>;
      })}
      {count > 0 ? <>
        <strong>{count}/4</strong>
        <button disabled={busy} aria-label="撤回末张" title="撤回末张" onClick={() => void run('undo')}>
          <Undo2/><span>撤回</span></button>
        <button className="primary" disabled={busy} onClick={() => void run('send')}><Send/>发送 {count} 张</button>
        <button aria-label="取消整批" title="取消整批" onClick={() => void run('cancel')}><X/><span>取消</span></button>
      </> : !state?.message && <small>{busy ? '处理中…' : '单图直发'}</small>}
      {state?.message && <div title={state.message} className="capture-note">{state.message}</div>}
    </>}
  </div>;
}
