/** 验证流式前缀、阅读位置、独立滚动以及切换版本时的局部状态。 */
import {readFileSync} from 'node:fs';
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

import * as highlighter from '../src/highlight.js';
import {AnswerView, extractPlainText} from '../src/index.js';
import * as sanitizer from '../src/sanitize.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('宿主确认写入才提示已复制，1.5 秒恢复并在卸载时清理定时器', async () => {
  vi.useFakeTimers();
  try {
    const copy = vi.fn(async (_text: string) => {});
    const {unmount} = render(<AnswerView answerVersionId="a" contentFormat="markdown"
        sourceText={'~~~python\nprint(1)\n~~~'} onCopyCode={copy}/>);
    const button = screen.getByText('复制代码');
    copy.mockRejectedValueOnce(new Error('写入失败'));
    await act(async () => { fireEvent.click(button); });
    expect(screen.getByRole('status').textContent).toContain('复制失败');
    await act(async () => { fireEvent.click(button); });
    expect(copy).toHaveBeenLastCalledWith('print(1)');
    expect(screen.queryByRole('status')).toBeNull();
    act(() => { vi.advanceTimersByTime(1499); });
    expect(button.textContent).toBe('已复制');
    act(() => { vi.advanceTimersByTime(1); });
    expect(button.textContent).toBe('复制代码');
    await act(async () => { fireEvent.click(button); });
    expect(button.textContent).toBe('已复制');
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

describe('FMT-03 流式累计原文', () => {
  it('首片只有半个标签或空容器时不留白，接收提示不进入导出', () => {
    const view = (source: string) => <AnswerView answerVersionId="a" contentFormat="html"
        status="running" sourceText={source}/>;
    const {container, rerender} = render(view('<str'));
    for (const source of ['<str', '<strong>', '<table><tr><td>']) {
      rerender(view(source));
      expect(container.querySelector('.av-body')?.textContent?.trim()).toBeTruthy();
      expect(extractPlainText(source, 'html')).not.toContain('正在接收');
    }
    rerender(view('<table><tr><td>第一行'));
    expect(container.querySelector('.av-body')?.textContent).toBe('第一行');
  });

  it('逐 UTF-16 单元更新，跨中文、代理对、标签、实体、表格和围栏，终态与一次解析相同', () => {
    const source = [
      '首段', '', '中文𠀀 <strong>结论 &amp; 解析</strong>', '',
      '|甲|乙|', '|---|---|', '|三|四|', '', '```html', '  <b>示例</b>', '```',
    ].join('\n');
    const view = (text: string, status: 'running'|'completed') =>
        <AnswerView answerVersionId="a" contentFormat="mixed" sourceText={text} status={status}/>;
    const {container, rerender} = render(view('首段', 'running'));
    const first = container.querySelector('p');
    for (let i = 2; i <= source.length; i++) {
      rerender(view(source.slice(0, i), 'running'));
      expect(container.querySelector('p')).toBe(first);
      expect(container.querySelector('.av-body')?.textContent).toContain('首段');
    }
    rerender(view(source, 'completed'));
    const once = render(view(source, 'completed'));
    expect(container.innerHTML).toBe(once.container.innerHTML);
    expect(container.querySelector('strong')?.textContent).toBe('结论 & 解析');
    expect(container.querySelector('td')?.textContent).toBe('三');
    expect(container.querySelector('pre')?.textContent).toBe('  <b>示例</b>');
  });

  it('HTML 半个标签和实体不吞掉已经收到的正文', () => {
    const source = '<p>第一段</p><strong>中文 &amp; 结论</strong>';
    const view = (text: string) =>
        <AnswerView answerVersionId="a" contentFormat="html" sourceText={text} status="running"/>;
    const {container, rerender} = render(view(''));
    for (let i = 4; i <= source.length; i++) {
      rerender(view(source.slice(0, i)));
      expect(container.querySelector('.av-body')?.textContent).toContain('第');
    }
    expect(container.querySelector('strong')?.textContent).toBe('中文 & 结论');
  });

  it('中断时未闭合围栏仍可读可复制，不补造后缀', () => {
    const source = '说明\n\n```python\n    print("未完成';
    const copy = vi.fn();
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="auto"
        status="interrupted" sourceText={source} onCopyCode={copy}/>);
    expect(container.querySelector('pre')?.textContent).toBe('    print("未完成');
    fireEvent.click(screen.getByText('复制代码'));
    expect(copy).toHaveBeenCalledWith('    print("未完成');
  });
});

it('FMT-04 表格和代码各自滚动，折行不影响相邻块和工具栏', () => {
  // 读取实际发布样式的源文件，而非只检查类名。几何尺寸由桌面联调验证。
  const css = document.createElement('style');
  css.textContent = readFileSync('src/styles.css', 'utf8');
  document.head.append(css);
  try {
    const wide = 'x'.repeat(500);
    const source = '|列|\n|---|\n|' + wide + '|\n\n```js\n' + wide + '\n```\n\n~~~go\nx\n~~~';
    const {container} = render(<AnswerView answerVersionId="a" className="host"
        contentFormat="markdown" sourceText={source}/>);
    const table = container.querySelector('.host .av-table-scroll')!;
    const [pre, other] = container.querySelectorAll('.av-code-scroll');
    expect(table.querySelector('table')).not.toBeNull();
    expect(pre.contains(table)).toBe(false);
    expect(pre.querySelector('button')).toBeNull();
    for (const block of [table, pre, other]) {
      expect(getComputedStyle(block).overflowX).toBe('auto');
      expect(getComputedStyle(block).maxWidth).toBe('100%');
    }
    const wrap = screen.getAllByText('折行')[0];
    expect(getComputedStyle(pre).whiteSpace).toBe('pre');
    fireEvent.click(wrap);
    expect(wrap.getAttribute('aria-pressed')).toBe('true');
    expect(getComputedStyle(pre).whiteSpace).toBe('pre-wrap');
    expect(getComputedStyle(other).whiteSpace).toBe('pre');
    fireEvent.click(wrap);
    expect(getComputedStyle(pre).whiteSpace).toBe('pre');
  } finally {
    css.remove();
  }
});

describe('FMT-07 版本与异常隔离', () => {
  it('同版本保留折行，换版本重置折行和原文模式，只复制新版本', () => {
    const copy = vi.fn();
    const view = (id: string, code: string) => <AnswerView answerVersionId={id}
        contentFormat="auto" sourceText={'~~~go\n' + code} onCopyCode={copy}/>;
    const {container, rerender} = render(view('a', '旧'));
    fireEvent.click(screen.getByText('折行'));
    rerender(view('a', '旧正文'));
    expect(screen.getByText('折行').getAttribute('aria-pressed')).toBe('true');
    rerender(view('b', '新版'));
    expect(screen.getByText('折行').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByText('查看原文'));
    rerender(view('c', '当前版本'));
    expect(container.textContent).not.toMatch(/旧|新版/);
    expect(container.querySelector('[data-answer-version-id="c"]')).not.toBeNull();
    fireEvent.click(screen.getByText('复制代码'));
    expect(copy.mock.calls).toEqual([['当前版本']]);
  });

  it('模拟单块解析异常，原文仍是安全文本，首尾排版正常', () => {
    const original = sanitizer.sanitize;
    vi.spyOn(sanitizer, 'sanitize').mockImplementation(html => {
      if (html.includes('异常块')) throw new Error('模拟解析失败');
      return original(html);
    });
    const source = '**开头**\n\n异常块<img src=x>\n\n*结尾*';
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="mixed"
        sourceText={source}/>);
    expect(container.querySelector('strong')?.textContent).toBe('开头');
    expect(container.querySelector('.av-literal')?.textContent).toBe('异常块<img src=x>');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('em')?.textContent).toBe('结尾');
    expect(extractPlainText(source, 'mixed')).toBe('开头\n异常块<img src=x>\n结尾');
  });

  it('高亮器抛错只降级该代码块，不影响安全性或下一块', () => {
    vi.spyOn(highlighter, 'highlight').mockImplementationOnce(() => {
      throw new Error('模拟着色异常');
    });
    const source = '~~~html\n<img src=x>\n~~~\n\n~~~js\nconst x = 1;\n~~~';
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="auto"
        sourceText={source}/>);
    expect(container.querySelector('code')?.textContent).toBe('<img src=x>');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.av-keyword')?.textContent).toBe('const');
  });
});
