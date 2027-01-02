/** 详情与列表共享首页路由，回看期间保留原表格节点和滚动位置。 */
import {AnswerView} from '@shida/answer-view';
import type {SessionInfo, Snapshot} from '@shida/contracts';
import {ArrowLeft, ChevronRight, History as Clock, Plus, RefreshCw, Search, Trash2} from 'lucide-react';
import {useLayoutEffect, useRef, useState} from 'react';
import {timestamp} from './TranscriptPanel';
import {AnswerDetails} from './InterviewFields';

const labels = {ended: '已结束', stopped: '已紧停', interrupted: '已中断', active: '进行中'};

function scenario(row: SessionInfo): string {
  return row.packageName || (row.scenario === 'general' ? '通用面试' : row.scenario);
}

function date(row: SessionInfo): string {
  return new Date(row.startedAt).toLocaleString('zh-CN', {hour12: false});
}

/** 操作期间冻结当前选择，只展示回执，不展示原始异常。 */
function useSessionExport() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function run(sessionIds: string[], format: 'md'|'json'|'copy') {
    setBusy(true);
    setMessage('');
    try {
      if (format === 'copy') {
        const result = await window.shida.copySessionMarkdown(sessionIds[0]);
        setMessage(result.copied ? '已复制 Markdown' : '内容过长，请改用文件导出。');
      } else {
        const result = await window.shida.exportSessions({sessionIds, format});
        setMessage(result.canceled ? '已取消导出' : '已导出 ' + result.exported + ' 场面试');
      }
    } catch {
      setMessage(format === 'copy' ? '复制失败，请重试。' : '导出未完成，请检查保存位置及已写入的文件。');
    } finally {
      setBusy(false);
    }
  }
  return {busy, run, feedback: message && <p role="status">{message}</p>};
}

/** 字幕与问答相互独立；只回看定稿，译文按片段标识关联，不能按时间猜测归属。 */
function Review({snapshot, back}: {snapshot: Snapshot; back: () => void}) {
  const action = useSessionExport();
  const lines = snapshot.segments.filter(s => s.isFinal).sort((a, b) => a.startMs - b.startMs);
  return <section className="page scroll">
    <button className="review-back" disabled={action.busy} onClick={back}><ArrowLeft/>返回列表</button>
    <h1>{scenario(snapshot)} · {date(snapshot)}</h1>
    <div className="row">
      <button disabled={action.busy} onClick={() => void action.run([snapshot.sessionId], 'copy')}>复制 Markdown</button>
      <button disabled={action.busy} onClick={() => void action.run([snapshot.sessionId], 'md')}>导出 Markdown</button>
      <button disabled={action.busy} onClick={() => void action.run([snapshot.sessionId], 'json')}>导出 JSON</button>
    </div>
    {action.feedback}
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
            <AnswerView {...answer} onCopyCode={window.shida.copyText}
                onCopyPlainText={window.shida.copyText} onCopyRaw={window.shida.copyText}/>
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
  removed: (ids: Set<string>) => void;
}

/** 选择仅对当前筛选有效。确认时冻结具体记录，异步刷新不能无意间增加删除范围。 */
export function History({rows, prepare, refresh, removed}: HistoryProps) {
  const [filter, setFilter] = useState('');
  const [selected, select] = useState('');
  const [checked, mark] = useState(new Set<string>());
  const [deleting, confirm] = useState<SessionInfo[]>();
  const [detail, setDetail] = useState<Snapshot>();
  const [error, report] = useState('');
  const [loading, setLoading] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const position = useRef<{top: number; left: number; button: HTMLButtonElement} | null>(null);
  const matches = rows.filter(row =>
    [scenario(row), date(row), row.sessionId, labels[row.status]].join(' ')
        .toLowerCase().includes(filter.trim().toLowerCase()));
  const eligible = matches.filter(row => row.status !== 'active');
  const marked = eligible.filter(row => checked.has(row.sessionId));
  const action = useSessionExport();
  const locked = loading || !!deleting || action.busy;

  // hidden 会使浏览器重新计算可滚动范围。待表格恢复布局后再定位，避免焦点自动滚动。
  useLayoutEffect(() => {
    const saved = position.current;
    if (detail || !saved || !list.current) return;
    list.current.scrollTop = saved.top;
    list.current.scrollLeft = saved.left;
    saved.button.focus({preventScroll: true});
    position.current = null;
  }, [detail]);

  async function open(id: string, button: HTMLButtonElement) {
    setLoading(true);
    report('');
    select(id);
    try {
      const current = await window.shida.snapshot(id);
      if (list.current) {
        position.current = {top: list.current.scrollTop, left: list.current.scrollLeft, button};
      }
      setDetail(current);
    } catch {
      report('无法读取详情，请稍后重试。');
    } finally {
      setLoading(false);
    }
  }

  function search(value: string) {
    setFilter(value);
    mark(new Set());
    if (list.current) list.current.scrollTop = 0;
  }

  async function remove() {
    if (!deleting || loading) return;
    setLoading(true);
    report('');
    const ids = new Set(deleting.map(row => row.sessionId));
    try {
      const result = await window.shida.deleteSessions([...ids]);
      if (result.deleted !== ids.size) throw new Error('删除数量未确认');
      removed(ids);
      mark(previous => new Set([...previous].filter(id => !ids.has(id))));
    } catch {
      report('未确认删除结果，请刷新列表后检查。进行中的面试不能删除。');
    } finally {
      confirm(undefined);
      setLoading(false);
    }
  }

  return <>
    <section className="page records" hidden={!!detail}>
      <div className="row"><h1>面试记录</h1><span className="count">{rows.length}</span>
        <div className="spacer"/>
        <button className="primary" disabled={locked} onClick={prepare}><Plus/>开始新面试</button>
      </div>
      <div className="row filters">
        <label className="search"><Search/><input aria-label="搜索面试记录" value={filter} disabled={locked}
            onChange={event => search(event.target.value)} placeholder="搜索场景、时间、状态或会话 ID"/></label>
        <button data-tip="刷新记录" disabled={locked} onClick={refresh}><RefreshCw/>刷新</button>
        <div className="spacer"/>
        {!!marked.length && (['md', 'json'] as const).map(format =>
          <button key={format} disabled={locked}
              onClick={() => void action.run(marked.map(row => row.sessionId), format)}>
            批量导出 {format.toUpperCase()}（{marked.length}）</button>)}
        {!!marked.length && <button className="danger" disabled={locked} onClick={() => confirm(marked)}>
          <Trash2/>删除选中（{marked.length}）</button>}
      </div>
      {deleting && <div className="history-confirm inset" role="group" aria-label="删除确认">
        <strong>{deleting.length === 1 ? '删除「' + scenario(deleting[0]) + '」 · ' + date(deleting[0]) + '？' :
          '删除选中的 ' + deleting.length + ' 场面试？'}</strong>
        <p>将删除本机字幕、问答和关联记录，无法撤销。面试包、知识库、备份和已导出的文件保留。</p>
        <div className="row"><button autoFocus disabled={loading} onClick={() => confirm(undefined)}>取消</button>
          <button className="danger" disabled={loading} onClick={() => void remove()}>确认删除</button></div>
      </div>}
      {error && <p role="alert">{error}</p>}
      {action.feedback}
      <div className="table-wrap scroll" ref={list}>
        <table><thead><tr><th><input type="checkbox" aria-label="全选当前筛选结果"
            disabled={locked || !eligible.length} checked={!!eligible.length && marked.length === eligible.length}
            ref={node => { if (node) node.indeterminate = !!marked.length && marked.length < eligible.length; }}
            onChange={e => mark(new Set(e.target.checked ? eligible.map(row => row.sessionId) : []))}/></th>
          <th>面试场景</th><th>开始时间</th><th>问题数</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>{matches.map(row => <tr key={row.sessionId}
              aria-selected={selected === row.sessionId || checked.has(row.sessionId)}>
            <td><input type="checkbox" aria-label={'选择 ' + scenario(row) + ' ' + date(row)}
                disabled={locked || row.status === 'active'} checked={checked.has(row.sessionId)}
                onChange={e => {
                  const next = new Set(checked);
                  if (e.target.checked) next.add(row.sessionId);
                  else next.delete(row.sessionId);
                  mark(next);
                }}/></td>
            <td><strong>{scenario(row)}</strong></td><td>{date(row)}</td><td>{row.questionCount}</td>
            <td><span className={'badge ' + row.status}>{labels[row.status]}</span></td>
            <td><div className="row"><button disabled={locked} className="link"
                onClick={e => void open(row.sessionId, e.currentTarget)}>查看详情<ChevronRight/></button>
              {(['md', 'json'] as const).map(format =>
                <button key={format} className="link" disabled={locked} data-tip={'导出 ' + format.toUpperCase()}
                    onClick={() => void action.run([row.sessionId], format)}>{format.toUpperCase()}</button>)}
              <button className="history-remove danger" data-tip="删除记录" aria-label={'删除记录 ' + scenario(row) + ' ' + date(row)}
                  disabled={locked || row.status === 'active'} onClick={() => confirm([row])}><Trash2/></button>
            </div></td>
          </tr>)}</tbody>
        </table>
        {!matches.length && (rows.length ? <div className="empty">没有匹配的记录
          <button onClick={() => search('')}>清空筛选</button></div> :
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
