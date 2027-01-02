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
    <summary>项目补充 · {cards.length} 个项目</summary>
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
  function add(words: string[]) {
    const known = new Set(terms.map(item => item.term.toLowerCase()));
    const fresh = words.filter(word => !known.has(word.toLowerCase()));
    const room = 120 - terms.length;
    if (fresh.length) patch({glossary: [...terms, ...fresh.slice(0, room).map(term => ({term}))]});
    setRaw(fresh.slice(room).join('，'));
  }
  return <section className="inset">
    <label>领域术语<textarea rows={2} value={raw} placeholder="用逗号、顿号、分号或换行分隔，点击添加"
        onChange={e => setRaw(e.target.value)}/></label>
    <div className="row" style={{flexWrap: 'wrap'}}>
      <button onClick={() => add(parseGlossaryInput(raw))}>添加术语</button>
      <small>{terms.length}/120 · 每条最多 64 字 · 随语音识别、回答和翻译发送</small>
      {Object.entries(glossaryPresets).map(([name, words]) =>
        <button key={name} onClick={() => add(parseGlossaryInput([raw, ...words].join(',')))}>
          {name}</button>)}
    </div>
    <div className="row" style={{flexWrap: 'wrap'}}>
      {terms.map(item => {
        const hint = suggestTermSpelling(item.term);
        return <span key={item.term}>
          <button data-tip={item.note || '移除术语'} style={{borderRadius: 20}} aria-label={'移除术语 ' + item.term}
              onClick={() => patch({glossary: terms.filter(t => t !== item)})}>{item.term} ×</button>
          {hint && <small> 建议拼写 {hint}</small>}
        </span>;
      })}
    </div>
  </section>;
}

function Preferences({pkg, patch}: EditorProps) {
  return <details className="pack-option">
    <summary>回答偏好与热词纠错</summary>
    <div className="fields">
      <label>默认触发模式<ModeSelect label="默认触发模式" value={pkg.defaultTriggerMode}
          change={defaultTriggerMode => patch({defaultTriggerMode})}/></label>
      <label>默认代码语言<StealthSelect aria-label="默认代码语言" value={pkg.codeLanguage}
          onChange={codeLanguage => patch({codeLanguage})}
          options={[{value: '', label: '未指定（Python 3）'}, ...languages.map(name => ({value: name, label: name}))]}/></label>
      <label>级别<input value={pkg.level} onChange={e => patch({level: e.target.value})}/></label>
    </div>
    <label>岗位专属提示词<textarea value={pkg.packagePrompt}
        onChange={e => patch({packagePrompt: e.target.value})}/></label>
    <details><summary>高级固定替换（可选，仅保存完整规则）</summary>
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
  </details>;
}

export function PackageEditor({pkg, patch, docs}: EditorProps & {docs: DocumentSummary[]}) {
  const linked = pkg.documentVersionIds;
  return <>
    <PackageImport key={'import-' + pkg.packageId} {...{pkg, patch}}/>
    <div className="fields pack-identity">
      {(['name', 'company', 'role'] as const).map((key, i) =>
        <label key={key}>{['包名称', '公司', '岗位'][i]}
          <input value={pkg[key]} onChange={e => patch({[key]: e.target.value})}/></label>)}
    </div>
    <label>原始 JD<textarea rows={3} value={pkg.rawJd} placeholder="粘贴岗位职责和招聘要求"
        onChange={e => patch({rawJd: e.target.value})}/></label>
    <label>精简岗位画像<textarea rows={3} maxLength={2000} value={pkg.jdSummary ?? ''}
        onChange={e => patch({jdSummary: e.target.value})}/></label>
    <Glossary key={pkg.packageId} {...{pkg, patch}}/>
    <div className="pack-docs">
      <strong>关联资料</strong> <small>只检索勾选的资料 · 已选 {docs.filter(d =>
        linked.includes(d.versionId)).length} 份</small>
      {!docs.length && <p className="subtle">可先在知识库中导入简历和项目资料。</p>}
      <div className="fields scroll">{docs.map(d => <label key={d.versionId}>
        <input type="checkbox" checked={linked.includes(d.versionId)}
            onChange={e => patch({documentVersionIds: e.target.checked ?
              [...linked, d.versionId] : linked.filter(id => id !== d.versionId)})}/>
        {kinds[d.docKind]} · {d.title}</label>)}</div>
    </div>
    <label>自我介绍<textarea rows={4} value={mainDraft(pkg.selfIntro)}
        placeholder="写下希望面试时直接展示的自我介绍"
        onChange={e => patch({selfIntro: {sec60: e.target.value, sec30: '', sec90: ''}})}/></label>
    <Projects pkg={pkg} patch={patch}/>
    <Preferences pkg={pkg} patch={patch}/>
  </>;
}
