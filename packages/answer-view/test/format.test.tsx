/** 验证格式语义、源码边界以及不依赖界面 DOM 的纯文本导出。 */
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {highlight} from '../src/highlight.js';
import {AnswerView, extractPlainText} from '../src/index.js';

afterEach(cleanup);

describe('FMT-01 多格式正文', () => {
  it('支持 GFM 结构、嵌套列表和不可操作的任务标记', () => {
    const source = [
      '# 结论', '', '**重要**、*强调*、~~删除~~', '', '> 引用', '', '---', '',
      '1. 首项', '   - 子项', '', '- [x] 已完成', '- [ ] 待定', '',
      '| 方案 | 成本 |', '| --- | --- |', '| 甲 | 低 |',
    ].join('\n');
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="markdown"
        sourceText={source}/>);
    for (const [selector, value] of Object.entries({
      h1: '结论', strong: '重要', em: '强调', del: '删除', blockquote: '引用',
      'ol ul li': '子项', th: '方案', td: '甲',
    })) {
      expect(container.querySelector(selector)?.textContent?.trim()).toBe(value);
    }
    expect(container.querySelector('hr')).not.toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(container.textContent).toContain('[x] 已完成');
    expect(container.textContent).toContain('[ ] 待定');
  });

  it.each(['html', 'auto'] as const)('%s 整页只展示正文，忽略页面元信息及尾部', format => {
    const source = '<!doctype html><html><head><title>标题噪音</title>' +
        '<style>p{color:red}</style><script>noise()</script></head>' +
        '<body><h2>结果</h2>正文</body>额外文字</html>';
    const {container} = render(<AnswerView answerVersionId="a" contentFormat={format}
        sourceText={source}/>);
    expect(container.querySelector('h2')?.textContent).toBe('结果');
    expect(container.querySelector('.av-body')?.textContent).toBe('结果正文');
    expect(extractPlainText(source, format)).toBe('结果\n正文');
  });

  it('整页容错不显示 head 裸文本，也不误认脚本和注释中的 body', () => {
    const source = '<html><head>忽略<script>"<body>伪造</body>"</script></head>' +
        '<!-- <body>注释</body> --><body>真实正文</body></html>';
    expect(extractPlainText(source, 'auto')).toBe('真实正文');
  });

  it('保留 HTML 片段的上下标、换行和合理的单元格跨度', () => {
    const source = '<p>a<sup>2</sup><br>b<sub>1</sub></p><table><tr>' +
        '<th colspan="2" rowspan="99999">指标</th></tr></table>';
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="html"
        sourceText={source}/>);
    expect(container.querySelector('sup')?.textContent).toBe('2');
    expect(container.querySelector('sub')?.textContent).toBe('1');
    expect(container.querySelector('br')).not.toBeNull();
    expect(container.querySelector('th')?.colSpan).toBe(2);
    expect(container.querySelector('th')?.rowSpan).toBe(1);
  });

  it.each(['mixed', 'auto'] as const)('%s 紧邻的表格不吞掉后续围栏', format => {
    const source = '**先说结论**\n<table><tr><td>对比</td></tr></table>\n```go\nfunc f() {}\n```';
    const {container} = render(<AnswerView answerVersionId="a" contentFormat={format}
        sourceText={source}/>);
    const parts = container.querySelectorAll('strong, td, pre code');
    expect(Array.from(parts, part => part.textContent)).toEqual(['先说结论', '对比', 'func f() {}']);
  });

  it('纯文本格式不解释标签、实体或 Markdown，保留换行', () => {
    const source = ' **标题**\n  <strong>文字</strong> &amp;\n';
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="text"
        sourceText={source}/>);
    expect(container.querySelector('strong')).toBeNull();
    expect(container.querySelector('.av-body')?.textContent).toBe(source);
    expect(extractPlainText(source, 'text')).toBe(source);
  });
});

describe('FMT-02 正文与源码', () => {
  it('同一标签仅在正文排版，行内、围栏和单块复制保持源码及空格', () => {
    const tag = '<strong>先说结论</strong>';
    const code = '  ' + tag + '\n\t&lt;T&gt;  ';
    const source = tag + '\n\n`  ' + tag + '  `\n\n```html\n' + code +
        '\n```\n\n```python\nprint(2)\n```';
    const copy = vi.fn();
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="markdown"
        sourceText={source} onCopyCode={copy}/>);
    expect(container.querySelectorAll('strong')).toHaveLength(1);
    expect(container.querySelector('p code')?.textContent).toBe('  ' + tag + '  ');
    expect(container.querySelector('pre code')?.textContent).toBe(code);
    expect(container.querySelector('.av-tag')?.textContent).toBe('<strong');
    expect(container.querySelector('.av-language')?.textContent).toBe('html');
    screen.getAllByText('复制代码').forEach(button => fireEvent.click(button));
    expect(copy.mock.calls).toEqual([[code], ['print(2)']]);
  });

  it.each(['auto', 'markdown', 'mixed', 'html', 'text'] as const)(
      '%s 保留数学比较符和泛型', format => {
        expect(extractPlainText('a < b，List<T>', format)).toBe('a < b，List<T>');
      });

  it('HTML 预格式区保留源码，实体只解码一次', () => {
    const source = '<pre><code class="language-html">  <strong>x</strong>\n&amp;lt;</code></pre>';
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="html"
        sourceText={source}/>);
    expect(container.querySelector('strong')).toBeNull();
    expect(container.querySelector('code')?.textContent).toBe('  <strong>x</strong>\n&lt;');
  });

  it.each([
    ['python', 'def'], ['javascript', 'const'], ['typescript', 'interface'], ['html', '<div'],
    ['css', 'color'], ['json', 'true'], ['sql', 'SELECT'], ['bash', 'echo'],
    ['java', 'public'], ['cpp', 'namespace'], ['go', 'func'],
  ])('%s 高亮只切分文本，不改写源码', (language, word) => {
    const code = '  ' + word + ' "内容" 123\n\t';
    const tokens = highlight(code, language);
    expect(tokens.map(token => token.text).join('')).toBe(code);
    expect(tokens.find(token => token.text === word)?.kind).toBe(language === 'html' ? 'tag' : 'keyword');
  });
});

describe('FMT-06 纯文本和原文', () => {
  it('跨行内元素合并普通空格，但不裁掉行内源码的首尾空格', () => {
    expect(extractPlainText('foo<strong> bar </strong>baz', 'html')).toBe('foo bar baz');
    expect(extractPlainText('`  x  `', 'markdown')).toBe('  x  ');
  });

  it('保留列表层次、表格列和代码缩进，复制不受视图影响', () => {
    const source = [
      '**重点**', '', '- 方案', '  1. 细节', '', '|甲|乙|', '|---|---|', '|1|2|', '',
      '<p>解释 <em>文本</em></p>', '', '```py', '    x = 1', '\tprint(x)', '```',
    ].join('\n');
    const plain = '重点\n- 方案\n  1. 细节\n甲\t乙\n1\t2\n解释 文本\n    x = 1\n\tprint(x)';
    expect(extractPlainText(source, 'mixed')).toBe(plain);
    const onCopyPlainText = vi.fn();
    const onCopyRaw = vi.fn();
    const {container} = render(<AnswerView answerVersionId="a" contentFormat="mixed"
        sourceText={source} onCopyPlainText={onCopyPlainText} onCopyRaw={onCopyRaw}/>);
    fireEvent.click(screen.getByText('查看原文'));
    expect(container.querySelector('.av-literal')?.textContent).toBe(source);
    expect(container.querySelector('em')).toBeNull();
    fireEvent.click(screen.getByText('复制纯文本'));
    fireEvent.click(screen.getByText('复制原文'));
    expect(onCopyPlainText).toHaveBeenCalledWith(plain);
    expect(onCopyRaw).toHaveBeenCalledWith(source);
    fireEvent.click(screen.getByText('返回排版'));
    expect(container.querySelector('em')?.textContent).toBe('文本');
  });
});
