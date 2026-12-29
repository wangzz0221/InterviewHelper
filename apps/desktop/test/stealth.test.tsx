// @vitest-environment jsdom
/** 验证纯窗口内隐蔽提示组件行为，并静态守卫全仓渲染层禁止出现原生 <select> 或 DOM title 属性。 */
import {readdirSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {StealthTooltip} from '../src/renderer/StealthTooltip';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('StealthTooltip 悬停带 data-tip 按钮后在窗口内显示提示，移出或点击立即隐藏', () => {
  vi.useFakeTimers();
  render(
    <div className="app">
      <button data-tip="隐藏 · Ctrl+Shift+H">隐藏</button>
      <StealthTooltip/>
    </div>,
  );
  const btn = screen.getByRole('button', {name: '隐藏'});
  expect(btn.getAttribute('title')).toBeNull();

  // 悬停后需等待防抖延迟才出现，避免鼠标快速掠过工具栏时闪现。
  fireEvent.pointerOver(btn);
  expect(screen.queryByRole('tooltip')).toBeNull();
  act(() => { vi.advanceTimersByTime(300); });
  expect(screen.getByRole('tooltip').textContent).toBe('隐藏 · Ctrl+Shift+H');

  // 点击或移出立即隐藏，不遮挡操作。
  fireEvent.pointerDown(btn);
  expect(screen.queryByRole('tooltip')).toBeNull();

  // 键盘聚焦同样触发，按 Escape 立即关闭。
  fireEvent.focusIn(btn);
  act(() => { vi.advanceTimersByTime(300); });
  expect(screen.getByRole('tooltip').textContent).toBe('隐藏 · Ctrl+Shift+H');
  fireEvent.keyDown(window, {key: 'Escape'});
  expect(screen.queryByRole('tooltip')).toBeNull();
});

it('防录屏守卫：渲染层源码中不存在原生 <select> 标签或 HTML 原生 title 属性', () => {
  const dirs = [
    join(rootDir, 'apps', 'desktop', 'src', 'renderer'),
    join(rootDir, 'packages', 'answer-view', 'src'),
  ];
  const violations: string[] = [];
  // 仅匹配小写开头的原生 HTML 元素标签中携带 title=，忽略大写自定义 React 组件的业务 prop。
  const nativeTitleRe = /<[a-z][a-z0-9-]*\b[^>]*\btitle\s*=/g;
  const nativeSelectRe = /<select\b/g;

  for (const dir of dirs) {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.tsx')) continue;
      const fullPath = join(dir, file);
      // 剥离块注释与单行注释，只扫描真实 JSX/TS 代码中的原生标签与属性。
      const source = readFileSync(fullPath, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
      if (nativeSelectRe.test(source)) {
        violations.push(`${file}: 检测到原生 <select> 标签`);
      }
      if (nativeTitleRe.test(source)) {
        violations.push(`${file}: 检测到原生 HTML title 属性`);
      }
      nativeSelectRe.lastIndex = 0;
      nativeTitleRe.lastIndex = 0;
    }
  }
  expect(violations).toEqual([]);
});
