/** 将岗位证据与模拟题分屏展示。练习回答仅按文本显示，避免把个人填写内容解释成 HTML。 */
import type {LlmProviderStatus, MatrixRow} from '@shida/contracts';
import type {EditorProps} from './PackageEditor';

const categories = {explicit: '明确要求', bonus: '加分项', inferred: '推断考点'};
const judgments = {direct: '直接证据', partial: '部分相关', knowledge_only: '仅知识非履历', gap: '缺口'};

export function Analysis({rows, llm, valid, busy, analyze}: {
  rows: MatrixRow[]; llm?: LlmProviderStatus; valid: boolean; busy: boolean; analyze: () => void;
}) {
  return <>
    <div className="analysis-start">
      <div><strong>{rows.length ? '岗位匹配与追问' : '找出岗位要求和可能追问'}</strong>
        <small>{!valid ? '请先完善基本资料并填写岗位描述。' : !llm?.configured ?
          '请在设置中配置回答模型。' :
          '点击后保存，并将 JD、项目卡和关联资料片段发送给 ' + new URL(llm.baseUrl).host +
          '（' + llm.model + '），可能产生费用。'}</small></div>
      <button className="primary" disabled={!valid || !llm?.configured || busy} onClick={analyze}>
        {busy ? '正在处理…' : 'AI 深度解析'}</button>
    </div>
    {!rows.length && <p>解析后可查看履历证据和准备建议，生成的问题会加入「模拟练习」。</p>}
    {rows.map((r, i) => <article key={i} className="inset">
      <small>{categories[r.category]}</small>
      <h2>{r.requirement}</h2>
      <span className={'badge ' + (r.judgment === 'direct' ? 'success' : 'warning')}>
        {judgments[r.judgment]}</span>
      <p>{r.evidenceSummary}</p>
      <p><strong>可能追问　</strong>{r.followUps.join(' / ')}</p>
      <p><strong>建议　</strong>{r.actionAdvice}</p>
    </article>)}
  </>;
}

/** 先读问题再展开答案。掌握标记随包版本保存，切换页签不丢失。 */
export function Practice({pkg: {predictedQuestions: questions}, patch}: EditorProps) {
  if (!questions.length) return <p>在「岗位分析」中拆解岗位要求后，这里会出现练习题。</p>;
  return <>
    <small>已掌握 {questions.filter(q => q.mastered).length} / {questions.length} · 包含此前已掌握的题目，参考答案仅供练习</small>
    {questions.map((q, index) => <article className="inset" key={q.qaId}>
      <strong>{index + 1}. {q.question}</strong>
      <p className="subtle">{q.intent}</p>
      <details><summary>查看参考答案</summary><p>{q.referenceAnswer}</p></details>
      <label><input type="checkbox" checked={q.mastered}
          onChange={e => patch({predictedQuestions: questions.map(item =>
            item === q ? {...q, mastered: e.target.checked} : item)})}/>已掌握</label>
    </article>)}
  </>;
}
