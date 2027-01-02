/** 只展示当前回答的安全语义节点。所有对外动作都由用户点击触发。 */
import type {TerminalStatus} from '@shida/contracts';
import {createElement, memo, useEffect, useMemo, useState, type ReactNode} from 'react';

import {highlight} from './highlight.js';
import {renderAnswerContent, type AnswerFormat} from './parse.js';
import {plainText} from './plainText.js';
import type {SafeNode} from './sanitize.js';

type CopyHandler = (text: string) => void|Promise<void>;

export interface AnswerViewProps {
  answerVersionId: string;
  sourceText: string;
  contentFormat: AnswerFormat;
  status?: 'running'|`${TerminalStatus}`;
  className?: string;
  /** 实时卡只保留代码块工具，历史阅读与其他宿主默认保留整答操作。 */
  hideAnswerTools?: boolean;
  onCopyCode?: CopyHandler;
  onCopyPlainText?: CopyHandler;
  onCopyRaw?: CopyHandler;
  /** 仅请求宿主确认，组件自身从不打开链接。 */
  onOpenExternalLink?: (url: string) => void;
}

interface CopyProps {
  label: string;
  text: () => string;
  onCopy?: CopyHandler;
}

/** 宿主可以接管复制；浏览器不支持剪贴板时保留手动选取能力。 */
function CopyButton({label, text, onCopy}: CopyProps) {
  const [status, setStatus] = useState<'idle'|'pending'|'copied'|'failed'>('idle');
  // 定时器只属于本次成功状态，重新复制或切换回答版本时立即清理。
  useEffect(() => {
    if (status !== 'copied') return;
    const timer = setTimeout(() => setStatus('idle'), 1500);
    return () => clearTimeout(timer);
  }, [status]);
  async function copy(): Promise<void> {
    setStatus('pending');
    try {
      const value = text();
      if (onCopy) await onCopy(value);
      else await navigator.clipboard.writeText(value);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  }
  return <>
    <button type="button" disabled={status === 'pending'} onClick={copy}>
      {status === 'copied' ? '已复制' : label}
    </button>
    {status === 'failed' && <span role="status">复制失败，请手动选取</span>}
  </>;
}

interface CodeProps {
  text: string;
  language: string;
  onCopy?: CopyHandler;
}

const CodeBlock = memo(function CodeBlock({text, language, onCopy}: CodeProps) {
  const [wrap, setWrap] = useState(false);
  const content = useMemo(() => {
    try {
      return highlight(text, language).map(({kind, text}, index) =>
        kind === 'plain' ? text : <span key={index} className={'av-' + kind}>{text}</span>);
    } catch {
      // 着色属于可选增强，单块失败不应影响相邻正文或复制的源码。
      return text;
    }
  }, [text, language]);
  return <div className="av-code">
    <div className="av-tools">
      <span className="av-language">{language}</span>
      <button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>折行</button>
      <CopyButton label="复制代码" text={() => text} onCopy={onCopy}/>
    </div>
    <pre className={'av-code-scroll' + (wrap ? ' av-wrap' : '')}>
      <code>{content}</code>
    </pre>
  </div>;
});

const tableContainers = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr']);

/** 流式首片可能只有开始标签；只在尚无可读内容时展示界面提示，不写入导出结果。 */
function hasContent(nodes: SafeNode[]): boolean {
  return nodes.some(node => {
    if (typeof node === 'string') return node.trim() !== '';
    if (node.kind !== 'element') return true;
    return node.tag === 'hr' || hasContent(node.children);
  });
}

/** JSX 属性逐项构造。即便通过校验的链接也没有 href，不能绕过确认直接跳转。 */
function renderNodes(nodes: SafeNode[], props: AnswerViewProps): ReactNode {
  return nodes.map((node, key) => {
    if (typeof node === 'string') return node;
    if (node.kind === 'literal') return <span key={key} className="av-literal">{node.text}</span>;
    if (node.kind === 'code') {
      return <CodeBlock key={key} text={node.text} language={node.language}
          onCopy={props.onCopyCode}/>;
    }
    const {tag, link, children} = node;
    if (tag === 'br' || tag === 'hr') return createElement(tag, {key});
    const body = renderNodes(tableContainers.has(tag) ?
        children.filter(child => typeof child !== 'string' || child.trim()) : children, props);
    if (tag === 'a') {
      const confirm = props.onOpenExternalLink;
      return link && confirm ?
          <button key={key} type="button" className="av-link"
              onClick={() => confirm(link)}>{body}</button> :
          <span key={key}>{body}</span>;
    }
    if (tag === 'table') {
      return <div key={key} className="av-table-scroll"><table>{body}</table></div>;
    }
    if (tag === 'td' || tag === 'th') {
      return createElement(tag, {key, colSpan: node.colSpan, rowSpan: node.rowSpan}, body);
    }
    if (tag === 'ol') return <ol key={key} start={node.start}>{body}</ol>;
    return createElement(tag, {key}, body);
  });
}

function VersionView(props: AnswerViewProps) {
  const {sourceText, contentFormat, className, status, answerVersionId} = props;
  const [raw, setRaw] = useState(false);
  const nodes = useMemo(() => renderAnswerContent(sourceText, contentFormat),
      [sourceText, contentFormat]);
  return <section className={['answer-view', className].filter(Boolean).join(' ')}
      data-answer-version-id={answerVersionId} data-status={status}>
    {!props.hideAnswerTools && <div className="av-tools">
      <button type="button" aria-pressed={raw} onClick={() => setRaw(!raw)}>
        {raw ? '返回排版' : '查看原文'}
      </button>
      <CopyButton label="复制纯文本" text={() => plainText(nodes)} onCopy={props.onCopyPlainText}/>
      <CopyButton label="复制原文" text={() => sourceText} onCopy={props.onCopyRaw}/>
    </div>}
    <div className="av-body">
      {raw && !props.hideAnswerTools ? <pre className="av-literal">{sourceText}</pre> : hasContent(nodes) ?
          renderNodes(nodes, props) :
          <span role="status">{status === 'running' ? '正在接收正文…' : '暂无可显示的正文'}</span>}
    </div>
  </section>;
}

/** 同版本按位置复用稳定段落；切换版本时同时隔离原文开关、折行和复制状态。 */
export function AnswerView(props: AnswerViewProps) {
  return <VersionView key={props.answerVersionId} {...props}/>;
}
