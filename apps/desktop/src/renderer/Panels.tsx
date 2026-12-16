/** 预检只陈述本场已实现的能力，不把占位轨道或保护请求描述成可用保障。 */
import {LlmSettings, providers} from './LlmSettings';
import {allowVision, DisplayPicker, useCapture} from './CaptureBar';
import {ModeSelect, retrieval} from './InterviewFields';
import type {InterviewPackage, EmbeddingProviderStatus, LlmProviderStatus, TriggerMode} from '@shida/contracts';
import type {Preflight, RuntimeInfo, Snapshot} from '@shida/contracts';
import {CheckCircle2, Play, ShieldCheck} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {Binding, WindowState} from '../bridge';
import {AppearanceControls} from './Appearance';
import {AsrSettings} from './AsrSettings';
import {AudioSetup, useAudioSetup, type TrackChoice} from './AudioSetup';

function capabilities(values: string[]): string {
  const names: Record<string, string> = {
    visualSubmissions: '截图解题', manualQuestions: '手动提问', eventReplay: '事件回放',
    dualTrackAsr: '双轨语音识别', interviewPackages: '岗位面试包', hybridRag: '混合检索',
    streamingLlm: '流式生成', promptLayers: '四级提示词', questionDetection: '自动判题',
    triggerModes: '三种触发模式', realtimeTranslation: '实时翻译',
  };
  return values.filter(id => id !== 'mockStream').map(value => names[value] ?? value).join('、') || '无';
}

interface PreparationProps {
  initialPackageId?: string;
  online: boolean;
  onStart: (snapshot: Snapshot, plan: TrackChoice[]) => void;
  settings: () => void;
}

/** 从岗位页跳转时带出默认模式；手动覆盖仅对本场有效。 */
export function Preparation({online, onStart, settings, initialPackageId = ''}: PreparationProps) {
  const [packages, list] = useState<InterviewPackage[]>([]);
  const [packageId, select] = useState(initialPackageId);
  const [triggerMode, mode] = useState<TriggerMode>('auto');
  const capture = useCapture();
  const [vision, setVision] = useState<LlmProviderStatus>();
  const [consent, allow] = useState(false);
  const [llm, service] = useState<LlmProviderStatus>();
  const [embedding, index] = useState<EmbeddingProviderStatus>();
  const [live, versions] = useState<string[]>([]);
  const [useAllDocs, allowAll] = useState(true);
  const useAllDocuments = !packageId && live.length > 0 && useAllDocs;
  const [loading, load] = useState(true);
  const selected = packages.find(p => p.packageId === packageId);
  const bound = selected?.documentVersionIds.filter(id => live.includes(id)).length ?? 0;
  useEffect(() => {
    if (!online) return;
    let valid = true;
    const api = window.shida;
    void api.visionStatus().then(value => { if (valid) setVision(value); }).catch(() => {});
    void api.llmStatus().then(value => { if (valid) service(value); }).catch(() => {});
    void api.embeddingStatus().then(value => { if (valid) index(value); }).catch(() => {});
    void Promise.all([api.listPackages(), api.listDocuments()]).then(([rows, docs]) => {
      if (!valid) return;
      list(rows);
      versions(docs.filter(d => d.parseStatus !== 'revoked').map(d => d.versionId));
      mode(rows.find(p => p.packageId === initialPackageId)?.defaultTriggerMode ?? 'auto');
    }).catch(() => { if (valid) setError('读取岗位资料失败，请检查服务。'); })
        .finally(() => { if (valid) load(false); });
    return () => { valid = false; };
  }, [online, initialPackageId]);
  const audio = useAudioSetup(online);
  const [scenario, setScenario] = useState('general');
  const [check, setCheck] = useState<Preflight>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(start: boolean) {
    setBusy(true);
    setError('');
    const command = {commandId: crypto.randomUUID(), payload: {
      scenario, packageId: packageId || undefined, triggerMode, useAllDocuments,
    }};
    try {
      if (start) {
        const receipt = await window.shida.command<'Session.Start'>({...command, type: 'Session.Start'});
        const session = receipt.result;
        if (consent && vision?.configured) {
          // 启动已成功，授权失败仍进入工作台，取图时再次提示。
          const grant = await allowVision(session.sessionId).catch(() => undefined);
          if (grant?.result.active) session.grants = [grant.result];
        }
        onStart(session, audio.plan);
      } else {
        if (!await audio.refresh()) {
          setCheck(undefined);
          setError('设备或语音配置已变化，请重新确认音轨后预检。');
          return;
        }
        const receipt = await window.shida.command<'Session.Preflight'>({...command, type: 'Session.Preflight'});
        setCheck(receipt.result);
      }
    } catch {
      setCheck(undefined);
      setError('操作未确认，请检查本机服务和活动会话后重新预检。');
    } finally {
      setBusy(false);
    }
  }
  return <section className="preparation">
    <div className="page scroll">
      <div className="row"><h1>面试准备</h1><div className="spacer"/>
        <label>场景 <select value={scenario} disabled={busy} onChange={event => {
          setScenario(event.target.value);
          setCheck(undefined);
        }}><option value="general">通用面试</option></select></label>
      </div>
      <div className="pair">
        <AudioSetup audio={audio} busy={busy || !online} settings={settings}
            invalidate={() => setCheck(undefined)}/>
        <article className="panel"><h2>回答与资料</h2>
          <div className="m3">
            <label>岗位面试包<select value={packageId} disabled={loading || busy}
                onChange={e => {
                  select(e.target.value);
                  mode(packages.find(p => p.packageId === e.target.value)?.defaultTriggerMode ?? 'auto');
                  setCheck(undefined);
                }}>
              <option value="">自由练习 · 不绑定面试包</option>
              {packages.map(p => <option key={p.packageId} value={p.packageId}>{p.name} · v{p.revision}</option>)}
            </select></label>
            <label>本场问答模式<ModeSelect value={triggerMode} disabled={loading || busy}
                change={value => { mode(value); setCheck(undefined); }}/></label>
            <label>截图目标屏<DisplayPicker {...capture} detailed/></label>
            <label className="check"><input type="checkbox" checked={consent}
                disabled={busy || !vision?.configured} onChange={e => allow(e.target.checked)}/>
              本场允许截图外发至视觉模型
            </label>
            <small>{vision?.configured ? new URL(vision.baseUrl).host + ' (' + vision.model + ')' :
              '未配置视觉模型，请前往设置'}</small>
            <p>{llm?.configured ? providers[llm.preset] + ' (' + llm.model + ')' :
              llm ? '未配置生成服务（仅支持转写与检索）' : '生成服务状态待确认'}</p>
            {!packageId && live.length > 0 && <label className="check">
              <input type="checkbox" checked={useAllDocs} disabled={busy || loading}
                  onChange={e => { allowAll(e.target.checked); setCheck(undefined); }}/>
              自由练习允许检索当前知识库资料（共 {live.length} 份）
            </label>}
            <small>{packageId ? '绑定资料 ' + bound + ' 份' : useAllDocuments ?
              '生效资料 ' + live.length + ' 份' : '本次自由练习不检索知识库资料'} · {retrieval(embedding)}</small>
            {selected && !bound && live.length > 0 &&
              <p className="warning">当前岗位包尚未勾选知识库资料，可前往「面试包」页绑定</p>}
            {packageId && !loading && !selected && <p role="alert">岗位包已不可用，请重新选择。</p>}
          </div>
        </article>
      </div>
      <article className="panel boundary"><h2><ShieldCheck/>本场数据边界</h2>
        <p>问题、回答和定稿字幕保存在本机。{audio.plan.length ?
          '开始后将所选音轨实时发送至语音识别服务。' : '开场不采集、不发送音频。'}</p>
        {llm?.configured && <small>生成时问题和命中资料会发往 {llm.baseUrl}。全自动模式会自动发起请求。</small>}
        {audio.provider?.configured && <small>启用转写时音频接收端：{audio.provider.endpoint}</small>}
      </article>
      <article className="panel" aria-live="polite"><h2>预检结果</h2>
        {!online ? <p role="alert">本机服务未连接，暂不能开始面试。</p> : check ? <>
          <p>可用能力：{capabilities(check.capabilities)}</p>
          <p>本场音轨：{audio.plan.map(item => item.source === 'mic' ? '本人麦克风' : '系统声')
              .join('、') || '仅文字'} · {audio.provider?.configured ? 'ASR 已配置' : '语音不可用'}</p>
          <p className={check.blockers.length ? 'danger' : 'success'}>
            阻断项：{check.blockers.join('；') || '无'}</p>
          <p className="warning">警告：{check.warnings.join('；') || '无'}</p>
        </> : <p>运行预检，确认本机服务和场景可用。</p>}
        {error && <p role="alert">{error}</p>}
      </article>
    </div>
    <footer className="row"><small>{audio.plan.length ? audio.plan.length + ' 路音频外发' : '仅文字练习'}</small><div className="spacer"/>
      <button disabled={!online || busy || loading || (!!packageId && !selected) || audio.loading} onClick={() => void run(false)}><CheckCircle2/>运行预检</button>
      <button className="primary" disabled={!online || busy || loading || (!!packageId && !selected) || audio.loading || !check || !!check.blockers.length}
          onClick={() => void run(true)}><Play/>开始面试</button>
    </footer>
  </section>;
}

interface SettingsProps {
  keys: Binding[];
  runtime: RuntimeInfo|null;
  state: WindowState;
  font: number;
  setFont: (font: number) => void;
}

export function Settings({keys, runtime, state, font, setFont}: SettingsProps) {
  return <section className="page scroll"><h1>设置</h1>
    <AsrSettings online={!!runtime}/>
    {runtime && <LlmSettings key={runtime.serviceEpoch}/>}
    <article className="panel"><h2>窗口外观</h2>
      <AppearanceControls/>
      <small>百分比表示背景不透明度，只调整底色，不改变文字清晰度。</small>
    </article>
    <article className="panel"><h2>本机服务 · {runtime ? '已连接' : '未连接'}</h2>
      {runtime ? <>
        <p>协议版本 protocolVersion：{runtime.protocolVersion}</p>
        <p>服务代次 serviceEpoch：{runtime.serviceEpoch}</p>
        <p>能力：{capabilities(runtime.capabilities)}</p>
      </> : <p>请检查 uv 或指定的 Python 环境，退出后重启拾答。</p>}
    </article>
    <article className="panel"><h2>窗口内容保护 · {state.protectionRequested ? '已请求' : '请求失败'}</h2>
      <p>飞书单窗共享、整屏共享、对端画面与录制结果可能不同。请分别实测，不能保证窗口不可见。</p>
    </article>
    <article className="panel"><h2>全局热键</h2>
      {keys.map(key => <div className="row binding" key={key.action}>{key.label}
        <div className="spacer"/><kbd>{key.accelerator.replace('CommandOrControl', 'Ctrl / ⌘')}</kbd>
        <span className={key.registered ? 'success' : 'danger'}>{key.registered ? '已注册' : '冲突或注册失败'}</span>
      </div>)}
      <small>按键不可用时，从系统托盘选择「显示拾答」或「恢复可点」。</small>
    </article>
    <article className="panel"><label>正文字号　<select value={font}
        onChange={event => setFont(Number(event.target.value))}>
      {[13, 15, 17, 19].map(size => <option key={size} value={size}>{size} px</option>)}
    </select></label></article>
  </section>;
}
