/** 按考点归集练习，未匹配的历史题仍可独立复习。 */
import {useState} from 'react';
import type {InterviewPackage, LlmProviderStatus, PredictedQa} from '@shida/contracts';
import {glossaryPresets, isCommonGlossaryTerm} from '../glossaryPresets';
import type {EditorProps} from './PackageEditor';

const categories = {explicit: '明确要求', bonus: '加分项', inferred: '推断考点'};
const judgments = {direct: '直接证据', partial: '部分相关', knowledge_only: '仅知识非履历', gap: '缺口'};


const dictionary = new Map(Object.values(glossaryPresets).flat().map(t => [t.toLowerCase(), t]));
const phrases = [...dictionary.keys()].filter(t => t.includes(' '));
const pattern = new RegExp('(?<![A-Za-z0-9_])(?:' + phrases.join('|') +
    '|[A-Za-z][A-Za-z0-9.+#_-]{1,24})(?![A-Za-z0-9_])', 'gi');
const stop = new Set(('the and or of to in on for with by at as is are was were be been an it its ' +
    'this that do does did you your we our they their how what why when where which can could ' +
    'would should from into about not have has will if then than use using explain describe').split(' '));

/** 优先匹配多词术语，按频次降序，同频保留首次出现的顺序。 */
function recommendations(pkg: InterviewPackage): string[] {
  const known = new Set(pkg.glossary?.map(t => t.term.toLowerCase()));
  const counts = new Map<string, {term: string; count: number}>();
  const sources = pkg.matrix.flatMap(r => [r.requirement, r.evidenceSummary, ...r.followUps]);
  for (const source of [...sources, ...pkg.predictedQuestions.map(q => q.question)]) {
    for (const match of source.match(pattern) ?? []) {
      const term = match.replace(/[.]+$/, '');
      const key = term.toLowerCase();
      if (term.length < 2 || known.has(key) || stop.has(key) || isCommonGlossaryTerm(term)) continue;
      const found = counts.get(key);
      if (found) found.count++;
      else counts.set(key, {term: dictionary.get(key) ?? term, count: 1});
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 24).map(t => t.term);
}

export function PackageStudy({pkg, patch, llm, valid, busy, analyze}: EditorProps & {
  llm?: LlmProviderStatus; valid: boolean; busy: boolean; analyze: () => void;
}) {
  const [pending, filter] = useState(false);
  const {matrix: rows, predictedQuestions: questions, glossary = []} = pkg;
  const terms = recommendations(pkg);
  const room = 120 - glossary.length;
  function add(words: string[]) {
    patch({glossary: [...glossary, ...words.slice(0, room).map(term => ({term}))]});
  }
  // 生成题的意图记录考点原文。旧题按追问原文补匹配，避免按序错配。
  const groups = new Map<number, PredictedQa[]>();
  for (const q of questions) {
    if (pending && q.mastered) continue;
    let index = rows.findIndex(r => r.requirement === q.intent);
    if (index < 0) index = rows.findIndex(r => r.followUps.includes(q.question));
    const group = groups.get(index) ?? [];
    group.push(q);
    groups.set(index, group);
  }
  function practice(index: number) {
    return groups.get(index)?.map(q => <div className="pack-question" key={q.qaId}>
      <strong>模拟题 · {q.question}</strong>
      <p className="subtle">{q.intent}</p>
      <details><summary>查看参考答案</summary><p>{q.referenceAnswer}</p></details>
      <label><input type="checkbox" checked={q.mastered}
          onChange={e => patch({predictedQuestions: questions.map(item =>
            item === q ? {...q, mastered: e.target.checked} : item)})}/>已掌握</label>
    </div>);
  }
  return <>
    <div className="analysis-start">
      <div><strong>{rows.length ? '岗位匹配与追问' : '找出岗位要求和可能追问'}</strong>
        <small>{!valid ? '请先完善岗位与术语并填写岗位描述。' : !llm?.configured ?
          '请在设置中配置回答模型。' :
          '点击后保存，并将 JD、项目卡和关联资料片段发送给 ' + new URL(llm.baseUrl).host +
          '（' + llm.model + '），可能产生费用。'}</small></div>
      <button className="primary" disabled={!valid || !llm?.configured || busy} onClick={analyze}>
        {busy ? '正在处理…' : 'AI 深度拆解岗位考点 & 生成模拟题'}</button>
    </div>
    {!!terms.length && <section className="inset">
      <strong>新发现的高频技术词</strong>
      <div className="pack-chips">
        {terms.map(t => <button key={t} disabled={room <= 0} onClick={() => add([t])}>+ {t}</button>)}
        <button disabled={room <= 0} onClick={() => add(terms)}>全部加入术语表</button>
      </div>
      {room < terms.length && <small>术语表剩余 {room} 个位置，按频次加入至上限。</small>}
    </section>}
    <div className="row">
      <button aria-pressed={!pending} onClick={() => filter(false)}>全部</button>
      <button aria-pressed={pending} onClick={() => filter(true)}>仅看未掌握</button>
      <small>已掌握 {questions.filter(q => q.mastered).length} / {questions.length} · 参考答案仅供练习</small>
    </div>
    {!rows.length && !questions.length && <p>拆解后可查看履历证据、准备建议和模拟题。</p>}
    {pending && !groups.size && <p>暂无未掌握的模拟题</p>}
    {rows.map((r, i) => (!pending || groups.has(i)) && <article key={i} className="inset">
      <small>{categories[r.category]}</small>
      <h2>{r.requirement}</h2>
      <span className={'badge ' + (r.judgment === 'direct' ? 'success' : 'warning')}>
        {judgments[r.judgment]}</span>
      <p>{r.evidenceSummary}</p>
      {r.followUps.filter(f => !questions.some(q => q.question === f)).map((f, j) =>
        <p key={j}><strong>可能追问　</strong>{f}</p>)}
      <p><strong>建议　</strong>{r.actionAdvice}</p>
      {practice(i)}
    </article>)}
    {groups.has(-1) && <article className="inset"><h2>其他模拟题</h2>{practice(-1)}</article>}
  </>;
}
