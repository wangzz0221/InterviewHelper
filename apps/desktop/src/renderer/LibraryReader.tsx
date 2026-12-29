/** 结构预览与原文对照。所有正文仅作为文本节点，不渲染资料中的 HTML 或外链。 */
import {useRef, useState} from 'react';
import type {DocumentSummary, ReadingNode, ReadingView} from '@shida/contracts';
import type {useLibraryReading} from './useLibraryReading';

/** 外发目的地和处理范围必须在发起操作之前可见。 */
export function OrganizeNotice({reading, count}: {reading: ReturnType<typeof useLibraryReading>; count?: number}) {
  const {llm, modelState, reloadModel} = reading;
  if (!llm?.configured) return <div className="model-retry">
    <small>{modelState === 'loading' ? '正在读取问答模型…' : modelState === 'failed' ?
      '未能读取问答模型。可以先本地导入。' : '尚未配置问答模型。可先本地导入，再到「设置 → 模型调用」配置。'}</small>
    {modelState !== 'loading' && <button onClick={() => void reloadModel()}>重新检测</button>}
  </div>;
  return <small className="organize-notice">{
    (count === undefined ? '选择文件后先核对处理量。' : '') +
    '将本份资料的提取文字' + (count === undefined ? '' : '（约 ' + count + ' 字）') +
    '分批发给 ' + new URL(llm.baseUrl).host + ' · ' + llm.model +
    '，可能产生费用。排版后校验原文，云端向量另行授权。'}</small>;
}

/** 排版结果只显示文本，避免 Markdown 中的链接、图片或脚本自动执行。 */
function displayText(node: ReadingNode): string {
  const text = node.markdown ?? node.text;
  if (node.kind === 'heading') return text.replace(/^\s*#+\s+/, '');
  if (node.kind === 'question' && node.markdown) return text.replace(/^>\s+/, '');
  return text;
}

const modes = ['整理结果', '原始正文', '对照查看', 'Markdown'] as const;

/** 目录只负责整理结果中的定位。其余视图完整使用可用宽度，原始正文直接展示。 */
export function LibraryReader({doc, view, apply, close, pending, localReady}: {
  doc: DocumentSummary; view: ReadingView; apply?: () => void;
  close: () => void; pending: boolean; localReady: boolean;
}) {
  const [mode, choose] = useState<typeof modes[number]>('整理结果');
  const [focus, select] = useState(-1);
  const content = useRef<HTMLDivElement>(null);
  const sections = view.nodes.filter(n => n.kind === 'heading').length;
  const questions = view.nodes.filter(n => n.kind === 'question').length;
  function jump(index: number) {
    select(index);
    requestAnimationFrame(() => {
      content.current?.querySelector('[data-node="' + index + '"]')?.scrollIntoView({block: 'start'});
    });
  }
  return <section className="reading-room">
    <div className="row">
      <button onClick={close} disabled={pending}>{apply ? '放弃预览' : '返回资料'}</button>
      <h2>{doc.title}</h2><div className="spacer"/>
      {apply && <button className="primary" onClick={apply} disabled={pending}>
        {localReady ? '应用并建库' : '应用并更新全文索引'}</button>}
    </div>
    <div className="reading-summary">
      <span>{view.mode === 'ai' ? 'AI 解析' : '本地解析'} · {sections} 个章节 · {questions} 组问答</span>
      <span className="success" data-tip={view.digest}>提取正文逐字校验通过</span>
    </div>
    {doc.parseWarning && <small className="warning">{doc.parseWarning}</small>}
    {apply && <div className="reading-ready" role="status">
      <strong>{view.mode === 'ai' ? 'AI 解析完成，待应用' : '本地解析完成，待应用'}</strong>
      <span>请核对章节和问答。应用后才会更新检索结果。{!localReady &&
        '如需混合检索，请再到「向量索引」建库。'}</span>
    </div>}
    <div className="library-tabs">{modes.map(item => <button key={item} aria-pressed={mode === item}
        onClick={() => choose(item)}>{item}</button>)}</div>
    <div className="reading-layout">
      {mode === '整理结果' && (sections > 0 || questions > 0) && <nav className="scroll" aria-label="资料目录">
        <strong>目录</strong>
        {view.nodes.map((node, i) => (node.kind === 'heading' || node.kind === 'question') &&
          <button key={i} data-tip={(node.level ? '第 ' + node.level + ' 级 · ' : '') + displayText(node).trim()}
              aria-pressed={focus === i} onClick={() => jump(i)}
              style={{paddingLeft: 6 + Math.log2((node.level || 2) + 1) * 12}}>
            {displayText(node).trim()}
          </button>)}
      </nav>}
      {(mode === '原始正文' || mode === '对照查看') &&
        <pre className="scroll reading-text" aria-label="原始提取正文">{view.source}</pre>}
      {mode === 'Markdown' && <pre className="scroll reading-text" aria-label="Markdown 源码">
        {view.mode === 'local' && /\.md$/i.test(doc.fileName) ? view.source : view.nodes.map(node => {
          if (node.markdown) return node.markdown;
          // 只添加排版标记，已有井号、代码、表格和标点均按原文保留。
          const level = node.kind === 'question' ? 3 : node.level;
          const prefix = level && !/^\s*#+\s/.test(node.text) ? '#'.repeat(level) + ' ' : '';
          return prefix + node.text;
        }).join(view.mode === 'ai' ? '\n\n' : '\n')}</pre>}
      {(mode === '整理结果' || mode === '对照查看') &&
        <div ref={content} className="scroll reading-text" aria-label="整理正文">
          {view.nodes.map((node, i) => <div key={i} data-node={i} className={'reading-' + node.kind}
              data-focus={mode === '整理结果' && focus === i} data-level={node.level}>
            {node.pageNumber && node.pageNumber !== view.nodes[i - 1]?.pageNumber &&
              <small>第 {node.pageNumber} 页</small>}
            {displayText(node)}
          </div>)}
        </div>}
    </div>
  </section>;
}
