/** 安全回归：无论来源格式，都只能从固定语义节点构造界面。 */
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {AnswerView, extractPlainText, renderAnswerContent} from '../src/index.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('FMT-05 严格白名单', () => {
  it.each(['html', 'mixed', 'markdown', 'auto'] as const)(
      '%s 不生成脚本、资源、可变样式、表单或自定义元素', format => {
        const source = [
          '<div id="root" class="av-tools" onclick="alert(1)" style="display:none">允许的正文',
          '<script>alert(1)</script><style>body{display:none}</style>',
          '<iframe src="https://example.org"></iframe><object data="file:///a"></object>',
          '<embed src="x"><form action="https://example.org"><input><button>伪造按钮</button></form>',
          '<img src=x onerror=alert(1)><picture><source srcset="https://example.org/x">',
          '<img src="https://example.org/t" alt="架构图"></picture>',
          '<svg onload="alert(1)"><a href="javascript:alert(1)">脚本</a></svg>',
          '<link rel="stylesheet" href="https://example.org/x"><video poster="x"></video>',
          '<custom-element data-secret="x">仍然可读</custom-element></div>',
        ].join('\n');
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const created = vi.spyOn(document, 'createElement');
        const {container} = render(<AnswerView answerVersionId="a" contentFormat={format}
            sourceText={source}/>);
        const body = container.querySelector('.av-body')!;
        expect(body.textContent).toContain('允许的正文');
        expect(body.textContent).toContain('仍然可读');
        expect(body.textContent).toContain('[图片: 架构图]');
        expect(body.textContent).not.toMatch(/alert|伪造按钮|display:none/);
        expect(body.querySelector('script, style, iframe, object, embed, form, input, button, ' +
            'img, svg, video, source, link, custom-element, [onclick], [onerror], [style], ' +
            '[src], [href], [id], [data-secret], .av-tools')).toBeNull();
        expect(created.mock.calls.some(([name]) => name === 'img')).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(JSON.stringify(renderAnswerContent(source, format))).not.toContain('example.org');
      });

  it('拒绝危险协议、相对路径、凭据、混淆协议及非法地址，仅 HTTPS 触发宿主确认', () => {
    const hrefs = [
      'javascript:alert(1)', 'jaVa&#x09;script:alert(1)', 'vbscript:msgbox(1)',
      'data:text/html,x', 'file:///C:/a', '//example.org', 'http://example.org',
      'https://user@example.org/', 'https://', 'https://[', 'https:///example.org',
    ];
    const source = hrefs.map((href, i) => '<a href="' + href + '">拒绝' + i + '</a>').join('') +
        '<a href="https://example.org/a?x=1&amp;y=2" target="_blank">文档</a>';
    const confirm = vi.fn();
    const open = vi.spyOn(window, 'open');
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="html"
        onOpenExternalLink={confirm} sourceText={source}/>);
    for (let i = 0; i < hrefs.length; i++) fireEvent.click(screen.getByText('拒绝' + i));
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', {name: '文档'}));
    expect(confirm.mock.calls).toEqual([['https://example.org/a?x=1&y=2']]);
    expect(container.querySelector('a, [href], [target]')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('Markdown 链接、图片及伪造的代码语言同样经过白名单', () => {
    const source = '[本地](file:///a) [脚本](javascript:alert%281%29) ![图片](https://example.org/a)' +
        '\n\n```html" onclick="alert(1)\n<img src=x onerror=alert(1)>\n```';
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="markdown"
        sourceText={source} onOpenExternalLink={vi.fn()}/>);
    expect(container.querySelector('.av-link, img, [src], [onclick], [onerror]')).toBeNull();
    expect(extractPlainText(source, 'markdown')).toBe(
        '本地 脚本 [图片: 图片]\n<img src=x onerror=alert(1)>');
    fireEvent.click(screen.getByText('查看原文'));
    expect(container.querySelector('.av-body')?.textContent).toBe(source);
    expect(container.querySelector('img, a')).toBeNull();
  });
});
