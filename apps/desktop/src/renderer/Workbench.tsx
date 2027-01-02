/** 保持同一个工作台实例；窄窗、精简和折叠只改变可见分区，不重建编辑器。 */
import {modes, ModeSelect} from './InterviewFields';
import {AnswerView} from '@shida/answer-view';
import {useHotkey} from './HotkeyEditor';
import type {CommandReceipt, Language, SessionInfo, Snapshot, TriggerMode} from '@shida/contracts';
import {
  BookOpen, ChevronsDownUp, ChevronsUpDown, Columns3, EyeOff, Maximize2,
  Mic, MicOff, PanelRightClose, RectangleHorizontal, ShieldAlert, Square,
} from 'lucide-react';
import {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {WindowState} from '../bridge';
import {AppearanceControls, PassThroughControl, WindowBar} from './Appearance';
import {CaptureBar} from './CaptureBar';
import {QuestionPanel} from './QuestionPanel';
import {StealthSelect} from './StealthSelect';
import {Levels, useWorkbenchStream} from './useWorkbenchStream';
import {trackActive} from './stream';
import {MicTranscript, TranscriptPanel, useTranscriptSelection} from './TranscriptPanel';
import {useQuestionActions} from './useQuestionActions';

function Timer({start}: {start: string}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(start)) / 1000));
  return <time>{String(Math.floor(seconds / 60)).padStart(2, '0')}:
    {String(seconds % 60).padStart(2, '0')}</time>;
}

interface ToolbarProps {
  intro?: {open: boolean; toggle: () => void};
  state: WindowState;
  online: boolean;
  start?: string;
  end?: () => void;
  busy?: boolean;
  interview?: {
    session: Pick<Snapshot, 'triggerMode'|'translation'>;
    manualBusy: boolean;
    busy: boolean;
    mode: (mode: TriggerMode) => void;
    translate: (value: Language|'off') => void;
  };
  mic?: {enabled: boolean; busy: boolean; toggle: () => void};
}

/** 穿透热区只有顶栏高，循环按钮不依赖越过边界的原生弹出菜单。 */
function CycleControls({interview, full}: {
  interview: NonNullable<ToolbarProps['interview']>; full: boolean;
}) {
  const {session: {triggerMode, translation}, busy, mode, translate} = interview;
  const nextMode = {auto: 'semi', semi: 'manual', manual: 'auto'} as const;
  const target = translation.enabled ? translation.targetLanguage : 'off';
  return <>
    <button disabled={busy} data-tip="点击切换问答触发模式" aria-label={'问答触发模式：' + modes[triggerMode]}
        onClick={() => mode(nextMode[triggerMode])}>{modes[triggerMode]}</button>
    {full && <button disabled={busy} data-tip="点击切换实时翻译：关 → 中文 → 英文"
        onClick={() => translate(target === 'off' ? 'zh-CN' : target === 'zh-CN' ? 'en-US' : 'off')}>
      翻译：{target === 'off' ? '关' : target === 'zh-CN' ? '中' : '英'}</button>}
  </>;
}

export const Toolbar = memo(function Toolbar({state, online, start, end, busy, mic, interview, intro}: ToolbarProps) {
  const {control} = window.shida;
  const key = useHotkey();
  const collapsed = state.layout === 'collapsed';

  return <WindowBar state={state}>
    <div className="bar-info">
      {start ? <Timer start={start}/> : <strong>拾答</strong>}
      <span className={online ? 'online' : 'offline'} data-tip="本机服务">
        {online ? '已连接' : '未连接'}</span>
      {state.passThrough && <span className="pass-note">工具条可点 · 正文穿透中</span>}
      <div className="spacer"/>
      {interview && !collapsed && state.passThrough &&
        <CycleControls interview={interview} full={state.layout === 'workbench'}/>}
      {interview && !collapsed && !state.passThrough && <ModeSelect value={interview.session.triggerMode}
          change={interview.mode} disabled={interview.busy}/>}
      {interview && !state.passThrough && state.layout === 'workbench' && <StealthSelect aria-label="实时翻译"
          tip="仅翻译新系统声定稿，切换至精简或折叠将关闭翻译"
          value={interview.session.translation.enabled ? interview.session.translation.targetLanguage : 'off'}
          disabled={interview.busy}
          onChange={next => interview.translate(next as Language|'off')}
          options={[
            {value: 'off', label: '实时翻译：关'},
            {value: 'zh-CN', label: '翻译：开 · 中'},
            {value: 'en-US', label: '翻译：开 · 英'},
          ]}/>}
      <AppearanceControls/>
    </div>
    {intro && !collapsed && <button aria-label="自我介绍" data-tip="自我介绍" aria-expanded={intro.open}
        onClick={intro.toggle}><BookOpen/><span>自我介绍</span></button>}
    <button data-tip={'隐藏 · ' + key('visibility')} aria-label="隐藏" onClick={() => void control('hide')}>
      <EyeOff/><span>隐藏</span></button>
    <PassThroughControl enabled={state.passThrough}/>
    {mic && <button className="mic-toggle" aria-pressed={mic.enabled}
        aria-label={'本人转写：' + (mic.enabled ? '开' : '关')}
        data-tip={mic.enabled ? '关闭本人转写并释放麦克风' : '开启麦克风并向已配置的语音服务发送音频'}
        disabled={mic.busy} onClick={mic.toggle}>
      {mic.enabled ? <Mic/> : <MicOff/>}<span>本人转写：</span>{mic.enabled ? '开' : '关'}
    </button>}
    {start && <div className="segments">
      <button data-tip="完整" aria-label="完整" aria-pressed={state.layout === 'workbench'}
          onClick={() => void control('workbench')}><Columns3/><span>完整</span></button>
      <button data-tip="精简" aria-label="精简" aria-pressed={state.layout === 'compact'}
          onClick={() => void control('compact')}><RectangleHorizontal/><span>精简</span></button>
    </div>}
    <button data-tip={'折叠 / 展开 · ' + key('collapse')} aria-label={collapsed ? '展开' : '折叠'}
        onClick={() => void control('collapse')}>
      {collapsed ? <ChevronsUpDown/> : <ChevronsDownUp/>}<span>{collapsed ? '展开' : '折叠'}</span>
    </button>
    <button className="danger" aria-label="紧急停止" data-tip={'紧急停止 · ' + key('emergency')}
        onClick={() => void control('emergency')}><ShieldAlert/><span>紧急停止</span></button>
    {end && <button className="finish" data-tip="结束面试" aria-label="结束面试"
        disabled={busy} onClick={end}><Square/><span>结束面试</span></button>}
    {interview && !collapsed && <CaptureBar
        passThrough={state.passThrough} manualBusy={interview.manualBusy}/>}
  </WindowBar>;
});

/** 在受保护的工作台内阅读，只请求本场稿件，切换或关闭后丢弃迟到的回执。 */
const IntroReader = memo(function IntroReader({id, close}: {id: string; close: () => void}) {
  const [text, setText] = useState('');
  const [notice, setNotice] = useState('正在读取…');
  const [size, setSize] = useState(20);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', escape);
    void window.shida.getSessionIntro(id).then(result => {
      if (!current) return;
      setText(result.text);
      setNotice(result.source === 'package' ? '面试包专属稿' :
          result.source === 'global' ? '全局自我介绍' : '暂无稿件，可在面试准备页填写全局自我介绍。');
    }).catch(() => {
      if (current) setNotice('读取失败，请检查本机服务后重新打开。');
    });
    return () => {
      current = false;
      window.removeEventListener('keydown', escape);
    };
  }, [id, close]);
  return <section className="intro-reader" role="dialog" aria-label="自我介绍">
    <div className="row">
      <h2>自我介绍</h2><div className="spacer"/>
      <button disabled={size <= 14} onClick={() => setSize(size - 2)}>A-</button>
      <button disabled={size >= 40} onClick={() => setSize(size + 2)}>A+</button>
      <button onClick={() => body.current?.scrollTo({top: 0, behavior: 'smooth'})}>返回顶部</button>
      <button onClick={close} data-tip="关闭 · Esc">关闭</button>
    </div>
    <div className="scroll" ref={body} style={{fontSize: size}} tabIndex={0} autoFocus>
      <small role="status">{notice}</small>
      {text && <AnswerView answerVersionId={id} sourceText={text} contentFormat="markdown" hideAnswerTools/>}
    </div>
  </section>;
});

interface WorkbenchProps {
  initial: Snapshot;
  state: WindowState;
  online: boolean;
  startingAudio: boolean;
  audioWarning: string;
  onEnd: (summary: SessionInfo) => void;
}

export function Workbench({initial, state, online, onEnd, startingAudio, audioWarning}: WorkbenchProps) {
  const [reading, setReading] = useState(false);
  const intro = useMemo(() => ({open: reading, toggle: () => setReading(value => !value)}), [reading]);
  const closeIntro = useCallback(() => setReading(false), []);
  const [wide, setWide] = useState(window.innerWidth >= 1100);
  const [folded, setFolded] = useState(false);
  const [connected, setConnected] = useState(false);
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState('');
  const [micBusy, setMicBusy] = useState(false);
  const [micReceipt, setMicReceipt] = useState<CommandReceipt<'Track.SetTranscription'>>();
  const [micError, setMicError] = useState('');
  const {session, levels, translationActive} = useWorkbenchStream(initial, state.visible && state.layout !== 'collapsed',
      setConnected, setError);
  const compact = state.layout === 'compact';
  const three = wide && !folded && !compact;
  const id = initial.sessionId;
  // 快捷开关回执可能先于事件：只用于显示，不改写有序投影，否则关麦前的最后定稿会被丢弃。
  const mic = micReceipt && micReceipt.committedSeq > session.committedSeq ?
      micReceipt.result : session.tracks.find(track => track.source === 'mic');
  const system = session.tracks.find(track => track.source === 'system');
  const enabled = trackActive(mic);
  const segments = useMemo(() => {
    const partials = session.partials?.filter(item => item.source !== 'mic' ||
        (item.trackEpoch === mic?.trackEpoch && mic.status === 'running')) ?? [];
    return [...session.segments, ...partials].sort((a, b) => a.startMs - b.startMs);
  }, [session.segments, session.partials, mic?.trackEpoch, mic?.status]);
  const demoAllowed = !startingAudio && !enabled && !trackActive(system) && !segments.length;
  const self = <MicTranscript track={mic} segments={segments}/>;
  const actions = useQuestionActions(id, ending || !online || !connected || session.status !== 'active');
  const selection = useTranscriptSelection(segments, demoAllowed, actions.ask);
  const {chosen, generate} = selection;
  const questionSelection = useMemo(() => ({chosen, generate}), [chosen, generate]);
  // 固定或回看旧题时，两处追问必须同时指向界面显示的题目。
  const current = session.questions.find(q => q.questionId === actions.selected) ?? session.questions.at(-1);

  useEffect(() => {
    const resize = () => setWide(window.innerWidth >= 1100);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  const [changing, setChanging] = useState(false);
  const [settingError, setSettingError] = useState('');
  const hidden = compact || state.layout === 'collapsed';
  // 即使切换布局来自全局热键，也要停掉后续收费请求，不在返回工作台时自动重启。
  // 控件只读有序事件投影，不让稍后到达的回执覆盖更高序号。
  useEffect(() => {
    if (!hidden || !translationActive || !online) return;
    void window.shida.command<'Translation.SetEnabled'>({
      commandId: crypto.randomUUID(), sessionId: id, type: 'Translation.SetEnabled',
      payload: {enabled: false},
    }).catch(() => setSettingError('未确认翻译关闭，请返回完整布局检查或紧急停止。'));
  }, [id, hidden, online, translationActive]);

  const change = useCallback(async (value: TriggerMode|Language|'off') => {
    setChanging(true);
    setSettingError('');
    try {
      const base = {commandId: crypto.randomUUID(), sessionId: id};
      if (value === 'auto' || value === 'semi' || value === 'manual') {
        await window.shida.command<'Session.SetMode'>({...base, type: 'Session.SetMode',
          payload: {triggerMode: value}});
      } else {
        await window.shida.command<'Translation.SetEnabled'>({...base, type: 'Translation.SetEnabled',
          payload: value === 'off' ? {enabled: false} : {enabled: true, targetLanguage: value}});
      }
    } catch {
      setSettingError('模式切换未确认，请检查本机服务。');
    } finally {
      setChanging(false);
    }
  }, [id]);

  const toggleMic = useCallback(async () => {
    setMicBusy(true);
    setMicError('');
    try {
      const receipt = await window.shida.command<'Track.SetTranscription'>({
        commandId: crypto.randomUUID(), sessionId: id, type: 'Track.SetTranscription',
        payload: {source: 'mic', enabled: !enabled,
          ...(!enabled && mic?.deviceId ? {deviceId: mic.deviceId} : {})},
      });
      setMicReceipt(receipt);
    } catch {
      setMicError(enabled ? '未确认麦克风关闭，请检查音轨状态或紧急停止。' :
        '本人转写开启失败，请检查豆包配置、设备和连接。');
    } finally {
      setMicBusy(false);
    }
  }, [id, enabled, mic?.deviceId]);

  const end = useCallback(async () => {
    setEnding(true);
    try {
      const receipt = await window.shida.command<'Session.End'>({
        commandId: crypto.randomUUID(), type: 'Session.End', sessionId: id, payload: {},
      });
      onEnd(receipt.result);
    } catch {
      setEnding(false);
      setError('尚未确认结束，请检查服务连接。');
    }
  }, [id, onEnd]);

  const {triggerMode, translation, questions, candidates, packageId, sessionId} = session;
  const manualBusy = questions.some(q => q.triggerSource !== 'auto' &&
      q.versions.at(-1)?.answers.at(-1)?.status === 'running');
  const interview = useMemo(() => ({session: {triggerMode, translation}, manualBusy,
    busy: changing || ending || !online || !connected, mode: change, translate: change}),
      [triggerMode, translation, manualBusy, changing, ending, online, connected, change]);
  const micControls = useMemo(() => ({enabled, toggle: toggleMic,
    busy: micBusy || startingAudio || ending || (!enabled && (!online || !connected))}),
      [enabled, toggleMic, micBusy, startingAudio, ending, online, connected]);
  const questionState = useMemo(() => ({questions, candidates, packageId, sessionId, triggerMode}),
      [questions, candidates, packageId, sessionId, triggerMode]);
  return <Levels.Provider value={levels}>
    <Toolbar state={state} online={online && connected} start={session.startedAt} intro={intro}
        interview={interview} busy={ending || startingAudio} end={end} mic={micControls}/>
    <div hidden={state.layout === 'collapsed'} data-reading={reading} className={'workspace ' +
        (compact ? 'compact' : three ? 'three' : 'two')}>
      {/* 精简布局只隐藏左侧面板，避免丢失已选但尚未发送的片段。 */}
      <aside hidden={compact}>
        <TranscriptPanel track={system} translations={session.translations} lines={selection.lines}
            currentQuestionId={current?.questionId} selection={selection}
            disabled={actions.blocked || actions.edit !== undefined}/>
        {!three && self}
        {wide && folded && <button onClick={() => setFolded(false)}><Maximize2/>展开本人栏</button>}
      </aside>
      <QuestionPanel state={state} session={questionState} actions={actions} current={current}
          selection={questionSelection} error={error || settingError || micError || audioWarning}/>
      {three && <aside>{self}
        <button onClick={() => setFolded(true)}><PanelRightClose/>收起本人栏</button>
      </aside>}
      {reading && <IntroReader id={id} close={closeIntro}/>}
    </div>
  </Levels.Provider>;
}
