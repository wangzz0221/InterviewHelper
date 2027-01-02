/** 资料管理和试搜。授权开关只决定云向量外发资格，重建仍需确认本次范围。 */
import {useEffect, useRef, useState} from 'react';
import type {
  Citation, DocKind, DocumentSummary, EmbeddingProviderStatus, InterviewPackage,
} from '@shida/contracts';
import type {IndexPreview, IndexProgress} from '../bridge';
import {ModelDownload} from './ModelDownload';
import {Evidence, kinds, retrieval, useOperation} from './InterviewFields';
import {StealthSelect} from './StealthSelect';

import {LibraryBrowser} from './LibraryBrowser';
import {LibraryReader, OrganizeNotice} from './LibraryReader';
import {isMarkdown, useLibraryReading} from './useLibraryReading';
import './library.css';

const sections = ['我的资料', '导入资料', '检索试搜', '向量索引'] as const;
type Section = typeof sections[number];

/** 本地输入防抖试搜；云模式必须主动提交，不能把未写完的问题逐键发送给收费服务。 */
function Search({docs, packages, local}: {
  docs: DocumentSummary[]; packages: InterviewPackage[]; local: boolean;
}) {
  const [query, setQuery] = useState('');
  const [packageId, select] = useState('');
  const [hits, show] = useState<Citation[]>();
  const [message, report] = useState('');
  const [busy, pending] = useState(false);
  const revision = useRef(0);
  function search(id: number) {
    if (!query.trim() || id !== revision.current) return;
    pending(true);
    report('');
    const single = packageId.startsWith('doc:');
    const documentVersionIds = docs.filter(d => d.parseStatus !== 'revoked' &&
        (!single || d.versionId === packageId.slice(4))).map(d => d.versionId);
    void window.shida.searchLibrary(packageId && !single ? {query, packageId} : {query, documentVersionIds})
        .then(rows => { if (id === revision.current) show(rows); })
        .catch(() => { if (id === revision.current) report('试搜失败，请检查检索服务。'); })
        .finally(() => { if (id === revision.current) pending(false); });
  }
  useEffect(() => {
    // 即使旧范围的检索最后才返回，也绝不能覆盖新岗位的结果。
    const id = ++revision.current;
    pending(false);
    report('');
    if (!local) return;
    const timer = setTimeout(() => search(id), 300);
    return () => clearTimeout(timer);
  }, [local, query, packageId, docs]);
  return <article className="panel"><h2>用面试问题测试资料命中情况</h2>
    <small>{local ? '输入后自动在本机检索。' : '点击试搜才会提交，云端向量检索可能发送查询词。'}</small>
    <form className="row" onSubmit={event => { event.preventDefault(); search(++revision.current); }}>
      <StealthSelect aria-label="试搜范围" value={packageId}
          onChange={next => { select(next); show(undefined); }}
          options={[
            {value: '', label: '全部可用资料'},
            ...docs.filter(d => d.parseStatus !== 'revoked').map(d => ({
              value: 'doc:' + d.versionId, label: d.title, group: '单份资料',
            })),
            ...packages.map(p => ({value: p.packageId, label: p.name})),
          ]}/>
      <input aria-label="查询词" placeholder="输入技术术语或面试问题" value={query}
          onChange={e => { setQuery(e.target.value); show(undefined); }}/>
      <button className="primary" disabled={busy || !query.trim()}>试搜</button>
    </form>
    {message && <p role="alert">{message}</p>}
    {hits && (hits.length ? <Evidence items={hits}/> : <small>当前范围内没有命中片段。</small>)}
  </article>;
}

/** 预览是一次性票据的唯一来源，确认前不发起重建。 */
function Preview({preview, confirm, cancel}: {preview: IndexPreview; confirm: () => void; cancel: () => void}) {
  return <div className="inset" role="dialog" aria-label="确认云端向量外发">
    <h2>确认云端向量外发</h2>
    <p>目标：{preview.provider} · {preview.model}</p>
    <p>已授权外发：{preview.authorizedDocuments.map(d => d.title).join('、') || '无'}</p>
    <p>{preview.force ? '强制全量重建' : '增量更新'} · 可复用 {preview.reusedChunks ?? 0} 块</p>
    <p>预计新算 {preview.estimatedChars} 字 · {preview.estimatedChunks} 条向量输入（含独立问题）</p>
    <p>仅限本地，不会外发：{preview.localOnlyDocuments.map(d => d.title).join('、') || '无'}</p>
    <p className="warning">{preview.warning}</p>
    <div className="row"><button onClick={cancel}>返回</button>
      <button className="primary" disabled={!preview.authorizedDocuments.length}
          onClick={confirm}>确认外发并重建</button></div>
  </div>;
}

/** 导入与撤销后重新获取服务端摘要，不在视图维护第二份授权或索引状态。 */
export function LibraryPage() {
  const api = window.shida;
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [packages, setPackages] = useState<InterviewPackage[]>([]);
  const [status, setStatus] = useState<EmbeddingProviderStatus>();
  const [preview, setPreview] = useState<IndexPreview>();
  const [section, show] = useState<Section>('我的资料');
  const [selected, select] = useState('');
  const [source, choose] = useState<'file'|'text'>('file');
  const [docKind, kind] = useState<DocKind|'auto'>('auto');
  const [bindPackageId, bind] = useState('');
  const [title, name] = useState('');
  const [text, paste] = useState('');
  const [generation, watch] = useState('');
  const [progress, setProgress] = useState<IndexProgress>();
  const [revision, reloadProgress] = useState(0);
  const [ai, enableAi] = useState(false);
  const [pendingFile, reviewFile] = useState<DocumentSummary>();
  // 离页再回来时本地轮询句柄已消失，仍应允许取消由 Core 管理的重建。
  const indexing = !!generation || docs.some(d => d.parseStatus === 'indexing');
  const {run, busy, message, setMessage} = useOperation();
  const reading = useLibraryReading(refresh, setMessage);
  async function refresh() {
    setPreview(undefined);
    const rows = await api.listDocuments();
    setDocs(rows);
    setStatus(await api.embeddingStatus().catch(() => undefined));
    setPackages(await api.listPackages());
    return rows;
  }
  useEffect(() => {
    void run(async () => { if (!(await refresh()).length) show('导入资料'); });
  }, [api]);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    // 进入页面时也读取一次，重新接管离页期间仍在运行的任务。
    async function poll() {
      try {
        const next = await api.indexProgress();
        if (!live) return;
        setProgress(next);
        if (next.status === 'building') {
          if (next.generationId !== generation) watch(next.generationId ?? '');
          else timer = setTimeout(poll, 750);
          return;
        }
        if (generation) {
          const [rows, provider] = await Promise.all([api.listDocuments(), api.embeddingStatus()]);
          if (!live) return;
          setDocs(rows);
          setStatus(provider);
          watch('');
        }
      } catch {
        if (!live) return;
        setMessage('暂时无法获取索引状态，请稍后刷新。');
        if (generation) timer = setTimeout(poll, 2000);
      }
    }
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [api, generation, revision]);
  async function rebuild(force: boolean, previewId?: string) {
    setPreview(undefined);
    const result = await api.rebuildIndex(previewId ? {previewId, force} : {force});
    setProgress(undefined);
    watch(result.generationId);
  }
  async function startIndex(force: boolean) {
    if (status?.mode === 'local') return rebuild(force);
    const ticket = await api.previewIndexRebuild({force});
    setPreview({...ticket, force});
  }
  function ingest(file: boolean) {
    void run(async () => {
      const meta = {docKind, title: title.trim(), bindPackageId: bindPackageId || undefined};
      const doc = file ? await api.pickAndImportDocument(meta) : await api.importTextDocument({...meta, text});
      if (!doc) return;
      if (!file) paste('');
      name('');
      await refresh();
      select(doc.documentId);
      show('我的资料');
      if (file && isMarkdown(doc)) {
        enableAi(false);
        return '《' + doc.title + '》已按 Markdown 结构在本地解析，未调用 AI。';
      }
      if (ai) {
        enableAi(false);
        if (!doc.charCount) return '没有可排版的文字。扫描件请先做文字识别再导入。';
        if (!reading.llm?.configured) {
          return '已在本地导入，未发送资料。连接问答模型后可在资料详情中使用 AI 解析。';
        }
        // 文件必须先由主进程读取，解析后才能显示实际处理量。粘贴时该信息已在提交前展示。
        if (file) {
          reviewFile(doc);
          return;
        }
        reading.start(doc, true);
        return;
      }
      return '已导入：' + doc.title;
    });
  }
  function modify(action: () => Promise<unknown>) {
    void run(async () => { await action(); await refresh(); reloadProgress(n => n + 1); });
  }
  function changeSection(next: Section) {
    enableAi(false);
    if (next === '导入资料') void reading.reloadModel();
    setPreview(undefined);
    setMessage('');
    show(next);
  }
  if (reading.pending) {
    const job = reading.job;
    return <section className="page m3 library"><article className="panel">
      <h2>{reading.progress}</h2>
      <p role="status">{job?.total ? '已完成 ' + job.completed + ' / ' + job.total : '正在处理…'}</p>
      <button disabled={reading.progress === '正在取消处理'} onClick={() => void reading.cancel()}>取消处理</button>
    </article></section>;
  }
  if (reading.reader) return <section className="page m3 library">
    <LibraryReader {...reading.reader} pending={reading.pending} close={reading.close}
        localReady={status?.mode === 'local' && status.localModelReady}
        apply={reading.job?.status === 'preview' ? reading.apply : undefined}/>
  </section>;
  if (pendingFile) return <section className="page m3 library">
    <article className="panel">
      <h2>{pendingFile.title}</h2>
      <p>已保存到本机。请确认提取文字的发送范围。</p>
      {pendingFile.parseWarning && <p className="warning">{pendingFile.parseWarning}</p>}
      <OrganizeNotice reading={reading} count={pendingFile.charCount}/>
      <div className="row">
        <button onClick={() => reviewFile(undefined)}>仅保留本地解析</button>
        <button className="primary" disabled={!reading.llm?.configured || !pendingFile.charCount}
            onClick={() => { reviewFile(undefined); reading.start(pendingFile, true); }}>开始 AI 解析</button>
      </div>
    </article>
  </section>;
  return <section className="page m3 library">
    <div className="library-title"><h1>知识库</h1><span className="count">{docs.length}</span>
      <div className="spacer"/>
      <button disabled={busy} onClick={() => void run(async () => {
        await Promise.all([refresh(), reading.reloadModel()]);
        reloadProgress(n => n + 1);
      })}>刷新</button>
    </div>
    <div className="library-tabs">
      {sections.map(next => <button key={next} disabled={busy} aria-pressed={section === next}
          onClick={() => changeSection(next)}>{next}{next === '向量索引' && generation ? ' · 更新中' : ''}</button>)}
    </div>
    {message && <div className="notice" role="status">{message}</div>}
    <fieldset className="library-zone scroll" disabled={busy}>
      {section === '我的资料' && <LibraryBrowser {...{docs, packages, selected, select, modify, reading}}
          startImport={() => changeSection('导入资料')}/>}
      {section === '导入资料' && <article className="panel library-import">
        <div className="row"><button aria-pressed={source === 'file'} onClick={() => choose('file')}>导入文件</button>
          <button aria-pressed={source === 'text'} onClick={() => choose('text')}>粘贴文字</button></div>
        <div className="fields">
          <label>资料类型<StealthSelect aria-label="资料类型" value={docKind}
              onChange={next => kind(next as DocKind|'auto')}
              options={[
                {value: 'auto', label: '自动识别问答或公共知识'},
                ...Object.entries(kinds).map(([id, label]) => ({value: id, label})),
              ]}/></label>
          <label>关联面试包<StealthSelect aria-label="导入后同时绑定到岗位包" value={bindPackageId}
              onChange={bind}
              options={[
                {value: '', label: '暂不关联'},
                ...packages.map(p => ({value: p.packageId, label: p.name})),
              ]}/></label>
        </div>
        <label>资料标题<input placeholder="可选，留空自动命名" value={title} onChange={e => name(e.target.value)}/></label>
        {docKind === 'auto' && <small>个人简历、项目经历或岗位描述请手动选择资料类型。</small>}
        <div className="reading-actions">
          <label><input type="checkbox" checked={ai} onChange={e => {
            enableAi(e.target.checked);
            if (e.target.checked && !reading.llm?.configured) void reading.reloadModel();
          }}/> AI 智能整理</label>
          <small>{source === 'file' ? 'Markdown 文件自动在本地解析。PDF、DOCX 和 TXT 可用 AI 整理为 Markdown。' :
            '适合排版混乱的文字。已有规范标题和问答时，直接本地导入即可。'}</small>
          {ai && <OrganizeNotice reading={reading} count={source === 'text' ? text.length : undefined}/>}
        </div>
        {source === 'file' ? <div className="file-import">
          <button className="primary" onClick={() => ingest(true)}>选择文件导入</button>
          <small>支持 MD、TXT、DOCX 和含可选文字的 PDF，单文件最多 20 MB。</small>
        </div> : <>
          <textarea rows={7} aria-label="粘贴文本" placeholder="在此粘贴文本或 Markdown" value={text}
              onChange={e => paste(e.target.value)}/>
          <button className="primary" disabled={!text.trim()} onClick={() => ingest(false)}>粘贴文本入库</button>
        </>}
        <p className="subtle">导入后即可全文检索。{ai && reading.llm?.configured ? '整理完成后可对照原文再应用。' :
          '可在「向量索引」中启用混合检索。'}</p>
      </article>}
      {section === '检索试搜' && <Search local={status?.mode === 'local'}
          key={docs.map(d => d.versionId + d.parseStatus + d.cloudConsent + d.structureRevision).join(':')}
          docs={docs} packages={packages}/>}
      {section === '向量索引' && <article className="panel"><h2>{retrieval(status)}</h2>
        {status && <div className="row"><small>已索引 {status.indexedChunkCount} 块 · 待建 {status.pendingChunkCount} 块</small>
          <div className="spacer"/>
          {[false, true].map(force => <button key={String(force)}
              disabled={indexing || !!preview || status.mode === 'local' && !status.localModelReady}
              onClick={() => void run(() => startIndex(force))}>
            {force ? '强制全量重建' : '更新索引'}
          </button>)}
          {indexing && <button onClick={() => void run(async () => {
            setStatus(await api.cancelIndexRebuild());
            reloadProgress(n => n + 1);
            setDocs(await api.listDocuments());
          })}>取消重建</button>}</div>}
        {progress && progress.status !== 'idle' && <p role="status">
          {{building: '正在建库', ready: '索引更新完成', cancelled: '已取消重建', failed: '索引更新失败'}[progress.status]}
          {' · 已处理 '}{progress.processedChunks} / {progress.totalChunks} 块 · 复用 {progress.reusedChunks} 块 · 新算 {progress.computedChunks} 块
        </p>}
        {status?.mode === 'local' && !status.localModelReady &&
          <ModelDownload ready={false} refresh={setStatus}/>}
        {status?.mode === 'cloud' && <small>云端向量 · {status.cloudEndpoint} · 试搜可能发送查询词。</small>}
        {preview && <Preview preview={preview} cancel={() => setPreview(undefined)}
            confirm={() => void run(() => rebuild(!!preview.force, preview.previewId))}/>}
      </article>}
    </fieldset>
  </section>;
}
