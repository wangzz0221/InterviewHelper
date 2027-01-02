/** 岗位列表、未保存草稿与确认流程。只有 Core 返回的版本才能成为后续编辑的基线。 */
import {Copy, Plus, Search, Trash2} from 'lucide-react';
import {useEffect, useImperativeHandle, useRef, useState, type Ref} from 'react';
import type {DocumentSummary, InterviewPackage, LlmProviderStatus} from '@shida/contracts';
import {useOperation} from './InterviewFields';
import {PackageEditor, PackagePreferences} from './PackageEditor';
import {PackageStudy} from './PackageStudy';
import './packages.css';

const tabs = ['岗位与术语', '资料与偏好', '考点拆解与模拟练'] as const;
type Tab = typeof tabs[number];
type Confirmation = {title: string; message: string; label: string; danger?: boolean; proceed: () => void};
export interface PackageGuard {leave: (proceed: () => void) => void}

/** 居中顶层模态对话框，默认聚焦取消按钮，支持 Esc 退出，防止误丢弃草稿或误删岗位包。 */
function PackageConfirmDialog({prompt, cancel}: {prompt: Confirmation; cancel: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    if (element.showModal) element.showModal();
    else element.open = true;
    element.querySelector('button')?.focus();
    return () => element.close?.();
  }, []);
  return <dialog ref={dialog} className="modal-dialog" aria-label={prompt.label}
      aria-modal="true" onCancel={cancel}>
    <h2>{prompt.title}</h2>
    <p>{prompt.message}</p>
    <div className="row">
      <button onClick={cancel}>取消</button>
      <button className={prompt.danger ? 'danger' : 'primary'} onClick={() => {
        cancel();
        prompt.proceed();
      }}>{prompt.label}</button>
    </div>
  </dialog>;
}

/** 新建先留在内存，取消时不会留下一个空白的通用面试包。空标识仅在页面内使用。 */
function newDraft(): InterviewPackage {
  return {packageId: '', versionId: '', revision: 0, updatedAt: '', name: '通用面试',
    company: '', role: '', level: '', defaultTriggerMode: 'auto', codeLanguage: '', rawJd: '',
    documentVersionIds: [], projectCards: [], selfIntro: {sec30: '', sec60: '', sec90: ''},
    matrix: [], hotwords: [], predictedQuestions: [], packagePrompt: ''};
}

function validation(pkg?: InterviewPackage) {
  if (!pkg || !pkg.name.trim()) return '请填写面试包名称';
  if (pkg.projectCards.some(card => !card.name.trim())) return '请补全项目名或移除空项目';
  return '';
}

export function PackagesPage({prepare, ref, epoch}: {
  prepare: (id: string) => void; ref?: Ref<PackageGuard>; epoch?: string;
}) {
  const api = window.shida;
  const [list, setList] = useState<InterviewPackage[]>([]);
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [llm, service] = useState<LlmProviderStatus>();
  const [pkg, set] = useState<InterviewPackage>();
  const [prompt, ask] = useState<Confirmation>();
  const [tab, show] = useState<Tab>('岗位与术语');
  const [intro, setIntro] = useState('加载中…');
  const [filter, search] = useState('');
  const [loading, load] = useState(true);
  const {busy, run, message, setMessage} = useOperation();
  const dirty = !!pkg && !list.includes(pkg);
  const invalid = validation(pkg);
  const matches = list.filter(p => [p.name, p.company, p.role].join(' ').toLowerCase()
      .includes(filter.trim().toLowerCase()));

  useEffect(() => {
    if (!epoch) { load(false); return; }
    let current = true;
    load(true);
    setIntro('加载中…');
    void api.getGlobalSelfIntro().then(({selfIntro}) => {
      const count = [...selfIntro.trim()].length;
      if (current) setIntro(count ? '已填 ' + count + ' 字' : '未填');
    }).catch(() => { if (current) setIntro('读取失败'); });
    void api.llmStatus().then(value => { if (current) service(value); })
        .catch(() => { if (current) service(undefined); });
    void Promise.all([api.listPackages(), api.listDocuments()]).then(([rows, documents]) => {
      if (!current) return;
      setDocs(documents.filter(d => d.parseStatus !== 'revoked'));
      setList(rows);
      // 短时离线恢复不能用重读结果覆盖草稿。旧版本冲突由 Core 校验，禁止静默覆盖。
      if (!dirty) set(rows.find(row => row.packageId === pkg?.packageId) ?? rows[0]);
    }).catch(() => {
      if (current) setMessage('面试包加载失败，请检查本机服务。');
    }).finally(() => { if (current) load(false); });
    return () => { current = false; };
  }, [api, epoch]);

  function select(next?: InterviewPackage) {
    set(next);
    show('岗位与术语');
    setMessage('');
  }
  function accept(p: InterviewPackage) {
    setList(rows => [p, ...rows.filter(r => r.packageId !== p.packageId)]);
    set(p);
    return p;
  }
  function leave(proceed: () => void) {
    if (busy || prompt) return;
    if (dirty) {
      ask({
        title: '放弃未保存的修改？',
        message: '放弃当前未保存的修改？离开后草稿改动将不会保存。',
        label: '确认放弃',
        proceed,
      });
    } else proceed();
  }
  // 侧栏导航与页内换包共用确认。如选择取消，组件及输入焦点所在的草稿都继续存在。
  useImperativeHandle(ref, () => ({leave}));
  const patch = (value: Partial<InterviewPackage>) => {
    if (pkg) { set({...pkg, ...value}); setMessage(''); }
  };
  async function save() {
    if (!pkg || invalid) throw new Error('面试包信息不完整');
    if (!dirty) return pkg;
    const documentVersionIds = pkg.documentVersionIds.filter(id => docs.some(d => d.versionId === id));
    const hotwords = pkg.hotwords.filter(rule => rule.wrongTerm.trim() && rule.rightTerm.trim());
    if (pkg.packageId) return accept(await api.updatePackage({...pkg, documentVersionIds, hotwords}));
    const {packageId, versionId, updatedAt, revision, ...draft} = pkg;
    search('');
    return accept(await api.createPackage({...draft, documentVersionIds, hotwords}));
  }
  function analyze() {
    if (!llm?.configured || !pkg?.rawJd.trim()) return;
    void run(async () => {
      const {packageId} = await save();
      // 由按钮旁的外发提示和用户点击共同授权。失败只更新提示，保留旧版分析与练习。
      const response = await api.analyzePackage({packageId, useLlm: true});
      if (response.analysisSource === 'failed') return response.analysisError + '。本次未更新分析。';
      if (response.analysisSource !== 'ai') return '未收到 AI 解析结果，请检查本机服务版本。';
      const {analysisSource, ...result} = response;
      accept(result);
      return 'AI 岗位分析已更新';
    });
  }
  return <section className="page m3 pack-page">
    <div className="pack-heading"><h1>面试包</h1><span className="count">{list.length}</span>
      <div className="spacer"/>
      <button disabled={busy || loading || !!prompt || !epoch} onClick={() => leave(() => {
        select(newDraft()); search('');
      })}><Plus/>新建岗位包</button>
    </div>
    {prompt && <PackageConfirmDialog prompt={prompt} cancel={() => ask(undefined)}/>}
    <fieldset className="pack-layout" disabled={busy || loading || !!prompt}>
      <aside className="pack-rail">
        <div className="pack-search"><Search size={15}/><input aria-label="搜索面试包"
            placeholder="搜索公司、岗位" value={filter} onChange={e => search(e.target.value)}/></div>
        <div className="pack-list scroll" role="group" aria-label="岗位包列表">
          {matches.map(p => <button key={p.packageId} aria-pressed={pkg?.packageId === p.packageId}
              onClick={() => { if (p.packageId !== pkg?.packageId) leave(() => select(p)); }}>
            <strong>{p.name}</strong><small>{[p.company, p.role].filter(Boolean).join(' · ') || '版本 ' + p.revision}</small>
          </button>)}
          {!matches.length && <small>{filter ? '没有匹配的面试包' : '暂无已保存的面试包'}</small>}
        </div>
      </aside>
      {!pkg ? <div className="empty"><h2>{loading ? '正在加载…' : '准备你的第一个岗位'}</h2>
        <p>{message || '新建面试包，关联简历并写下自我介绍。'}</p></div> :
      <section className="pack-detail">
        <div className="pack-overview">
          <strong>{pkg.name}</strong>
          <span>关联资料 {docs.filter(d => pkg.documentVersionIds.includes(d.versionId)).length} 份</span>
          <span>领域术语 {pkg.glossary?.length ?? 0} 个</span>
          <span>全局自我介绍：{intro}{Object.values(pkg.selfIntro).some(s => s.trim()) && '（本岗已覆盖）'}</span>
          <span>考点：{pkg.matrix.length ? '已拆 ' + pkg.matrix.length + ' 条' : '未拆'}</span>
        </div>
        <div className="pack-tabs">
          {tabs.map(name => <button key={name} aria-pressed={tab === name}
              onClick={() => show(name)}>{name}</button>)}
          <div className="spacer"/>
          {pkg.packageId && <>
            <button data-tip="复制岗位包" aria-label="复制岗位包" disabled={!!invalid || !epoch}
                onClick={() => void run(async () => {
                  const copy = await api.duplicatePackage((await save()).packageId);
                  accept(copy); show('岗位与术语'); search('');
                })}><Copy/></button>
            <button className="danger" aria-label="删除岗位包" data-tip="删除岗位包" disabled={!epoch}
                onClick={() => ask({
                  title: '删除岗位包？',
                  message: '删除面试包《' +
                    list.find(p => p.packageId === pkg.packageId)?.name + '》？不会删除知识库资料。' +
                    (dirty ? '未保存的修改将丢失。' : ''),
                  label: '确认删除',
                  danger: true,
                  proceed: () => void run(async () => {
                    await api.deletePackage(pkg.packageId);
                    const rest = list.filter(p => p.packageId !== pkg.packageId);
                    setList(rest); select(rest[0]); search('');
                  }),
                })}><Trash2/></button>
          </>}
        </div>
        <div className="pack-body scroll" key={pkg.packageId + tab}>
          {tab === '岗位与术语' && <PackageEditor {...{pkg, patch}}/>}
          {tab === '资料与偏好' && <PackagePreferences {...{pkg, patch, docs}}/>}
          {tab === '考点拆解与模拟练' && <PackageStudy {...{pkg, patch}} llm={llm} busy={busy}
              valid={!!epoch && !invalid && !!pkg.rawJd.trim()} analyze={analyze}/>}
        </div>
        <div className="pack-footer">
          <small role="status">{!epoch ? '服务离线，草稿保留在当前页' : busy ? '处理中…' :
            invalid || message || (dirty ? '有未保存的修改' : '已保存 · v' + pkg.revision)}</small>
          {!pkg.packageId && <button onClick={() => leave(() => select(list[0]))}>取消新建</button>}
          <button disabled={!!invalid || !epoch || !dirty}
              onClick={() => void run(async () => { await save(); return '面试包已保存'; })}>保存面试包</button>
          <button className="primary" disabled={!!invalid || !epoch} onClick={() =>
            void run(async () => { prepare((await save()).packageId); })}>以此包去面试准备</button>
        </div>
      </section>}
    </fieldset>
  </section>;
}
