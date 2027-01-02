/** 单窗导航只管理视图；活动会话与历史数据均来自本机服务。 */
import {
  AudioLines, BookOpen, BriefcaseBusiness, FilePenLine, House, Mic, Minus,
  Settings2, Square, X,
} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import type {RuntimeInfo, SessionInfo, Snapshot} from '@shida/contracts';
import type {Binding, WindowState} from '../bridge';
import {HotkeyContext, keyLabel} from './HotkeyEditor';
import {isCapture} from '../hotkeys';
import {AppearanceControls, AppearanceRoot, PassThroughControl, WindowBar} from './Appearance';
import {LibraryPage} from './LibraryPage';
import {PackagesPage, type PackageGuard} from './PackagesPage';
import './m3.css';
import './management.css';
import {History} from './History';
import type {TrackChoice} from './AudioSetup';
import {Preparation, Settings} from './Panels';
import {Workbench, Toolbar} from './Workbench';

const navigation = {
  首页: House, 面试包: BriefcaseBusiness, 面试准备: Mic,
  笔试: FilePenLine, 知识库: BookOpen, 设置: Settings2,
};
type Page = keyof typeof navigation;
const upcoming = {
  笔试: '配置视觉模型后，在面试准备中选择目标显示器。进入工作台即可全屏、框选或连续截图。',
};

export function App() {
  const api = window.shida;
  const [page, navigate] = useState<Page>('首页');
  const packageGuard = useRef<PackageGuard>(null);
  function switchPage(name: Page) {
    if (page === name) return;
    const proceed = () => {
      if (name === '面试准备') selectPackage('');
      navigate(name);
    };
    if (packageGuard.current) packageGuard.current.leave(proceed);
    else proceed();
  }
  const [packageId, selectPackage] = useState('');
  const [font, setFont] = useState(15);
  const [keys, setKeys] = useState<Binding[]>([]);
  const [state, setState] = useState<WindowState>();
  const [runtime, setRuntime] = useState<RuntimeInfo|null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [active, setActive] = useState<Snapshot>();
  const [startingAudio, setStartingAudio] = useState(false);
  const [audioWarning, setAudioWarning] = useState('');
  const opening = useRef('');
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState('');
  const stopped = useRef(false);

  useEffect(() => {
    function update(next: WindowState) {
      if (next.stopped && !stopped.current) {
        opening.current = '';
        setStartingAudio(false);
        setAudioWarning('');
        setActive(undefined);
        navigate('首页');
        setNotice('已在本机紧急停止，后台停止结果请核对会话状态。');
      }
      stopped.current = next.stopped;
      setState(next);
    }
    const offWindow = api.onWindow(update);
    const offRuntime = api.onRuntime(next => {
      setRuntime(next);
      if (!next && stopped.current) {
        setNotice('紧停未收到服务确认，已请求关闭受管进程。请核对设备状态，重新启动拾答后再开始。');
      }
    });
    void api.windowState().then(update);
    void api.hotkeys().then(setKeys);
    const offKeys = api.onHotkeys(setKeys);
    void api.runtime().then(setRuntime);
    return () => { offWindow(); offKeys(); offRuntime(); };
  }, [api]);

  const epoch = runtime?.serviceEpoch;
  useEffect(() => {
    if (!epoch || active) return;
    let valid = true;
    void api.sessions().then(async rows => {
      if (!valid) return;
      setSessions(rows);
      // 只接回同一服务仍在进行的会话；重启后的 interrupted 记录仅可回看。
      const live = rows.find(item => item.status === 'active');
      if (live && !stopped.current) {
        const snapshot = await api.snapshot(live.sessionId);
        if (valid && !stopped.current && snapshot.status === 'active' &&
            snapshot.serviceEpoch === epoch) {
          setActive(snapshot);
          await api.control('workbench');
        }
      }
    }).catch(() => { if (valid) setNotice('读取记录失败，请刷新。'); });
    return () => { valid = false; };
  }, [api, epoch, active, refresh]);

  /** 只接受本次显式启动的计划。恢复窗口、重新订阅与快照回放都不会触发采集。 */
  async function start(snapshot: Snapshot, plan: TrackChoice[]) {
    if (stopped.current) return;
    const {sessionId} = snapshot;
    opening.current = sessionId;
    setNotice('');
    setAudioWarning('');
    setStartingAudio(!!plan.length);
    setActive(snapshot);
    const failures: string[] = [];
    for (const payload of plan) {
      if (stopped.current || opening.current !== sessionId) return;
      try {
        await api.command<'Track.Start'>({
          type: 'Track.Start', sessionId, commandId: crypto.randomUUID(), payload,
        });
      } catch {
        failures.push(payload.source === 'mic' ? '麦克风' : '系统声');
      }
    }
    if (opening.current === sessionId) {
      setStartingAudio(false);
      if (failures.length) setAudioWarning(failures.join('、') + '启动未确认，请检查轨道状态。');
    }
  }

  if (!state) return null;
  const conflict = keys.filter(key => !key.registered && !isCapture(key.action));
  const collapsed = state.layout === 'collapsed';
  const prepare = (id = '') => { selectPackage(id); setNotice(''); navigate('面试准备'); };
  const end = (summary: SessionInfo) => {
    opening.current = '';
    setAudioWarning('');
    setActive(undefined);
    navigate('首页');
    setNotice('面试已结束，' + summary.questionCount + ' 道问题已保存至本机。');
  };

  return <HotkeyContext.Provider value={keys}><AppearanceRoot font={font}>
    {active ? <Workbench key={active.sessionId} initial={active} state={state}
        online={!!runtime} onEnd={end} startingAudio={startingAudio} audioWarning={audioWarning}/> : <>
      {collapsed ? <Toolbar state={state} online={!!runtime}/> :
        <WindowBar state={state}>
          <strong className="brand"><AudioLines size={22}/>拾答</strong>
          <span className="subtle">面试助手</span>
          <div className="spacer"/>
          {conflict.length > 0 && <button className="warning" onClick={() => switchPage('设置')}>
            热键冲突：{conflict.map(key => key.label).join('、')}</button>}
          {state.passThrough && <span className="pass-note">工具条可点 · 正文穿透中</span>}
          <AppearanceControls/>
          <PassThroughControl enabled={state.passThrough}/>
          <span className={runtime ? 'online' : 'offline'}>本机服务{runtime ? '已连接' : '未连接'}</span>
          <button aria-label="最小化" data-tip="最小化" onClick={() => void api.control('minimize')}><Minus/></button>
          <button aria-label="最大化 / 还原" data-tip="最大化 / 还原" onClick={() => void api.control('maximize')}><Square/></button>
          <button aria-label="隐藏到托盘" data-tip={'隐藏到托盘 · ' + keyLabel(keys, 'visibility')} onClick={() => void api.control('hide')}><X/></button>
        </WindowBar>}
      <div className="shell" hidden={collapsed}>
        <nav aria-label="主导航">
          {(Object.keys(navigation) as Page[]).map(name => {
            const Icon = navigation[name];
            return <button key={name} aria-current={name === page ? 'page' : undefined}
                onClick={() => switchPage(name)}><Icon/>{name}</button>;
          })}
          <div className="spacer"/>
          <small>拾答 M4.4.2</small>
        </nav>
        <main>
          {notice && <div role="status" className="notice">{notice}
            <button onClick={() => setNotice('')}>知道了</button></div>}
          {page === '首页' && <History rows={sessions} prepare={() => prepare()}
              removed={ids => setSessions(rows => rows.filter(row => !ids.has(row.sessionId)))}
              refresh={() => setRefresh(n => n + 1)}/>}
          {page === '面试准备' && <Preparation initialPackageId={packageId} key={epoch} online={!!runtime}
              settings={() => navigate('设置')} onStart={start}/>}
          {page === '设置' && <Settings {...{keys, state, runtime, font, setFont}}/>}
          {page === '知识库' && <LibraryPage key={epoch}/>}
          {page === '面试包' && <PackagesPage ref={packageGuard} epoch={epoch} prepare={prepare}/>}
          {page === '笔试' &&
            <section className="page"><h1>{page}</h1><div className="empty">
              <h2>截图解题</h2><p>{upcoming[page]}</p>
              <button className="primary" onClick={() => prepare()}>去面试准备</button>
            </div></section>}
        </main>
      </div>
    </>}
  </AppearanceRoot></HotkeyContext.Provider>;
}
