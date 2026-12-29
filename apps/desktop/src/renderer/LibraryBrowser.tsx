/** 资料列表只做本地筛选。用户主动查看分块后才读取长正文，切换资料时丢弃旧响应。 */
import {useEffect, useRef, useState} from 'react';
import {FileText, Search} from 'lucide-react';
import type {DocumentSummary, InterviewPackage} from '@shida/contracts';
import type {DocumentDetail} from '../bridge';
import {kinds} from './InterviewFields';
import {OrganizeNotice} from './LibraryReader';
import {StealthSelect} from './StealthSelect';
import {isMarkdown, type useLibraryReading} from './useLibraryReading';

type Reading = ReturnType<typeof useLibraryReading>;

const states = {fts_ready: '全文就绪', needs_review: '待核验', indexing: '索引中',
  hybrid_ready: '混合就绪', revoked: '已撤销', failed: '解析失败'};

/** 使用浏览器顶层模态窗口，避开资料详情的滚动与裁剪。默认聚焦取消，防止回车误删。 */
function DeleteDocumentDialog({title, cancel, remove}: {
  title: string; cancel: () => void; remove: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    if (element.showModal) element.showModal();
    else element.open = true;
    element.querySelector('button')?.focus();
    return () => element.close?.();
  }, []);
  return <dialog ref={dialog} className="delete-document" aria-label="删除资料"
      aria-describedby="deletion-impact" aria-modal="true" onCancel={cancel}>
    <h2>删除《{title}》？</h2>
    <p id="deletion-impact">将删除资料和检索索引，所有面试包将失去该资料。历史回答、分析记录与备份可能仍包含相关内容。</p>
    <div className="row"><button onClick={cancel}>取消</button>
      <button className="danger" onClick={remove}>确认删除</button></div>
  </dialog>;
}

function DocumentPane({doc, packages, modify, reading}: {
  reading: Reading;
  doc: DocumentSummary; packages: InterviewPackage[]; modify: (action: () => Promise<unknown>) => void;
}) {
  const {documentId: id, parseStatus} = doc;
  const revoked = parseStatus === 'revoked';
  const markdown = isMarkdown(doc);
  const organized = doc.structureMode === 'ai';
  const linked = revoked ? [] : packages.filter(pkg => pkg.documentVersionIds.includes(doc.versionId));
  const [deleting, confirm] = useState(false);
  const [expanded, expand] = useState(false);
  const [detail, display] = useState<DocumentDetail>();
  const [error, report] = useState(false);
  useEffect(() => {
    if (!expanded || revoked) return;
    let live = true;
    report(false);
    void window.shida.getDocumentDetail(id).then(value => {
      if (live && value.versionId === doc.versionId && value.parseStatus !== 'revoked') display(value);
      else if (live) report(true);
    }).catch(() => { if (live) report(true); });
    return () => { live = false; };
  }, [expanded, id, doc.versionId, revoked]);

  return <article className="library-detail scroll">
    <div className="row"><span className="badge">{kinds[doc.docKind]}</span>
      <small>{states[parseStatus]} · {doc.charCount} 字 · {doc.chunkCount} 块</small></div>
    <h2>{doc.title}</h2>
    {doc.fileName && doc.fileName !== doc.title && <small>{doc.fileName}</small>}
    {doc.parseWarning && <p className="warning">{doc.parseWarning}</p>}
    {!revoked && <section className="reading-actions">
      <small>{doc.structureRevision ? <>
        {organized ? <span className="parsed-by-ai">已 AI 解析</span> : '已本地解析'}
        {' · ' + doc.pointCount + ' 个知识点 · ' + doc.questionCount + ' 组问答'}
      </> : '旧版资料可直接在本地解析，无需上传。'}</small>
      <div className="row">
        {!!doc.structureRevision && <button className="primary"
            onClick={() => void reading.open(doc)}>阅读资料</button>}
        <button onClick={() => reading.start(doc, false)}>本地解析</button>
        {!markdown && !!doc.charCount && <button onClick={() => reading.start(doc, true)}>
          {organized ? '再次 AI 解析' : 'AI 解析'}</button>}
      </div>
      {!doc.charCount ? <small>未提取到文字，扫描件请先做文字识别。</small> :
        markdown ? <small>Markdown 使用原有标题和问答结构，本地解析无需联网。</small> : <>
          <small>{organized ? '再次解析会生成新预览，应用后才会替换当前结构。' :
            '本地解析按原有格式识别。AI 解析会根据内容整理标题和段落。'}</small>
          <OrganizeNotice reading={reading} count={doc.charCount}/>
        </>}
    </section>}
    <p>关联面试包　{linked.map(p => p.name).join('、') || '无'}</p>
    {revoked ? <p className="warning">已撤销，不再参与检索。</p> : <>
      <label><input type="checkbox" checked={doc.cloudConsent} onChange={e => {
        const cloudConsent = e.target.checked;
        modify(() => window.shida.setDocumentConsent({documentId: id, cloudConsent}));
      }}/>允许云端向量索引</label>
      <small>勾选不会立即上传。重建云端索引时还会列出本次发送范围。</small>
    </>}
    <div className="row">
      {!revoked && <button aria-expanded={expanded} onClick={() => expand(!expanded)}>
        {expanded ? '收起分块' : '分块详情'}</button>}
      <div className="spacer"/>
      {!revoked && <button onClick={() => modify(() => window.shida.revokeDocument(id))}>撤销停用</button>}
      <button className="danger" onClick={() => confirm(true)}>删除资料</button>
    </div>
    {deleting && <DeleteDocumentDialog title={doc.title} cancel={() => confirm(false)}
        remove={() => { confirm(false); modify(() => window.shida.deleteDocument(id)); }}/>}
    {expanded && !revoked && (error ? <p role="alert">读取失败，请刷新资料列表。</p> :
      !detail ? <p>正在读取分块…</p> : detail.chunks.length ? detail.chunks.map(chunk =>
        <section className="doc-row" key={chunk.chunkId}>
          <small>{chunk.titlePath || '正文'}{chunk.pageNumber && ' · 第 ' + chunk.pageNumber + ' 页'}</small>
          <p>{chunk.text}</p>
        </section>) : <small>没有可展示的文字分块。</small>)}
  </article>;
}

export function LibraryBrowser({docs, packages, selected, select, modify, startImport, reading}: {
  reading: Reading;
  docs: DocumentSummary[]; packages: InterviewPackage[]; selected: string;
  select: (id: string) => void; modify: (action: () => Promise<unknown>) => void; startImport: () => void;
}) {
  const [filter, search] = useState('');
  const [category, choose] = useState('');
  const matches = docs.filter(d => (!category || d.docKind === category) &&
    [d.title, d.fileName].join(' ').toLowerCase().includes(filter.trim().toLowerCase()));
  const doc = matches.find(d => d.documentId === selected) ?? matches[0];
  if (!docs.length) return <div className="empty"><FileText size={28}/>
    <h2>从一份简历或项目笔记开始</h2><button onClick={startImport}>导入第一份资料</button></div>;
  return <div className="library-browser">
    <div className="library-filters">
      <div className="search"><Search/><input aria-label="搜索资料" placeholder="搜索标题或文件名"
          value={filter} onChange={e => search(e.target.value)}/></div>
      <StealthSelect aria-label="筛选资料类型" value={category} onChange={choose}
          options={[
            {value: '', label: '全部类型'},
            ...Object.entries(kinds).map(([key, name]) => ({value: key, label: name})),
          ]}/>
    </div>
    {doc ? <div className="library-split">
      <div className="library-list scroll" role="group" aria-label="资料列表">
        {matches.map(d => <button key={d.documentId} aria-pressed={d === doc}
            onClick={() => select(d.documentId)}>
          <strong>{d.title}</strong><small>{kinds[d.docKind]} · {states[d.parseStatus]}
            {d.structureMode === 'ai' && <span className="parsed-by-ai"> · 已 AI 解析</span>}</small>
        </button>)}
      </div>
      <DocumentPane key={doc.versionId + doc.parseStatus + doc.structureRevision}
          {...{doc, packages, modify, reading}}/>
    </div> : <div className="empty">没有匹配的资料
      <button onClick={() => { search(''); choose(''); }}>清空筛选</button></div>}
  </div>;
}
