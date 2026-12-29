/**
 * 纯窗口内 DOM 下拉选择器，彻底替代原生 <select>。
 *
 * 为什么不用原生 <select>：
 * Windows 下 Chromium 展开原生 <select> 时会创建独立的顶层系统弹出窗口（HWND），
 * 该子窗口不继承主 BrowserWindow 的 setContentProtection(true)（WDA_EXCLUDEFROMCAPTURE），
 * 会导致整屏共享时主窗口隐身、下拉菜单却在面试官画面中悬空暴露。
 * 本组件将弹层通过 Portal 渲染在主窗口 .app 节点内部，零系统子窗口，100% 受内容保护隐身覆盖。
 */
import {ChevronDown} from 'lucide-react';
import {useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties} from 'react';
import {createPortal} from 'react-dom';

export interface StealthOption {
  value: string;
  label: string;
  disabled?: boolean;
  group?: string;
}

export interface StealthSelectProps {
  value: string;
  options: StealthOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  'aria-label'?: string;
  tip?: string;
  className?: string;
}

/** 在当前受保护窗口视口内自动计算向下或向上展开位置，防止被任意滚动容器裁剪或越出窗口。 */
function computeMenuStyle(trigger: HTMLElement): CSSProperties {
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth || 800;
  const vh = window.innerHeight || 600;
  if (!rect.width && !rect.height) {
    return {left: 0, top: 0, minWidth: 132, maxHeight: 240};
  }
  const minWidth = Math.min(Math.max(rect.width, 132), vw - 12);
  const left = Math.max(6, Math.min(rect.left, vw - minWidth - 6));
  const below = vh - rect.bottom - 8;
  const above = rect.top - 8;
  const flipUp = below < 160 && above > below;
  if (flipUp) {
    return {
      left,
      bottom: Math.max(6, vh - rect.top + 4),
      minWidth,
      maxWidth: vw - 12,
      maxHeight: Math.min(260, Math.max(96, above)),
    };
  }
  return {
    left,
    top: Math.max(6, rect.bottom + 4),
    minWidth,
    maxWidth: vw - 12,
    maxHeight: Math.min(260, Math.max(96, below)),
  };
}

export function StealthSelect({
  value,
  options,
  onChange,
  disabled = false,
  'aria-label': ariaLabel,
  tip,
  className,
}: StealthSelectProps) {
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>();
  const [activeIndex, setActiveIndex] = useState(-1);

  const selected = options.find(item => item.value === value) ?? options[0];

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    setStyle(computeMenuStyle(triggerRef.current));
    const idx = options.findIndex(item => item.value === value && !item.disabled);
    setActiveIndex(idx >= 0 ? idx : options.findIndex(item => !item.disabled));
  }, [open, options, value]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (triggerRef.current?.contains(target) || menuRef.current?.contains(target))) {
        return;
      }
      setOpen(false);
    };
    const onResize = () => setOpen(false);
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  function move(step: 1 | -1) {
    const enabled = options.map((opt, idx) => ({opt, idx})).filter(item => !item.opt.disabled);
    if (!enabled.length) return;
    const pos = enabled.findIndex(item => item.idx === activeIndex);
    const next = enabled[(pos + step + enabled.length) % enabled.length].idx;
    setActiveIndex(next);
  }

  function choose(nextValue: string) {
    setOpen(false);
    if (nextValue !== value) onChange(nextValue);
  }

  const host = typeof document !== 'undefined' ?
      (document.querySelector('.app') ?? document.body) : null;

  let currentGroup: string | undefined;

  return <>
    <button
      ref={triggerRef}
      type="button"
      value={value}
      role="combobox"
      aria-label={ariaLabel}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      data-tip={tip}
      disabled={disabled}
      className={['stealth-select', className].filter(Boolean).join(' ')}
      onClick={event => {
        // 阻止包裹在外层 <label> 内时的默认合成二次点击行为。
        event.preventDefault();
        if (!disabled) setOpen(prev => !prev);
      }}
      onKeyDown={event => {
        if (disabled) return;
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          if (!open) setOpen(true);
          else move(1);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          if (!open) setOpen(true);
          else move(-1);
        } else if ((event.key === 'Enter' || event.key === ' ') && open) {
          event.preventDefault();
          const target = options[activeIndex];
          if (target && !target.disabled) choose(target.value);
        }
      }}>
      <span className="stealth-select-label">{selected?.label ?? ''}</span>
      <ChevronDown size={14}/>
    </button>
    {open && host && createPortal(
      <div
        ref={menuRef}
        id={menuId}
        role="listbox"
        aria-label={ariaLabel ? ariaLabel + '选项' : undefined}
        style={style}
        className="stealth-menu scroll">
        {options.map((option, index) => {
          const showGroup = option.group && option.group !== currentGroup;
          if (option.group) currentGroup = option.group;
          return <div key={option.value + ':' + index} className="stealth-option-wrap">
            {showGroup && <div className="stealth-group" role="presentation">{option.group}</div>}
            <button
              type="button"
              role="option"
              data-value={option.value}
              disabled={option.disabled}
              aria-selected={option.value === value}
              data-highlight={index === activeIndex}
              className="stealth-option"
              onMouseEnter={() => { if (!option.disabled) setActiveIndex(index); }}
              onMouseDown={event => event.preventDefault()}
              onClick={() => { if (!option.disabled) choose(option.value); }}>
              {option.label}
            </button>
          </div>;
        })}
      </div>,
      host,
    )}
  </>;
}
