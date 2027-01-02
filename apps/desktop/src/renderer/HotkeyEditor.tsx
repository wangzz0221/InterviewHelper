/** 工具条只读取主进程确认的键位，录制草稿仅在设置页内可见。 */
import {createContext, useContext, useState, type KeyboardEvent} from 'react';
import type {Binding} from '../bridge';
import {DEFAULT_KEYS, isCapture, validateKeys} from '../hotkeys';

export const HotkeyContext = createContext<Binding[]>([]);
type Action = Binding['action'];

export function keyLabel(keys: Binding[], action: Action): string {
  const item = keys.find(k => k.action === action) ?? DEFAULT_KEYS.find(k => k.action === action);
  return item?.accelerator.replace(/CommandOrControl|Control/, 'Ctrl') ?? '';
}

export function useHotkey() {
  const keys = useContext(HotkeyContext);
  return (action: Action) => keyLabel(keys, action);
}

export function HotkeyEditor({keys}: {keys: Binding[]}) {
  const [draft, edit] = useState<Binding[]>();
  const [recording, record] = useState<Action>();
  const [message, report] = useState('');
  const [busy, pending] = useState(false);
  const rows = draft ?? keys;

  function change(action: Action, accelerator: string) {
    const next = rows.map(row => row.action === action ? {...row, accelerator} : row);
    try {
      validateKeys(next);
      edit(next);
      record(undefined);
      report('保存后生效');
    } catch (error) {
      report((error as Error).message);
    }
  }

  function capture(event: KeyboardEvent<HTMLButtonElement>, action: Action) {
    if (recording !== action) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || ['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
    if (event.key === 'Escape') return record(undefined);
    if (event.metaKey) return report('不支持系统徽标键');
    const key = event.code.match(/^(?:Key|Digit)([A-Z0-9])$/)?.[1] ??
        (event.key === ' ' ? 'Space' : event.key.length === 1 ?
          event.key.toUpperCase() : event.key.replace(/^Arrow/, ''));
    change(action, [event.ctrlKey && 'Control', event.altKey && 'Alt',
      event.shiftKey && 'Shift', key].filter(Boolean).join('+'));
  }

  async function save(reset: boolean) {
    pending(true);
    try {
      if (reset) await window.shida.resetHotkeys();
      else await window.shida.saveHotkeys(rows);
      edit(undefined);
      report('快捷键已生效');
    } catch (error) {
      report((error as Error).message.replace(/^.*Error: /, ''));
    } finally {
      pending(false);
    }
  }

  return <article className="panel">
    <h2>全局热键</h2>
    <small>点击键位后按下组合键，Esc 取消录制。热键失效时可从系统托盘恢复窗口。</small>
    {rows.map(row => <div className="row binding" key={row.action}>
      {row.label}<div className="spacer"/>
      <button disabled={busy} aria-label={'录制' + row.label}
          onClick={() => { record(row.action); report(''); }}
          onBlur={() => record(undefined)} onKeyDown={event => capture(event, row.action)}>
        {recording === row.action ? '请按组合键' : keyLabel(rows, row.action)}
      </button>
      <small>{keys.find(k => k.action === row.action)?.accelerator !== row.accelerator ?
        '待保存' : row.registered ? '已注册' : isCapture(row.action) ? '面试时注册' : '冲突或注册失败'}</small>
      <button disabled={busy} onClick={() => change(row.action,
        DEFAULT_KEYS.find(k => k.action === row.action)!.accelerator)}>恢复默认</button>
    </div>)}
    <div className="row">
      <button className="primary" disabled={busy || !draft} onClick={() => void save(false)}>保存快捷键</button>
      <button disabled={busy} onClick={() => void save(true)}>全部恢复默认</button>
      <small role="status">{message}</small>
    </div>
  </article>;
}
