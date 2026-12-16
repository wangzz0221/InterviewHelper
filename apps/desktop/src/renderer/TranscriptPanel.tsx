/** 两路时间线按来源隔离。演示片段只存在于本地视图，不写入真实会话字幕。 */
import type {TrackSource, TrackState, TranscriptSegment} from '@shida/contracts';
import {useEffect, useRef, useState} from 'react';
import {segmentKey} from './stream';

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

interface Props {
  source: TrackSource;
  track?: TrackState;
  segments: TranscriptSegment[];
  demoAllowed?: boolean;
  disabled?: boolean;
  translations?: Record<string, string>;
  ask?: (text: string, segmentIds?: string[]) => Promise<boolean>;
}

export function TranscriptPanel({source, track, segments, demoAllowed, disabled, ask, translations}: Props) {
  const system = source === 'system';
  const title = system ? '面试官（系统声）' : '本人转写（麦克风）';
  const [selected, setSelected] = useState<string[]>([]);
  const [demo, setDemo] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const showingDemo = demoAllowed && demo;
  const lines: Line[] = showingDemo ? examples : segments.filter(item => item.source === source)
      .map(item => ({id: segmentKey(item), segmentId: item.segmentId,
        startMs: item.startMs, final: item.isFinal, text: item.text}));
  const chosen = lines.filter(line => line.final && selected.includes(line.id));
  const last = lines.at(-1);

  useEffect(() => {
    // 进入真实采集后作废演示选区，停止或重连也不把旧示例混回真实列表。
    if (!demoAllowed && demo) {
      setDemo(false);
      setSelected([]);
    }
  }, [demoAllowed, demo]);

  useEffect(() => {
    if (follow.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [last?.id, last?.text]);

  function toggle(id: string) {
    setSelected(previous => previous.includes(id) ?
        previous.filter(item => item !== id) : [...previous, id]);
  }

  async function generate() {
    // 始终按时间线使用最新修订文本，一次只发送一个命令，失败保留选择。
    // 界面选区以轨道代次定位，业务关联则必须使用服务端分配的真实定稿 ID。
    const ids = chosen.flatMap(line => line.segmentId ? [line.segmentId] : []);
    if (ask && await ask(chosen.map(line => line.text).join('\n'), ids)) setSelected([]);
  }

  return <section className="transcript" aria-label={title}>
    <div className="row">
      <h2>{title}</h2>
      {system && <button className="primary" disabled={disabled || !chosen.length}
          onClick={() => void generate()}>生成问答（{chosen.length}）</button>}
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
    {demoAllowed && !demo && <div className="demo">
      <small>未开启语音识别（可在设置页配置豆包 API Key）</small>
      <button onClick={() => setDemo(true)}>添加模拟分段</button>
    </div>}
    {showingDemo && <small className="warning">模拟分段 · 未采集音频</small>}
    {system && <div className="row selection">
      <small>点击最终片段可多选</small>
      <button className="link" disabled={disabled || !chosen.length}
          onClick={() => setSelected([])}>清空选择</button>
    </div>}
    <div className="bubbles scroll" ref={list} onScroll={event => {
      const {scrollHeight, scrollTop, clientHeight} = event.currentTarget;
      follow.current = scrollHeight - scrollTop - clientHeight < 32;
    }}>
      {lines.map(line => {
        const active = selected.includes(line.id);
        return <button key={line.id} className={active ? 'bubble sel' : 'bubble'}
            aria-pressed={system ? active : undefined} data-final={line.final}
            disabled={!system || !line.final || disabled} onClick={() => toggle(line.id)}>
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
