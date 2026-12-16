/** 只在内存中解析 HTML。浏览器拿不到原始节点，清洗前也不会发起资源请求。 */
import {decodeHTML} from 'entities';
import {Parser, parseFragment, type DefaultTreeAdapterMap, type Token} from 'parse5';

type Element = DefaultTreeAdapterMap['element'];
type Child = DefaultTreeAdapterMap['childNode'];

const tags = [
  'p', 'div', 'span', 'br', 'hr', 'strong', 'b', 'em', 'i', 'del', 's',
  'u', 'mark', 'sub', 'sup', 'small', 'kbd', 'code', 'blockquote', 'a',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
] as const;
type Tag = typeof tags[number];
const allowed = new Set<string>(tags);
const blocked = new Set([
  'head', 'title', 'style', 'script', 'noscript', 'template', 'iframe',
  'object', 'embed', 'form', 'input', 'button', 'select', 'textarea',
  'svg', 'math', 'audio', 'video', 'canvas', 'link', 'meta', 'base',
]);

/** 只保留可展示的语义，永不把原始属性表透传给 React。 */
export interface SafeElement {
  kind: 'element';
  tag: Tag;
  children: SafeNode[];
  link?: string;
  start?: number;
  colSpan?: number;
  rowSpan?: number;
}

export type SafeNode = string|SafeElement|
    {kind: 'code'; language: string; text: string}|
    {kind: 'literal'; text: string};

function attr(element: Element, name: string): string | undefined {
  return element.attrs.find(item => item.name === name)?.value;
}

/** 此地址只供宿主确认，不会放进 href、src 或其他可导航属性。 */
function externalLink(value = ''): string | undefined {
  if (!/^https:\/\/[^/\\]/i.test(value) || /[\s\\\u0000-\u001f\u007f]/.test(value)) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // 流式截断或无效的地址只显示链接文字。
  }
  return undefined;
}

function span(value = ''): number | undefined {
  return /^[1-9]\d?$/.test(value) ? Number(value) : undefined;
}

/** 预格式区只剥外层容器。内层标签是示例源码，不能丢失尖括号或再次解析。 */
function codeContent(element: Element, html: string): string {
  const location = element.sourceCodeLocation;
  if (!location?.startTag) return '';
  return decodeHTML(html.slice(location.startTag.endOffset,
      location.endTag?.startOffset ?? location.endOffset));
}

function codeBlock(element: Element, html: string): SafeNode {
  const content = element.childNodes.filter(node =>
    !('value' in node && !node.value.trim()));
  const first = content[0];
  const code = content.length === 1 && 'tagName' in first && first.tagName === 'code' ?
      first : element;
  const classes = attr(code, 'class') ?? attr(element, 'class') ?? '';
  const language = /(?:^|\s)lang(?:uage)?-([\w+#.-]{1,32})(?:\s|$)/i.exec(classes)?.[1];
  return {kind: 'code', language: language?.toLowerCase() ?? 'text',
    text: codeContent(code, html)};
}

/** 深度异常只影响当前分支；用原始区间作文本，避免递归耗尽调用栈。 */
function clean(node: Child, html: string, depth: number): SafeNode[] {
  if ('value' in node) return [node.value];
  if (!('tagName' in node)) return [];
  const tag = node.tagName;
  if (blocked.has(tag) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') return [];
  if (tag === 'img') {
    const alt = attr(node, 'alt')?.trim();
    return [alt ? '[图片: ' + alt + ']' : '[图片]'];
  }
  const location = node.sourceCodeLocation;
  if (depth >= 64) {
    return [{kind: 'literal', text: location ?
      html.slice(location.startOffset, location.endOffset) : '…'}];
  }
  if (tag === 'pre') return [codeBlock(node, html)];
  if (tag === 'code') {
    return [{kind: 'element', tag, children: [codeContent(node, html)]}];
  }
  const children = node.childNodes.flatMap(child => clean(child, html, depth + 1));
  if (!allowed.has(tag)) {
    // HTML 解析器把 List<T> 的类型参数认作未闭合标签。仅恢复无属性的类型名。
    const start = location?.startTag;
    const raw = start && html.slice(start.startOffset, start.endOffset);
    if (raw && !location?.endTag && /^<[A-Z]\w*>$/.test(raw)) children.unshift(raw);
    return children;
  }
  const result: SafeElement = {kind: 'element', tag: tag as Tag, children};
  if (tag === 'a') result.link = externalLink(attr(node, 'href'));
  if (tag === 'ol') {
    const start = attr(node, 'start');
    if (start && /^-?\d{1,9}$/.test(start)) result.start = Number(start);
  }
  if (tag === 'td' || tag === 'th') {
    result.colSpan = span(attr(node, 'colspan'));
    result.rowSpan = span(attr(node, 'rowspan'));
  }
  return [result];
}

/** 只在文档开头识别整页，避免把围栏中的示例误判为页面。 */
export function isDocument(source: string): boolean {
  return /^\s*(?:<!doctype\s+html\b|<(?:html|head|body)\b)/i.test(source);
}

/** head 中的非标准裸文本会让解析器提前创建隐式 body，额外记录显式正文边界。
 * 通过标签事件取位置，避免把脚本、注释和属性里的 <body> 字符串当成正文。
 */
class PageParser extends Parser<DefaultTreeAdapterMap> {
  start?: number;
  end?: number;

  override onStartTag(token: Token.TagToken): void {
    if (token.tagName === 'body') this.start ??= token.location?.endOffset;
    super.onStartTag(token);
  }

  override onEndTag(token: Token.TagToken): void {
    if (token.tagName === 'body') this.end ??= token.location?.startOffset;
    super.onEndTag(token);
  }
}

/** 整页只取正文；片段保持上下文，避免浏览器隐式加载图片或执行自定义元素。 */
export function sanitize(html: string): SafeNode[] {
  const options = {sourceCodeLocationInfo: true};
  let nodes: Child[];
  if (isDocument(html)) {
    const page = new PageParser(options);
    page.tokenizer.write(html, true);
    const root = page.document.childNodes.find((node): node is Element =>
      'tagName' in node && node.tagName === 'html');
    const body = root?.childNodes.find((node): node is Element =>
      'tagName' in node && node.tagName === 'body');
    const {start, end} = page;
    nodes = body?.childNodes ?? [];
    // HTML 容错可能将 body 结束后的文本合并进最后一个文本节点，按源码边界截断。
    if (start !== undefined && (!body?.sourceCodeLocation ||
        nodes.some(node => (node.sourceCodeLocation?.endOffset ?? 0) > (end ?? html.length)))) {
      html = html.slice(start, end);
      nodes = parseFragment(html, options).childNodes;
    }
  } else {
    nodes = parseFragment(html, options).childNodes;
  }
  return nodes.flatMap(node => clean(node, html, 0));
}
