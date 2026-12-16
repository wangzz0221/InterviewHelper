/** 资料管理和试搜。授权开关只决定云向量外发资格，重建仍需确认本次范围。 */
import {useEffect, useRef, useState} from 'react';
import type {
  Citation, DocKind, DocumentSummary, EmbeddingProviderStatus, InterviewPackage,
} from '@shida/contracts';
import type {DocumentDetail, IndexPreview} from '../bridge';
import {ModelDownload} from './ModelDownload';
import {Evidence, kinds, retrieval, useOperation} from './InterviewFields';

const states = {fts_ready: '全文就绪', needs_review: '待核验', indexing: '索引中',
  hybrid_ready: '混合就绪', revoked: '已撤销', failed: '解析失败'};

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
    const documentVersionIds = docs.filter(d => d.parseStatus !== 'revoked').map(d => d.versionId);
    void window.shida.searchLibrary(packageId ? {query, packageId} : {query, documentVersionIds})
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
  return <article className="panel"><h2>检索试搜</h2>
    <form className="row" onSubmit={event => { event.preventDefault(); search(++revision.current); }}>
      <select aria-label="试搜范围" value={packageId}
          onChange={e => { select(e.target.value); show(undefined); }}>
        <option value="">全部可用资料</option>
        {packages.map(p => <option key={p.packageId} value={p.packageId}>{p.name}</option>)}
      </select>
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
    <p>预计 {preview.estimatedChars} 字 · {preview.estimatedChunks} 个分块</p>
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
  const [deleting, setDeleting] = useState('');
  const [detail, setDetail] = useState<DocumentDetail>();
  const [docKind, kind] = useState<DocKind>('knowledge');
  const [bindPackageId, bind] = useState('');
  const [title, name] = useState('');
  const [text, paste] = useState('');
  const [generation, watch] = useState('');
  const {run, busy, message, setMessage} = useOperation();
  async function refresh() {
    setPreview(undefined);
    setDetail(undefined);
    setDeleting('');
    setDocs(await api.listDocuments());
    setStatus(await api.embeddingStatus());
  }
  useEffect(() => {
    void run(async () => { await refresh(); setPackages(await api.listPackages()); });
  }, [api]);
  useEffect(() => {
    if (!generation) return;
    let live = true;
    // 服务端目前只公开生效代，轮询限时，不把失败或取消的代误报成就绪。
    let polls = 0;
    const timer = setInterval(() => {
      if (++polls > 60) {
        watch('');
        setMessage('尚未检测到新索引，请稍后刷新或检查模型配置。');
        return;
      }
      void api.embeddingStatus().then(next => {
        if (!live) return;
        setStatus(next);
        if (next.indexGenerationId === generation) {
          watch('');
          setMessage('向量索引已切换至新代。');
          void api.listDocuments().then(setDocs).catch(() => setMessage('请刷新资料列表。'));
        }
      }).catch(() => { if (live) watch(''); });
    }, 2000);
    return () => { live = false; clearInterval(timer); };
  }, [api, generation]);
  async function rebuild(previewId?: string) {
    setPreview(undefined);
    const result = await api.rebuildIndex(previewId ? {previewId} : {});
    watch(result.generationId);
    return '已提交重建；完成前仍使用原有索引。';
  }
  function ingest(file: boolean) {
    void run(async () => {
      const meta = {docKind, title: title.trim(), bindPackageId: bindPackageId || undefined};
      const doc = file ? await api.pickAndImportDocument(meta) : await api.importTextDocument({...meta, text});
      if (!doc) return;
      if (!file) paste('');
      name('');
      await refresh();
      if (bindPackageId) setPackages(await api.listPackages());
      return '已导入：' + doc.title;
    });
  }
  function modify(action: () => Promise<unknown>) {
    void run(async () => { await action(); watch(''); await refresh(); });
  }
  return <section className="page scroll m3">
    <div className="row"><h1>知识库</h1><div className="spacer"/>
      <button disabled={busy} onClick={() => void run(refresh)}>刷新</button></div>
    {message && <p className="notice" role="status">{message}</p>}
    <fieldset disabled={busy}>
      <article className="panel"><h2>{retrieval(status)}</h2>
        {status && <div className="row"><small>已索引 {status.indexedChunkCount} 块 · 待建 {status.pendingChunkCount} 块</small>
          <div className="spacer"/>
          <button disabled={status.mode === 'local' && !status.localModelReady}
              onClick={() => void run(async () => {
                if (status.mode === 'local') return rebuild();
                setPreview(await api.previewIndexRebuild());
              })}>重建向量索引</button>
          <button onClick={() => void run(async () => {
            setPreview(undefined); watch(''); setStatus(await api.cancelIndexRebuild());
            return '已请求取消，保留可用索引。';
          })}>取消重建</button></div>}
        {status?.mode === 'local' && !status.localModelReady &&
          <ModelDownload ready={false} refresh={setStatus}/>}
        {status?.mode === 'cloud' && <small>云端向量 · {status.cloudEndpoint} · 试搜可能发送查询词。</small>}
        {preview && <Preview preview={preview} cancel={() => setPreview(undefined)}
            confirm={() => void run(() => rebuild(preview.previewId))}/>}
      </article>
      <article className="panel"><h2>导入资料</h2>
        <label>导入后同时绑定到岗位包<select value={bindPackageId} onChange={e => bind(e.target.value)}>
          <option value="">不绑定岗位包</option>
          {packages.map(p => <option key={p.packageId} value={p.packageId}>{p.name}</option>)}
        </select></label>
        <div className="row"><select aria-label="资料类型" value={docKind} onChange={e => kind(e.target.value as DocKind)}>
          {Object.entries(kinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select><input aria-label="资料标题" placeholder="标题（可选）" value={title} onChange={e => name(e.target.value)}/>
          <button onClick={() => ingest(true)}>选择文件导入</button></div>
        <small>MD / TXT / DOCX / PDF · 单文件 ≤ 20 MB · 默认不授权云端向量</small>
        <textarea aria-label="粘贴文本" placeholder="或在此粘贴纯文本 / Markdown" value={text}
            onChange={e => paste(e.target.value)}/>
        <button className="primary" disabled={!text.trim()} onClick={() => ingest(false)}>粘贴文本入库</button>
      </article>
      <Search local={status?.mode === 'local'} key={docs.map(d => d.versionId + d.parseStatus + d.cloudConsent).join(':')} docs={docs} packages={packages}/>
      <article className="panel"><h2>资料列表 · {docs.length}</h2>
        {!docs.length && <small>导入第一份资料后即可全文试搜。</small>}
        {docs.map(doc => {
          const {documentId: id, parseStatus} = doc;
          const revoked = parseStatus === 'revoked';
          return <div className="doc-row" key={id}>
            <div className="row"><span className="badge">{kinds[doc.docKind]}</span><strong>{doc.title}</strong>
              <small>{doc.charCount} 字 · {doc.chunkCount} 块 · {states[parseStatus]}</small></div>
            {doc.parseWarning && <p className="warning">{doc.parseWarning}</p>}
            <div className="row"><label><input type="checkbox" checked={doc.cloudConsent} disabled={revoked}
                onChange={e => {
                  const cloudConsent = e.target.checked;
                  modify(() => api.setDocumentConsent({documentId: id, cloudConsent}));
                }}/>云端向量外发授权</label>
              <div className="spacer"/>
              <button onClick={() => void run(async () => {
                setDetail(detail?.documentId === id ? undefined : await api.getDocumentDetail(id));
              })}>分块详情</button>
              <button disabled={revoked} onClick={() => modify(() => api.revokeDocument(id))}>撤销停用</button>
              <button className="danger" onClick={() => setDeleting(id)}>彻底删除</button></div>
            {deleting === id && <div className="inset" role="dialog" aria-label="彻底删除资料">
              <p>彻底删除《{doc.title}》？所有面试包将失去该资料。</p>
              <div className="row"><button onClick={() => setDeleting('')}>取消</button>
                <button className="danger" onClick={() => {
                  setDeleting('');
                  modify(() => api.deleteDocument(id));
                }}>确认彻底删除</button></div>
            </div>}
            {detail?.documentId === id && <div className="inset scroll chunks">
              {detail.chunks.map(chunk => <section key={chunk.chunkId}>
                <small>{chunk.titlePath || '正文'}{chunk.pageNumber && ' · 第 ' + chunk.pageNumber + ' 页'}</small>
                <p>{chunk.text}</p></section>)}
              {!detail.chunks.length && <small>没有可展示的文字分块。</small>}</div>}
          </div>;
        })}
      </article>
    </fieldset>
  </section>;
}
