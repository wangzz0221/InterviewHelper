/** 导出与排版共用清洗结果，完全不读取界面 DOM 或工具栏。 */
import {renderAnswerContent, type AnswerFormat} from './parse.js';
import type {SafeNode} from './sanitize.js';

const blocks = new Set([
  'p', 'div', 'hr', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'dl', 'dt', 'dd', 'li',
]);

/** 只合并普通正文中的排版空白；代码不参与 trim 或全局空白替换。 */
export function plainText(nodes: SafeNode[], depth = 0): string {
  const lines: string[] = [];
  let inline = '';
  let space = false;

  // 延迟输出普通空格，防止 trim 误删行内源码两端的缩进。
  function append(value: string): void {
    if (!value) return;
    if (space && inline) inline += ' ';
    inline += value;
    space = false;
  }

  function flush(): void {
    if (inline) lines.push(inline);
    inline = '';
    space = false;
  }

  function visit(node: SafeNode): void {
    if (typeof node === 'string') {
      if (/^\s/.test(node)) space = true;
      append(node.trim().replace(/\s+/g, ' '));
      if (/\s$/.test(node)) space = true;
    } else if (node.kind !== 'element') {
      flush();
      lines.push(node.text);
    } else if (node.tag === 'br') {
      flush();
    } else if (node.tag === 'ol' || node.tag === 'ul') {
      flush();
      let index = node.start ?? 1;
      for (const item of node.children) {
        if (typeof item === 'string' || item.kind !== 'element' || item.tag !== 'li') continue;
        const marker = node.tag === 'ol' ? String(index++) + '. ' : '- ';
        lines.push('  '.repeat(depth) + marker + plainText(item.children, depth + 1));
      }
    } else if (node.tag === 'tr') {
      flush();
      const cells = node.children.filter(cell => typeof cell !== 'string' &&
        cell.kind === 'element' && (cell.tag === 'td' || cell.tag === 'th'));
      lines.push(cells.map(cell => plainText([cell], depth)).join('\t'));
    } else if (blocks.has(node.tag)) {
      flush();
      const text = plainText(node.children, depth);
      if (text) lines.push(text);
    } else if (node.tag === 'code') {
      append(node.children.join(''));
    } else {
      node.children.forEach(visit);
    }
  }
  nodes.forEach(visit);
  flush();
  return lines.join('\n');
}

/** 提取可直接复制或导出的纯文本，不混入标签、行号及控件文案。 */
export function extractPlainText(sourceText: string, contentFormat: AnswerFormat): string {
  return plainText(renderAnswerContent(sourceText, contentFormat));
}
