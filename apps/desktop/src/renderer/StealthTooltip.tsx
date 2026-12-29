/**
 * 纯窗口内 DOM 悬浮提示层，彻底替代原生 HTML title 属性。
 *
 * 为什么禁止使用原生 title 属性：
 * Windows 下 Chromium 悬停原生 title 时会创建独立的 OS 级顶层 Tooltip 窗口（HWND），
 * 该子窗口不继承主 BrowserWindow 的 setContentProtection(true)（WDA_EXCLUDEFROMCAPTURE），
 * 会在屏幕共享或录屏画面中直接浮现白底黑字提示框，暴露隐藏窗口的存在。
 * 本组件通过事件委托监听带 data-tip 的元素，在 .app 内部渲染纯 DOM 浮层，零系统子窗口。
 */
import {useEffect, useLayoutEffect, useRef, useState, type CSSProperties} from 'react';

interface TipState {
  text: string;
  anchor: HTMLElement;
}

const SHOW_DELAY_MS = 260;
const EDGE_GAP = 8;

/** 计算提示框在受保护窗口内的定位，优先位于目标下方，空间不足时自动翻转到上方并水平防溢出。 */
function computeTipStyle(anchor: HTMLElement, tip: HTMLElement | null): CSSProperties {
  const rect = anchor.getBoundingClientRect();
  const vw = window.innerWidth || 800;
  const vh = window.innerHeight || 600;
  const width = tip?.offsetWidth || 180;
  const height = tip?.offsetHeight || 28;
  const center = rect.left + rect.width / 2;
  const left = Math.max(EDGE_GAP, Math.min(center - width / 2, vw - width - EDGE_GAP));
  const belowTop = rect.bottom + 6;
  const aboveTop = rect.top - height - 6;
  const top = belowTop + height + EDGE_GAP <= vh || aboveTop < EDGE_GAP ?
      Math.min(belowTop, Math.max(EDGE_GAP, vh - height - EDGE_GAP)) : aboveTop;
  return {left, top};
}

/** 从事件目标向上查找最近的带有效 data-tip 的元素。 */
function findTipAnchor(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const anchor = target.closest<HTMLElement>('[data-tip]');
  if (!anchor) return null;
  const text = anchor.dataset.tip?.trim();
  return text ? anchor : null;
}

export function StealthTooltip() {
  const [tip, setTip] = useState<TipState | null>(null);
  const [style, setStyle] = useState<CSSProperties>();
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    function clearTimer() {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }

    function hide() {
      clearTimer();
      anchorRef.current = null;
      setTip(null);
    }

    function scheduleShow(anchor: HTMLElement) {
      const text = anchor.dataset.tip?.trim();
      if (!text) {
        hide();
        return;
      }
      if (anchorRef.current === anchor) return;
      clearTimer();
      anchorRef.current = anchor;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (!anchor.isConnected) return;
        const latest = anchor.dataset.tip?.trim();
        if (latest) setTip({text: latest, anchor});
      }, SHOW_DELAY_MS);
    }

    const onPointerOver = (event: PointerEvent) => {
      const anchor = findTipAnchor(event.target);
      if (anchor) scheduleShow(anchor);
      else hide();
    };

    const onPointerOut = (event: PointerEvent) => {
      const current = anchorRef.current;
      if (!current) return;
      const related = event.relatedTarget as Node | null;
      if (related && current.contains(related)) return;
      hide();
    };

    const onFocusIn = (event: FocusEvent) => {
      const anchor = findTipAnchor(event.target);
      if (anchor) scheduleShow(anchor);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };

    document.addEventListener('pointerover', onPointerOver, true);
    document.addEventListener('pointerout', onPointerOut, true);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', hide, true);
    document.addEventListener('scroll', hide, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', hide);
    window.addEventListener('resize', hide);
    return () => {
      clearTimer();
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', hide, true);
      document.removeEventListener('scroll', hide, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', hide);
      window.removeEventListener('resize', hide);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip) return;
    if (!tip.anchor.isConnected) {
      setTip(null);
      return;
    }
    setStyle(computeTipStyle(tip.anchor, tipRef.current));
  }, [tip]);

  if (!tip) return null;
  return <div ref={tipRef} role="tooltip" className="stealth-tooltip" style={style}>{tip.text}</div>;
}
