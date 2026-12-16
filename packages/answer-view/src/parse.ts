/** 从当前版本的累计原文重新解析，不拼接分片 DOM，也不缓存跨版本中间状态。 */
import type {ContentFormat} from '@shida/contracts';
import {escapeText} from 'entities';
import {Marked, Tokenizer} from 'marked';

import {isDocument, sanitize, type SafeNode} from './sanitize.js';

export type AnswerFormat = `${ContentFormat}`;

const markdown = new Marked({
  gfm: true,
  breaks: true,
  tokenizer: {
    html(source) {
      const token = Tokenizer.prototype.html.call(this, source);
      if (!token) return undefined;
      // GFM 默认把块级 HTML 一直读到空行。模型常在闭标签下一行直接续写围栏。
      const tag = /^ {0,3}<(table|div|section|article|ol|ul|p|blockquote|h[1-6])\b/i
          .exec(token.raw)?.[1];
      if (!tag) return token;
      const close = new RegExp('</' + tag + '>[^\\S\\n]*\\n', 'i').exec(token.raw);
      if (!close) return token;
      const raw = token.raw.slice(0, close.index + close[0].length);
      return {...token, raw, text: raw};
    },
  },
  renderer: {
    // 仅向离线解析器输出转义后的源码，避免默认渲染器另加换行，污染单块复制。
    code({lang, text}) {
      const name = /^[\w+#.-]{1,32}(?=\s|$)/.exec(lang ?? '')?.[0] ?? 'text';
      return '<pre><code class="language-' + name + '">' + escapeText(text) +
          '</code></pre>\n';
    },
    codespan({raw}) {
      const width = /^`+/.exec(raw)?.[0].length ?? 1;
      return '<code>' + escapeText(raw.slice(width, -width)) + '</code>';
    },
    checkbox({checked}) {
      return checked ? '[x] ' : '[ ] ';
    },
  },
});

function parseContent(source: string, format: AnswerFormat): SafeNode[] {
  if (format === 'html' || isDocument(source)) {
    return sanitize(source);
  }
  return sanitize(markdown.parse(source, {async: false}));
}

/** 格式只决定如何识别排版，所有富文本路径必须经过同一个白名单。 */
export function renderAnswerContent(sourceText: string, contentFormat: AnswerFormat): SafeNode[] {
  if (contentFormat === 'text') return [{kind: 'literal', text: sourceText}];
  try {
    return parseContent(sourceText, contentFormat);
  } catch {
    // 只在整段解析失败后按空行隔离坏块。兜底文本同样不进入 HTML 解释器。
    return sourceText.split(/\r?\n[ \t]*\r?\n/).flatMap((block): SafeNode[] => {
      try {
        return parseContent(block, contentFormat);
      } catch {
        return [{kind: 'literal', text: block}];
      }
    });
  }
}
