/** 固定以题目 ID 而非数组位置为准；编辑草稿与新提问互不覆盖。 */
import {AnswerView} from '@shida/answer-view';
import {AnswerDetails, Evidence} from './InterviewFields';
import type {Question, QuestionCandidate, Snapshot} from '@shida/contracts';
import {CircleStop, MessageSquareText, Pencil, Pin, RefreshCw, Send, Sparkles} from 'lucide-react';
import type {WindowState} from '../bridge';
import {languages} from './CaptureBar';
import {StealthSelect} from './StealthSelect';
import {memo, useEffect, useRef, useState} from 'react';
import type {useQuestionActions} from './useQuestionActions';
import type {TranscriptSelection} from './TranscriptPanel';

interface Props {
  state: WindowState;
  session: Pick<Snapshot, 'questions'|'sessionId'|'packageId'|'triggerMode'|'candidates'>;
  current?: Question;
  selection: Pick<TranscriptSelection, 'chosen'|'generate'>;
  actions: ReturnType<typeof useQuestionActions>;
  error: string;
}
const statusText = {
  running: '生成中', completed: '已完成', failed: '失败', cancelled: '已停止',
  superseded: '已替代', interrupted: '已中断', timeout: '超时', truncated: '已截断',
};

/** 合并题干去除换行后按码点截取，避免把代理对截断为乱码。 */
function summary(text: string): string {
  const chars = Array.from(text.replace(/[\r\n]+/g, '').trim());
  return chars.slice(0, 10).join('') + (chars.length > 10 ? '…' : '');
}

const kinds = {intro: '自我介绍', project: '项目', principle: '原理', system_design: '系统设计',
  behavioral: '行为', coding: '编程', followup: '追问', general: '通用'};

/** 每个候选独立保存修改草稿，收到其他问题的增量或候选更新时不会串题。 */
function Candidate({candidate, actions}: {candidate: QuestionCandidate; actions: Props['actions']}) {
  const [edited, set] = useState<string>();
  const {candidateId, sessionId, evidencePreview} = candidate;
  const disabled = actions.blocked || actions.edit !== undefined;
  return <article className="candidate">
    <span className="badge">{kinds[candidate.kind]}</span> {candidate.text}
    {evidencePreview.length > 0 && <details><summary>本地证据预览</summary>
      <Evidence items={evidencePreview}/></details>}
    {edited !== undefined && <textarea aria-label="修改候选问题" value={edited} disabled={disabled}
        onChange={e => set(e.target.value)}/>}
    <div className="row">
      <button className="primary" disabled={disabled || edited?.trim() === ''} onClick={() => void actions.send({
        type: 'Question.Confirm', commandId: crypto.randomUUID(), sessionId,
        payload: {candidateId, ...(edited === undefined ? {} : {editedText: edited.trim()})},
      })}>确认生成</button>
      <button disabled={disabled} onClick={() => set(edited === undefined ? candidate.text : undefined)}>
        {edited === undefined ? '修改后生成' : '取消修改'}</button>
      <button disabled={disabled} onClick={() => void actions.send({
        type: 'Question.Dismiss', commandId: crypto.randomUUID(), sessionId, payload: {candidateId},
      })}>忽略</button>
    </div>
  </article>;
}

const modeHints = {
  auto: '全自动监听中 · 识别到提问自动回答，长段陈述进入待确认候选',
  semi: '半自动监听中 · 识别到问题将展示为待确认候选',
  manual: '完全手动 · 请点选左侧定稿字幕或在下方输入问题',
};

/** 通过快照展示回答版本和对应证据，不根据本地选中的资料猜测入模内容。 */
export const QuestionPanel = memo(function QuestionPanel({state, session, actions, current, selection, error}: Props) {
  const [draft, setDraft] = useState('');
  const {selected, pinned, choose, edit, setEdit, busy, blocked, failure, send} = actions;
  const {questions, sessionId} = session;
  const selectedCount = selection.chosen.length;
  const index = current ? questions.indexOf(current) + 1 : 0;
  const version = current?.versions.at(-1);
  const answer = version?.answers.at(-1);
  const pending = session.candidates.filter(c => c.status === 'pending');
  const editing = edit !== undefined;

  const questionId = current?.questionId;
  const coding = current?.kind === 'coding' || current?.sourceKind === 'visual';
  const following = !selected && !pinned;
  const last = useRef(questionId);
  const [language, change] = useState('');
  const [saved, report] = useState('');
  useEffect(() => {
    if (last.current !== questionId) void window.shida.capture('cancel');
    last.current = questionId;
    change('');
    report('');
  }, [questionId, answer?.answerVersionId]);
  useEffect(() => {
    if (questionId && state.visible && state.layout !== 'collapsed') {
      void window.shida.codingWidth({questionId, expand: following && coding});
    }
  }, [questionId, following, coding, state.layout, state.visible]);

  async function remember() {
    if (!session.packageId || !answer?.codeLanguage) return;
    try {
      const pkg = await window.shida.getPackage(session.packageId);
      await window.shida.updatePackage({...pkg, codeLanguage: answer.codeLanguage});
      report('已记为岗位默认，下次开场生效');
    } catch { report('未能保存岗位默认语言'); }
  }

  async function ask() {
    // 转写区提问成功时也不能清除独立的手动草稿。
    if (await actions.ask(draft)) setDraft('');
  }

  return <section className="qa" aria-label="实时问答">
    <div className="mode-hint">{modeHints[session.triggerMode]}</div>
    {pending.length > 0 && <section className="pending scroll" aria-label="待确认问题">
      <strong>待确认问题 · {pending.length}</strong>
      {pending.map(candidate => <Candidate key={candidate.candidateId} candidate={candidate} actions={actions}/>)}
    </section>}
    <div className="question">
      <div className="row">
        <strong>当前问题 {index}/{questions.length}</strong>
        {current?.parentQuestionId && <button disabled={editing}
            onClick={() => choose(current.parentQuestionId)}>追问 · 查看父题</button>}
        <div className="spacer"/>
        {current && version && <>
          <button aria-pressed={pinned} disabled={editing} onClick={() => {
            choose(pinned ? '' : current.questionId, !pinned);
          }}><Pin/>{pinned ? '取消固定' : '固定'}</button>
          <button disabled={blocked || editing} onClick={() => {
            choose(current.questionId, pinned);
            setEdit(version.text);
          }}><Pencil/>编辑</button>
          <button disabled={blocked || editing} onClick={() => void send({
            commandId: crypto.randomUUID(), sessionId, type: 'Answer.Retry',
            expectedVersion: version.questionRevision,
            payload: {questionId: current.questionId},
          })}><RefreshCw/>重答</button>
        </>}
      </div>
      {current && version && <>
        {(state.layout !== 'compact' || questions.length > 1 || selected) &&
        <div className="row recent"><small>最近问题</small>
          {questions.slice(-3).map((question, i, group) => {
            const text = question.versions.at(-1)?.text ?? '';
            return <button key={question.questionId} data-tip={text} disabled={editing}
                aria-pressed={question === current} onClick={() => choose(question.questionId)}>
              {questions.length - group.length + i + 1}. {summary(text)}
            </button>;
          })}
          {selected && <button className="link" disabled={editing}
              onClick={() => choose()}>返回最新</button>}
        </div>}
        {editing ? <div className="row">
          <textarea aria-label="修订问题" value={edit} maxLength={32768} disabled={busy}
              onChange={event => setEdit(event.target.value)}/>
          <button onClick={() => setEdit(undefined)}>取消</button>
          <button className="primary" disabled={blocked || !edit.trim()} onClick={() => void send({
            commandId: crypto.randomUUID(), sessionId, type: 'Question.Edit',
            expectedVersion: version.questionRevision,
            payload: {questionId: current.questionId, text: edit.trim(),
              contentFormat: 'mixed'},
          })}>保存修订</button>
        </div> : <h2>{version.text}</h2>}
      </>}
    </div>
    <div className="row answer-title"><Sparkles/><strong>AI 回答</strong>
      {answer && <small>修订 {answer.questionRevision} · 第 {answer.attempt} 次 · {statusText[answer.status]}</small>}
      <div className="spacer"/>
      {answer?.status === 'running' &&
        <button disabled={blocked} className="danger" onClick={() => void send({
          commandId: crypto.randomUUID(), sessionId, type: 'Answer.Cancel',
          payload: {taskId: answer.taskId},
        })}><CircleStop/>停止生成</button>}
    </div>
    {coding && current && version && answer && <div className="row coding-controls">
      <strong className="badge">{answer.codeLanguage || '识别中'}</strong>
      <StealthSelect aria-label="重答代码语言" value={language} onChange={change}
          options={[{value: '', label: '切换语言'}, ...languages.map(name => ({value: name, label: name}))]}/>
      <button disabled={!language || blocked || editing} onClick={() => void send({
        type: 'Answer.Retry', commandId: crypto.randomUUID(), sessionId,
        expectedVersion: version.questionRevision,
        payload: {questionId: current.questionId, codeLanguage: language},
      })}>改语言重答</button>
      {session.packageId && <button disabled={!answer.codeLanguage || answer.status === 'running'}
          onClick={() => void remember()}>记为此岗位默认</button>}
      {state.codingWidth && <button onClick={() => void window.shida.codingWidth({
        questionId: current.questionId, expand: false, restore: true,
      })}>恢复原宽</button>}
      {saved && <small>{saved}</small>}
    </div>}
    <div className="answer scroll" key={answer?.answerVersionId}>
      {answer ? <>
        <AnswerView {...answer} hideAnswerTools onCopyCode={window.shida.copyText}/>
        <AnswerDetails answer={answer}/>
      </> : <div className="empty">
        <MessageSquareText size={30}/><h2>等待第一个问题</h2>
        <p>可以直接提问，也可以从对方的转写中选句提问。</p></div>}
    </div>
    {(failure || error) && <div role="alert">{failure || error}</div>}
    <div className="composer">
      {current && selectedCount > 0 && <small>追问本题将包含已选 {selectedCount} 句</small>}
      <textarea aria-label="手动提问" rows={1}
          maxLength={32768} disabled={busy} value={draft}
          placeholder={current ? '输入新问题，或追问当前回答…' : '输入或粘贴面试问题…'}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            // 中文输入法确认候选词时也会触发 Enter，不能抢先提交未完成的文本。
            if (event.key === 'Enter' && event.ctrlKey && !event.nativeEvent.isComposing &&
                event.nativeEvent.keyCode !== 229 && !event.repeat) {
              event.preventDefault();
              ask();
            }
          }}/>
      <div className="row"><small>Ctrl + Enter 发送新问题</small><div className="spacer"/>
        {current && <button disabled={blocked || editing || (!draft.trim() && !selectedCount)}
            onClick={async () => {
              if (await selection.generate(current.questionId, draft)) setDraft('');
            }}>追问本题</button>}
        <button className="primary" disabled={blocked || !draft.trim() || editing} onClick={ask}>
          <Send/>发送</button></div>
    </div>
  </section>;
});
