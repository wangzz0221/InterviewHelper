/** 两路时间线按来源隔离。演示片段只存在于本地视图，不写入真实会话字幕。 */
import type {TrackSource, TrackState, TranscriptSegment} from '@shida/contracts';
import {useEffect, useMemo, useRef, useState} from 'react';
import {segmentKey} from './stream';
import type {useQuestionActions} from './useQuestionActions';

const statuses = {
  idle: '已关闭', starting: '启动中', running: '采集中', reconnecting: '重连中',
  stopped: '已关闭', error: '异常',
};

interface Line {
  id: string;
  segmentId?: string;
  startMs: number;
  final: boolean;
  text: string;
}

const examples: Line[] = [
  {id: 'demo-1', startMs: 3000, final: true, text: '你提到在项目里做了混合检索。'},
  {id: 'demo-2', startMs: 8000, final: true, text: '为什么不直接用纯向量检索，怎么评估效果？'},
  {id: 'demo-3', startMs: 13000, final: false, text: '如果召回结果里有重复内容…'},
];

/** 实时和复盘均使用从本场开始计算的分秒。 */
export function timestamp(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

function transcriptLines(segments: TranscriptSegment[], source: TrackSource): Line[] {
  return segments.filter(item => item.source === source)
      .map(item => ({id: segmentKey(item), segmentId: item.segmentId,
        startMs: item.startMs, final: item.isFinal, text: item.text}));
}

/** 由工作台持有唯一选区，只记稳定键，让两处追问始终使用按时间排序的最新修订。 */
export function useTranscriptSelection(segments: TranscriptSegment[], demoAllowed: boolean,
    ask: ReturnType<typeof useQuestionActions>['ask']) {
  const [selected, setSelected] = useState<string[]>([]);
  const [demo, setDemo] = useState(false);
  const showingDemo = demoAllowed && demo;
  const lines = useMemo(() => showingDemo ? examples : transcriptLines(segments, 'system'),
      [showingDemo, segments]);
  const chosen = useMemo(() => lines.filter(line => line.final && selected.includes(line.id)),
      [lines, selected]);

  useEffect(() => {
    // 进入真实采集后作废演示选区，停止或重连也不把旧示例混回真实列表。
    if (!demoAllowed && demo) {
      setDemo(false);
      setSelected([]);
    }
  }, [demoAllowed, demo]);

  function toggle(id: string) {
    setSelected(previous => previous.includes(id) ?
        previous.filter(item => item !== id) : [...previous, id]);
  }

  async function generate(parentQuestionId?: string, draft = ''): Promise<boolean> {
    // 演示片段只提供文本，业务关联必须使用服务端分配的真实定稿 ID。
    const ids = chosen.flatMap(line => line.segmentId ? [line.segmentId] : []);
    const text = [...chosen.map(line => line.text), draft.trim()].filter(Boolean).join('\n');
    if (!await ask(text, ids, parentQuestionId)) return false;
    setSelected([]);
    return true;
  }

  return {lines, chosen, toggle, generate, clear: () => setSelected([]),
    showingDemo, canDemo: demoAllowed && !demo, startDemo: () => setDemo(true)};
}

export type TranscriptSelection = ReturnType<typeof useTranscriptSelection>;

interface Props {
  track?: TrackState;
  lines: Line[];
  selection?: TranscriptSelection;
  currentQuestionId?: string;
  disabled?: boolean;
  translations?: Record<string, string>;
}

/** 本人转写只读，不提供选区或生成入口。 */
export function MicTranscript({track, segments}: {track?: TrackState; segments: TranscriptSegment[]}) {
  const lines = useMemo(() => transcriptLines(segments, 'mic'), [segments]);
  return <TranscriptPanel track={track} lines={lines}/>;
}

export function TranscriptPanel({track, lines, selection, currentQuestionId, disabled, translations}: Props) {
  const system = Boolean(selection);
  const title = system ? '面试官（系统声）' : '本人转写（麦克风）';
  const chosen = selection?.chosen ?? [];
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const last = lines.at(-1);
  useEffect(() => {
    if (follow.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [last?.id, last?.text]);

  return <section className="transcript" aria-label={title}>
    <div className="row">
      <h2>{title}</h2>
      {selection && <div className="row transcript-actions">
        {currentQuestionId && <button className="primary" disabled={disabled || !chosen.length}
            onClick={() => void selection.generate(currentQuestionId)}>追问本题（{chosen.length}）</button>}
        <button className={currentQuestionId ? '' : 'primary'} disabled={disabled || !chosen.length}
            onClick={() => void selection.generate()}>
          {currentQuestionId ? '新题问答' : '生成问答'}（{chosen.length}）</button>
      </div>}
    </div>
    <div className="track-status">
      <span className={track?.status === 'running' ? 'success' : ''}>{statuses[track?.status ?? 'idle']}</span>
      <meter aria-label={system ? '系统声电平' : '麦克风电平'} min={0} max={1}
          value={track?.level ?? 0}/>
    </div>
    {track?.deviceName && <small>{track.deviceName}</small>}
    {track?.gapReason && <small className="warning">{track.gapReason}</small>}
    {track?.errorMessage && track.errorMessage !== track.gapReason &&
      <small className="danger">{track.errorMessage}</small>}
    {selection?.canDemo && <div className="demo">
      <small>未开启语音识别（可在设置页配置豆包 API Key）</small>
      <button onClick={selection.startDemo}>添加模拟分段</button>
    </div>}
    {selection?.showingDemo && <small className="warning">模拟分段 · 未采集音频</small>}
    {selection && <div className="row selection">
      <small>点击最终片段可多选</small>
      <button className="link" disabled={disabled || !chosen.length}
          onClick={selection.clear}>清空选择</button>
    </div>}
    <div className="bubbles scroll" ref={list} onScroll={event => {
      const {scrollHeight, scrollTop, clientHeight} = event.currentTarget;
      follow.current = scrollHeight - scrollTop - clientHeight < 32;
    }}>
      {lines.map(line => {
        const active = chosen.includes(line);
        return <button key={line.id} className={active ? 'bubble sel' : 'bubble'}
            aria-pressed={system ? active : undefined} data-final={line.final}
            disabled={!system || !line.final || disabled} onClick={() => selection?.toggle(line.id)}>
          <span className="row"><time>{timestamp(line.startMs)}</time>
            <span className="badge">{line.final ? '最终' : '临时'}</span></span>
          <span>{line.text}</span>
          {system && line.final && line.segmentId && translations?.[line.segmentId] &&
            <small className="translation">{translations[line.segmentId]}</small>}
        </button>;
      })}
    </div>
  </section>;
}
