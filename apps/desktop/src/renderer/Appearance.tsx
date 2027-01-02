/** 仅持久化本地外观。半透明色施加在各分区的底色上，文字和图标不参与淡化。 */
import {MousePointer2} from 'lucide-react';
import {useHotkey} from './HotkeyEditor';
import {
  createContext, useContext, useEffect, useState, type CSSProperties, type ReactNode,
} from 'react';
import {BAR_HEIGHT, type WindowState} from '../bridge';
import {StealthTooltip} from './StealthTooltip';

type Theme = 'dark'|'light';
interface Appearance {
  theme: Theme;
  alpha: number;
}

const preferenceKey = 'shida.appearance';
const defaults: Appearance = {theme: 'dark', alpha: 84};

function readAppearance(): Appearance {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null');
    if (saved && typeof saved === 'object' && 'theme' in saved && 'alpha' in saved &&
        (saved.theme === 'dark' || saved.theme === 'light') &&
        typeof saved.alpha === 'number' && Number.isInteger(saved.alpha) &&
        saved.alpha >= 25 && saved.alpha <= 100) {
      return {theme: saved.theme, alpha: saved.alpha};
    }
  } catch {
    // 偏好损坏或系统禁止存储时仍能使用默认主题。
  }
  return defaults;
}

const AppearanceContext = createContext<{
  value: Appearance;
  change: (next: Appearance) => void;
}|null>(null);

export function AppearanceRoot({font, children}: {font: number; children: ReactNode}) {
  const [value, change] = useState(readAppearance);
  useEffect(() => {
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(value));
    } catch {
      // 存储配额不足时保留本次窗口的调整，不影响提问与紧停。
    }
  }, [value]);
  const style: CSSProperties & {'--bg-alpha': number} = {'--bg-alpha': value.alpha / 100};
  return <AppearanceContext.Provider value={{value, change}}>
    <div className={'app font-' + font} data-theme={value.theme} style={style}>
      {children}
      <StealthTooltip/>
    </div>
  </AppearanceContext.Provider>;
}

export function AppearanceControls() {
  const appearance = useContext(AppearanceContext);
  if (!appearance) throw new Error('缺少窗口外观上下文');
  const {value, change} = appearance;
  return <div className="appearance">
    <div className="segments" role="group" aria-label="主题">
      {(['dark', 'light'] as const).map(theme =>
        <button key={theme} aria-pressed={value.theme === theme}
            onClick={() => change({...value, theme})}>{theme === 'dark' ? '黑' : '白'}</button>)}
    </div>
    <label data-tip="背景不透明度，百分比越高背景越实">
      <span>透明度</span>
      <input type="range" min="25" max="100" step="1" aria-label="透明度" value={value.alpha}
          onChange={event => change({...value, alpha: event.target.valueAsNumber})}/>
      <output>{value.alpha}%</output>
    </label>
  </div>;
}

/** 顶栏整块作为保留区。只在跨越边界时发消息，子按钮间移动不会反复改变穿透。 */
export function WindowBar({state, children}: {state: WindowState; children: ReactNode}) {
  const normal = state.layout === 'normal';
  function report(inside: boolean) {
    if (state.passThrough) window.shida.setInteractiveZone(inside);
  }
  return <header className={normal ? 'titlebar' : 'toolbar'} data-layout={state.layout}
      style={{height: BAR_HEIGHT[state.layout]}} aria-label={normal ? '主窗口标题栏' : '窗口工具栏'}
      data-passthrough={state.passThrough} onMouseEnter={() => report(true)}
      onMouseLeave={() => report(false)}>
    {children}
  </header>;
}

export function PassThroughControl({enabled}: {enabled: boolean}) {
  const key = useHotkey();
  return <button className="pass-toggle" aria-pressed={enabled} aria-label="鼠标穿透"
      data-tip={(enabled ? '工具条可点 · 正文穿透中，点击关闭' : '开启正文穿透') + ' · ' + key('passThrough')}
      onClick={() => void window.shida.control('passThrough')}>
    <MousePointer2/>穿透{enabled ? '开' : '关'}
  </button>;
}
