/** 详情与列表共享首页路由，回看期间保留原表格节点和滚动位置。 */
import {AnswerView} from '@shida/answer-view';
import type {SessionInfo, Snapshot} from '@shida/contracts';
import {ArrowLeft, ChevronRight, History as Clock, Plus, RefreshCw, Search} from 'lucide-react';
import {useState} from 'react';
import {timestamp} from './TranscriptPanel';
import {AnswerDetails} from './InterviewFields';

const labels = {ended: '已结束', stopped: '已紧停', interrupted: '已中断', active: '进行中'};

function scenario(row: SessionInfo): string {
  return row.packageName || (row.scenario === 'general' ? '通用面试' : row.scenario);
}

function date(row: SessionInfo): string {
  return new Date(row.startedAt).toLocaleString('zh-CN', {hour12: false});
}

/** 字幕与问答相互独立；只回看定稿，译文按片段标识关联，不能按时间猜测归属。 */
function Review({snapshot, back}: {snapshot: Snapshot; back: () => void}) {
  const lines = snapshot.segments.filter(s => s.isFinal).sort((a, b) => a.startMs - b.startMs);
  return <section className="page scroll">
    <button onClick={back}><ArrowLeft/>返回列表</button>
    <h1>{scenario(snapshot)} · {date(snapshot)}</h1>
    <article className="panel m3">
      <h2>本场双轨字幕记录（{lines.length} 条）</h2>
      <div className="scroll chunks">{lines.map(line =>
        <div key={line.segmentId} className="doc-row">
          <strong>{line.source === 'system' ? '面试官' : '本人'}</strong> <time>{timestamp(line.startMs)}</time>
          <p>{line.text}</p>
          {line.source === 'system' && snapshot.translations[line.segmentId] &&
            <p className="translation">{snapshot.translations[line.segmentId]}</p>}
        </div>)}</div>
    </article>
    {snapshot.questions.length === 0 && <p>本场没有提问。</p>}
    {snapshot.questions.map((question, index) =>
      <article className="panel" key={question.questionId}>
        {question.versions.map(version => <div key={version.questionVersionId}>
          <h2>{index + 1}. {version.text}</h2>
          {version.answers.map(answer => <div key={answer.answerVersionId}>
            <p className="subtle">修订 {version.questionRevision} · 回答 {answer.attempt} · {answer.status}</p>
            <AnswerView {...answer}/>
            <AnswerDetails answer={answer}/>
          </div>)}
        </div>)}
      </article>)}
  </section>;
}

interface HistoryProps {
  rows: SessionInfo[];
  prepare: () => void;
  refresh: () => void;
}

export function History({rows, prepare, refresh}: HistoryProps) {
  const [filter, setFilter] = useState('');
  const [selected, select] = useState('');
  const [detail, setDetail] = useState<Snapshot>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const matches = rows.filter(row =>
    [scenario(row), date(row), row.sessionId, labels[row.status]].join(' ')
        .toLowerCase().includes(filter.trim().toLowerCase()));

  async function open(id: string) {
    setLoading(true);
    setError(false);
    select(id);
    try {
      setDetail(await window.shida.snapshot(id));
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  return <>
    <section className="page records" hidden={!!detail}>
      <div className="row"><h1>面试记录</h1><span className="count">{rows.length}</span>
        <div className="spacer"/>
        <button className="primary" onClick={prepare}><Plus/>开始新面试</button>
      </div>
      <div className="row filters">
        <label className="search"><Search/><input aria-label="搜索面试记录" value={filter}
            onChange={event => setFilter(event.target.value)} placeholder="搜索场景、时间、状态或会话 ID"/></label>
        <button title="刷新记录" onClick={refresh}><RefreshCw/>刷新</button>
      </div>
      {error && <p role="alert">无法读取详情，请稍后重试。</p>}
      <div className="table-wrap scroll">
        <table><thead><tr><th>面试场景</th><th>开始时间</th><th>问题数</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>{matches.map(row => <tr key={row.sessionId} aria-selected={selected === row.sessionId}>
            <td><strong>{scenario(row)}</strong></td><td>{date(row)}</td><td>{row.questionCount}</td>
            <td><span className={'badge ' + row.status}>{labels[row.status]}</span></td>
            <td><button disabled={loading} className="link"
                onClick={() => void open(row.sessionId)}>查看详情<ChevronRight/></button></td>
          </tr>)}</tbody>
        </table>
        {!matches.length && (rows.length ? <div className="empty">没有匹配的记录
          <button onClick={() => setFilter('')}>清空筛选</button></div> :
          <div className="empty"><div className="emblem"><Clock size={34}/></div>
            <h2>还没有面试记录</h2><p>从一场通用面试开始，结束后可在这里回看问答。</p>
            <div className="row"><button className="primary" onClick={prepare}>去面试准备</button>
              <button onClick={prepare}>无资料快速开始</button></div>
          </div>)}
      </div>
    </section>
    {detail && <Review snapshot={detail} back={() => setDetail(undefined)}/>}
  </>;
}
