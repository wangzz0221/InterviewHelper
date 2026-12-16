/** 面试包编辑只提交完整版本，使用 Core 返回的新版本号，不自行推算修订。 */
import {languages} from './CaptureBar';
import {useEffect, useState} from 'react';
import type {DocumentSummary, InterviewPackage, LlmProviderStatus, MatrixRow, ProjectCard} from '@shida/contracts';
import {kinds, ModeSelect, useOperation} from './InterviewFields';

const categories = {explicit: '明确要求', bonus: '加分项', inferred: '推断考点'};
const judgments = {direct: '直接证据', partial: '部分相关', knowledge_only: '仅知识非履历', gap: '缺口'};
const fields = {
  name: '项目名', period: '时间', background: '背景', teamWork: '团队目标 / 项目整体工作',
  myRole: '本人职责 / 我实际做过', challenges: '难点', actions: '采取的措施',
  verifiedMetrics: '可核验指标', failedCases: '失败复盘',
};
const drafts = {sec30: '30 秒精简版', sec60: '60 秒标准版', sec90: '90 秒扩展版'};

/** 证据强度由服务端判定，知识与履历不能合并显示。 */
function Matrix({rows}: {rows: MatrixRow[]}) {
  if (!rows.length) return null;
  return <div className="scroll"><table><caption>岗位匹配矩阵</caption>
    <thead><tr>{['类别与要求', '证据摘要', '判定', '可能追问', '行动建议'].map(h => <th key={h}>{h}</th>)}</tr></thead>
    <tbody>{rows.map((r, i) => <tr key={i}>
      <td><small>{categories[r.category]}</small><p>{r.requirement}</p></td><td>{r.evidenceSummary}</td>
      <td><span className={'badge ' + (r.judgment === 'direct' ? 'success' : 'warning')}>
        {judgments[r.judgment]}</span></td><td>{r.followUps.join('；')}</td><td>{r.actionAdvice}</td>
    </tr>)}</tbody></table></div>;
}

/** 将团队目标、本人动作、实测数字分栏，编辑时不自动从其他栏填充事实。 */
function Projects({cards, change}: {cards: ProjectCard[]; change: (rows: ProjectCard[]) => void}) {
  return <article className="panel"><h2>项目卡</h2>
    {cards.map(card => <div key={card.cardId} className="inset">
      <div className="fields">{(Object.keys(fields) as Array<keyof typeof fields>).map(key =>
        <label key={key}>{fields[key]}<textarea value={card[key]} onChange={e =>
          change(cards.map(c => c === card ? {...card, [key]: e.target.value} : c))}/></label>)}</div>
      <button onClick={() => change(cards.filter(c => c !== card))}>移除项目卡</button>
    </div>)}
    <button onClick={() => change([...cards, {cardId: crypto.randomUUID(), name: '', period: '',
      background: '', teamWork: '', myRole: '', challenges: '', actions: '', verifiedMetrics: '',
      failedCases: ''}])}>添加项目卡</button>
  </article>;
}

/** 分析和进入准备页前先保存当前草稿。复制和删除作用于岗位，不操作资料原件。 */
export function PackagesPage({prepare}: {prepare: (id: string) => void}) {
  const api = window.shida;
  const [list, setList] = useState<InterviewPackage[]>([]);
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [llm, service] = useState<LlmProviderStatus>();
  const [pkg, set] = useState<InterviewPackage>();
  const {busy, run, message} = useOperation();
  useEffect(() => {
    void api.llmStatus().then(service).catch(() => service(undefined));
    void run(async () => {
      const [rows, documents] = await Promise.all([api.listPackages(), api.listDocuments()]);
      setDocs(documents.filter(d => d.parseStatus !== 'revoked'));
      setList(rows);
      set(rows[0]);
    });
  }, [api]);

  function accept(p: InterviewPackage) {
    setList(rows => [p, ...rows.filter(r => r.packageId !== p.packageId)]);
    set(p);
    return p;
  }
  const dirty = pkg && !list.includes(pkg);
  // 确认时冻结表单，保证执行的是用户刚看到的目标包与外发范围。
  const [prompt, ask] = useState<{message: string; label: string; proceed: () => void}>();
  function switchPackage(proceed: () => void) {
    if (dirty) ask({message: '放弃当前未保存的修改？', label: '确认放弃', proceed});
    else proceed();
  }
  const patch = (value: Partial<InterviewPackage>) => { if (pkg) set({...pkg, ...value}); };
  async function save() {
    if (!pkg) throw new Error('未选择面试包');
    if (!dirty) return pkg;
    const documentVersionIds = pkg.documentVersionIds.filter(id => docs.some(d => d.versionId === id));
    return accept(await api.updatePackage({...pkg, documentVersionIds}));
  }
  function analyze(useLlm: boolean) {
    const proceed = () => void run(async () => {
      const {packageId} = await save();
      accept(await api.analyzePackage({packageId, useLlm}));
      return '岗位分析已更新';
    });
    if (!useLlm) proceed();
    else if (llm?.configured) ask({label: '确认外发并分析', proceed, message: '向 ' + llm.baseUrl +
      ' 发送本岗位 JD、项目卡和已绑定的授权资料片段用于分析？可能产生费用。'});
  }
  return <section className="page scroll m3"><h1>面试包</h1>
    {prompt && <div className="notice" role="dialog" aria-label={prompt.label}>
      <p>{prompt.message}</p>
      <div className="row">
        <button autoFocus onClick={() => ask(undefined)}>取消</button>
        <button className="primary" onClick={() => { ask(undefined); prompt.proceed(); }}>{prompt.label}</button>
      </div>
    </div>}
    <fieldset disabled={busy || !!prompt}>
      <div className="row">
        <select aria-label="岗位包列表" value={pkg?.packageId ?? ''} onChange={e => {
          const next = list.find(p => p.packageId === e.target.value);
          switchPackage(() => set(next));
        }}>{list.map(p => <option key={p.packageId} value={p.packageId}>{p.name} · v{p.revision}</option>)}</select>
        <button onClick={() => {
          switchPackage(() => void run(async () => {
            accept(await api.createPackage({name: '通用面试', defaultTriggerMode: 'auto'}));
          }));
        }}>新建岗位包</button>
        {pkg && <>
          <button onClick={() => void run(async () => {
            accept(await api.duplicatePackage((await save()).packageId));
          })}>复制岗位包</button>
          <button className="danger" onClick={() => {
            ask({message: '删除面试包《' + pkg.name + '》？不会删除知识库资料。', label: '确认删除',
              proceed: () => void run(async () => {
                await api.deletePackage(pkg.packageId);
                const rest = list.filter(p => p.packageId !== pkg.packageId);
                setList(rest); set(rest[0]);
              }),
            });
          }}>删除岗位包</button>
          <button onClick={() => void run(async () => { prepare((await save()).packageId); })}>
            以此包去面试准备</button>
        </>}
      </div>
      {pkg ? <>
        <article className="panel"><h2>岗位信息</h2><div className="fields">
          {(['name', 'company', 'role', 'level'] as const).map((key, i) =>
            <label key={key}>{['包名称', '公司', '岗位', '级别'][i]}
              <input value={pkg[key]} onChange={e => patch({[key]: e.target.value})}/></label>)}
          <label>默认代码语言<select value={pkg.codeLanguage}
              onChange={e => patch({codeLanguage: e.target.value})}>
            <option value="">未指定（Python 3）</option>
            {languages.map(name => <option key={name}>{name}</option>)}
          </select></label>
          <label>默认触发模式<ModeSelect label="默认触发模式" value={pkg.defaultTriggerMode}
              change={defaultTriggerMode => patch({defaultTriggerMode})}/></label>
        </div>
          <label>原始 JD<textarea rows={5} value={pkg.rawJd} onChange={e => patch({rawJd: e.target.value})}/></label>
          <div className="row"><button onClick={() => analyze(false)}>本地拆解匹配</button>
            <button disabled={!llm?.configured} onClick={() => analyze(true)}>AI 深度拆解</button>
            <small>{llm?.configured ? '分析前自动保存，AI 拆解需确认外发' : 'AI 拆解需配置回答生成服务'}</small>
          </div>
          <Matrix rows={pkg.matrix}/>
        </article>
        <article className="panel"><h2>绑定知识库资料</h2>
          <small>本岗位仅检索勾选的资料，未勾选或已撤销的资料不参与检索。</small>
          <div className="fields">{docs.map(d => <label key={d.versionId} className="check">
            <input type="checkbox" checked={pkg.documentVersionIds.includes(d.versionId)}
                onChange={e => patch({documentVersionIds: e.target.checked ?
                  [...pkg.documentVersionIds, d.versionId] : pkg.documentVersionIds.filter(id => id !== d.versionId)})}/>
            {kinds[d.docKind]} · {d.title}</label>)}</div>
        </article>
        <Projects cards={pkg.projectCards} change={projectCards => patch({projectCards})}/>
        <article className="panel"><h2>自我介绍手写专稿</h2>
          <small>识别到自我介绍题时优先直出对应手写专稿。</small>
          {(Object.keys(drafts) as Array<keyof typeof drafts>).map(key =>
            <label key={key}>{drafts[key]}<textarea value={pkg.selfIntro[key]}
                onChange={e => patch({selfIntro: {...pkg.selfIntro, [key]: e.target.value}})}/></label>)}
        </article>
        <article className="panel"><h2>岗位专属提示词与本地热词纠错</h2>
          <textarea aria-label="岗位专属提示词" value={pkg.packagePrompt}
              onChange={e => patch({packagePrompt: e.target.value})}/>
          {pkg.hotwords.map((rule, i) => <div className="row" key={i}>
            {(['wrongTerm', 'rightTerm'] as const).map((key, j) =>
              <label key={key}>{j ? '→ 正确术语' : '错识别词'}<input value={rule[key]}
                  onChange={e => patch({hotwords: pkg.hotwords.map(r =>
                    r === rule ? {...r, [key]: e.target.value} : r)})}/></label>)}
            <button onClick={() => patch({hotwords: pkg.hotwords.filter(r => r !== rule)})}>移除热词</button>
          </div>)}
          <button onClick={() => patch({hotwords: [...pkg.hotwords,
            {wrongTerm: '', rightTerm: '', localOnly: true}]})}>添加热词</button>
        </article>
        <article className="panel"><h2>预测题库</h2><small>参考答案仅供练习，不会自动进入本人事实库。</small>
          {pkg.predictedQuestions.map(q => <div className="inset" key={q.qaId}>
            <strong>{q.question}</strong><p>{q.intent}</p><p>{q.referenceAnswer}</p>
            <label><input type="checkbox" checked={q.mastered}
                onChange={e => patch({predictedQuestions: pkg.predictedQuestions.map(item =>
                  item === q ? {...q, mastered: e.target.checked} : item)})}/>已掌握</label>
          </div>)}
        </article>
      </> : <p>新建岗位包，分别准备每个岗位的资料和回答。</p>}
      <div className="row save-bar"><span role="status">{busy ? '处理中…' : message}</span><div className="spacer"/>
        {pkg && <><small>{dirty ? '有未保存的修改' : '当前版本 ' + pkg.revision}</small>
          <button className="primary" disabled={!pkg.name.trim() || pkg.projectCards.some(c => !c.name.trim()) ||
              pkg.hotwords.some(r => !r.wrongTerm.trim() || !r.rightTerm.trim())}
              onClick={() => void run(async () => { await save(); return '面试包已保存'; })}>保存面试包</button></>}
      </div>
    </fieldset>
  </section>;
}
