/** 只编辑当前面试包的草稿。授权勾选与外发确认分离，未保存内容不写入浏览器。 */
import type {DocumentSummary, InterviewPackage, ProjectCard, SelfIntroDrafts} from '@shida/contracts';
import {useState} from 'react';
import {glossaryPresets, parseGlossaryInput, suggestTermSpelling} from '../glossaryPresets';
import {PackageImport} from './PackageImport';
import {languages} from './CaptureBar';
import {kinds, ModeSelect} from './InterviewFields';
import {StealthSelect} from './StealthSelect';

export interface EditorProps {
  pkg: InterviewPackage;
  patch: (fields: Partial<InterviewPackage>) => void;
}

/** 旧包可能只有精简稿或扩展稿。首次修改前原样保留，避免仅调整岗位名就损失旧稿。 */
function mainDraft(drafts: SelfIntroDrafts): string {
  return [drafts.sec60, drafts.sec90, drafts.sec30].find(text => text.trim()) ?? '';
}

const primaryFields = {name: '项目名', myRole: '本人职责 / 我实际做过',
  actions: '关键难点与解决方案', verifiedMetrics: '可核验指标'};
const extraFields = {teamWork: '团队目标 / 项目整体工作', period: '时间',
  background: '背景', challenges: '难点补充', failedCases: '失败复盘'};

function Projects({pkg: {projectCards: cards}, patch}: EditorProps) {
  function fields(card: ProjectCard, labels: Partial<Record<keyof ProjectCard, string>>) {
    return <div className="fields">{(Object.keys(labels) as Array<keyof ProjectCard>).map(key =>
      <label key={key}>{labels[key]}<textarea rows={2} value={card[key]} onChange={e =>
        patch({projectCards: cards.map(c => c === card ? {...card, [key]: e.target.value} : c)})}/>
      </label>)}</div>;
  }
  return <details className="pack-option">
    <summary>补充项目卡（{cards.length} 个）</summary>
    {cards.map(card => <div key={card.cardId} className="inset">
      {fields(card, primaryFields)}
      <details><summary>团队分工与补充记录</summary>{fields(card, extraFields)}</details>
      <button className="danger" onClick={() => patch({projectCards: cards.filter(c => c !== card)})}>
        移除项目卡</button>
    </div>)}
    <button onClick={() => patch({projectCards: [...cards, {cardId: crypto.randomUUID(), name: '',
      period: '', background: '', teamWork: '', myRole: '', challenges: '', actions: '',
      verifiedMetrics: '', failedCases: ''}]})}>添加项目卡</button>
  </details>;
}

function Glossary({pkg, patch}: EditorProps) {
  const terms = pkg.glossary ?? [];
  const [raw, setRaw] = useState('');
  const [ignored, ignore] = useState<string[]>([]);
  function add(words: string[]) {
    const known = new Set(terms.map(item => item.term.toLowerCase()));
    const fresh = words.filter(word => !known.has(word.toLowerCase()));
    const room = 120 - terms.length;
    if (room && fresh.length) patch({glossary: [...terms, ...fresh.slice(0, room).map(term => ({term}))]});
    setRaw(fresh.slice(room).join('，'));
  }
  return <section className="inset">
    <label>领域术语<textarea rows={2} value={raw} placeholder="用逗号、顿号、分号或换行分隔，点击添加"
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey) {
            e.preventDefault();
            add(parseGlossaryInput(raw));
          }
        }}
        onPaste={e => {
          const pasted = e.clipboardData.getData('text/plain');
          if (!pasted || raw) return;
          e.preventDefault();
          add(parseGlossaryInput(pasted));
        }}
        onChange={e => setRaw(e.target.value)}/></label>
    <div className="row" style={{flexWrap: 'wrap'}}>
      <button onClick={() => add(parseGlossaryInput(raw))}>添加术语</button>
      <small>{terms.length}/120 · 每条最多 64 字 · 随语音识别、回答和翻译发送</small>
      {Object.entries(glossaryPresets).map(([name, words]) =>
        <button key={name} onClick={() => add(parseGlossaryInput([raw, ...words].join(',')))}>
          + {name}</button>)}
    </div>
    <div className="row" style={{flexWrap: 'wrap'}}>
      {terms.map(item => {
        const hint = suggestTermSpelling(item.term);
        return <span key={item.term}>
          <button data-tip={item.note || '移除术语'} style={{borderRadius: 20}} aria-label={'移除术语 ' + item.term}
              onClick={() => patch({glossary: terms.filter(t => t !== item)})}>{item.term} ×</button>
          {hint && !ignored.includes(item.term) && <small> 建议拼写 {hint}
            <button onClick={() => {
              const exists = terms.some(t => t.term.toLowerCase() === hint.toLowerCase());
              patch({glossary: exists ? terms.filter(t => t !== item) :
                terms.map(t => t === item ? {...t, term: hint} : t)});
            }}>采纳 {hint}</button>
            <button onClick={() => ignore([...ignored, item.term])}>忽略</button>
          </small>}
        </span>;
      })}
    </div>
  </section>;
}

export function PackageEditor({pkg, patch}: EditorProps) {
  return <>
    <PackageImport key={'import-' + pkg.packageId} {...{pkg, patch}}/>
    <div className="fields pack-identity">
      {(['name', 'company', 'role'] as const).map((key, i) =>
        <label key={key}>{['包名称', '公司', '岗位'][i]}
          <input value={pkg[key]} onChange={e => patch({[key]: e.target.value})}/></label>)}

      <label>默认代码语言<StealthSelect aria-label="默认代码语言" value={pkg.codeLanguage}
          onChange={codeLanguage => patch({codeLanguage})}
          options={[{value: '', label: '未指定（Python 3）'}, ...languages.map(name => ({value: name, label: name}))]}/></label>
      <label>级别<input value={pkg.level} onChange={e => patch({level: e.target.value})}/></label>
    </div>
    <label>精简岗位画像<textarea rows={3} maxLength={2000} value={pkg.jdSummary ?? ''}
        onChange={e => patch({jdSummary: e.target.value})}/></label>
    <Glossary key={pkg.packageId} {...{pkg, patch}}/>
    <details className="pack-option">
      <summary>高级：手动固定错词替换（{pkg.hotwords.length} 条）</summary>
      <small>仅保存完整规则</small>
    {pkg.hotwords.map((rule, i) => <div className="row" key={i}>
      {(['wrongTerm', 'rightTerm'] as const).map((key, j) =>
        <label key={key}>{j ? '正确术语' : '错识别词'}<input value={rule[key]}
            onChange={e => patch({hotwords: pkg.hotwords.map(r =>
              r === rule ? {...r, [key]: e.target.value} : r)})}/></label>)}
      <button onClick={() => patch({hotwords: pkg.hotwords.filter(r => r !== rule)})}>移除热词</button>
    </div>)}
    <button onClick={() => patch({hotwords: [...pkg.hotwords,
      {wrongTerm: '', rightTerm: '', localOnly: true}]})}>添加热词</button>
    </details>
    <details className="pack-option">
      <summary>查看 / 编辑完整原始 JD 文本（已收纳 {[...pkg.rawJd].length} 字）</summary>
    <label>原始 JD<textarea rows={3} value={pkg.rawJd} placeholder="粘贴岗位职责和招聘要求"
        onChange={e => patch({rawJd: e.target.value})}/></label>
    </details>
  </>;
}

export function PackagePreferences({pkg, patch, docs}: EditorProps & {docs: DocumentSummary[]}) {
  const linked = pkg.documentVersionIds;
  const [query, search] = useState('');
  const matches = docs.filter(d => d.title.toLowerCase().includes(query.trim().toLowerCase()));
  const drafts = pkg.selfIntro;
  return <>
    <section className="inset pack-docs">
      <strong>关联知识库资料</strong> <small>只检索勾选的资料 · 已选 {docs.filter(d =>
        linked.includes(d.versionId)).length} 份</small>
      <div className="row">
        <input aria-label="搜索资料标题" placeholder="搜索资料标题" value={query}
            onChange={e => search(e.target.value)}/>
        <button onClick={() => {
          // 快捷选择作用于完整资料列表，搜索只改变可见范围。
          const ids = docs.filter(d => d.docKind === 'resume' || d.docKind === 'project')
              .map(d => d.versionId);
          patch({documentVersionIds: [...new Set([...linked, ...ids])]});
        }}>一键勾选个人履历</button>
      </div>
      {!matches.length && <p>{docs.length ? '没有匹配的资料' : '可先在知识库中导入简历和项目资料。'}</p>}
      <div className="scroll">
        {(['resume', 'project', 'knowledge', 'qa', 'jd'] as const).map(kind => {
          const group = matches.filter(d => d.docKind === kind);
          return group.length > 0 && <section key={kind} aria-label={kinds[kind]}>
            <h3>{kinds[kind]}</h3>
            {group.map(d => <label key={d.versionId}>
              <input type="checkbox" aria-label={kinds[kind] + ' · ' + d.title}
                  checked={linked.includes(d.versionId)}
                  onChange={e => patch({documentVersionIds: e.target.checked ?
                    [...linked, d.versionId] : linked.filter(id => id !== d.versionId)})}/>
              {d.title} <span className="badge">{d.parseStatus === 'hybrid_ready' ? '混合就绪' :
                d.parseStatus === 'fts_ready' ? '仅全文' : d.parseStatus}</span>
            </label>)}
          </section>;
        })}
      </div>
    </section>
    <section className="inset">
      <strong>本岗回答偏好</strong>
      <label>默认触发模式<ModeSelect label="默认触发模式" value={pkg.defaultTriggerMode}
          change={defaultTriggerMode => patch({defaultTriggerMode})}/></label>
    <label>岗位专属提示词<textarea value={pkg.packagePrompt}
        onChange={e => patch({packagePrompt: e.target.value})}/></label>
    </section>
    <Projects pkg={pkg} patch={patch}/>
    <details className="pack-option">
      <summary>本岗专属自我介绍覆盖（可选 · 默认使用全局通用稿）</summary>
      <small>留空继承全局自我介绍。编辑后将用单稿替换旧版多时长稿。</small>
      {(['sec30', 'sec90'] as const).map(key => drafts[key].trim() &&
        <p key={key}>{key.slice(3)} 秒旧稿 · {drafts[key]}</p>)}
    <label>自我介绍<textarea rows={4} value={mainDraft(pkg.selfIntro)}
        placeholder="写下希望面试时直接展示的自我介绍"
        onChange={e => patch({selfIntro: {sec60: e.target.value, sec30: '', sec90: ''}})}/></label>
    </details>
  </>;
}
