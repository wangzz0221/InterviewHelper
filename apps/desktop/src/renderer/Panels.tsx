/** 预检只陈述本场已实现的能力，不把占位轨道或保护请求描述成可用保障。 */
import {LlmSettings} from './LlmSettings';
import {providerName} from '../modelPresets';
import {DisplayPicker, useCapture} from './CaptureBar';
import {ModeSelect, retrieval} from './InterviewFields';
import type {InterviewPackage, EmbeddingProviderStatus, LlmProviderStatus, TriggerMode} from '@shida/contracts';
import type {Preflight, RuntimeInfo, Snapshot} from '@shida/contracts';
import {CheckCircle2, Play, ShieldCheck} from 'lucide-react';
import {useEffect, useState} from 'react';
import {CAPTURE_SHORTCUTS, type Binding, type WindowState} from '../bridge';
import {AppearanceControls} from './Appearance';
import {AsrSettings} from './AsrSettings';
import {AudioSetup, useAudioSetup, type TrackChoice} from './AudioSetup';
import {StealthSelect} from './StealthSelect';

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
  const [llm, service] = useState<LlmProviderStatus>();
  const [embedding, index] = useState<EmbeddingProviderStatus>();
  const [live, versions] = useState<string[]>([]);
  // 无资料练习保持空范围，读取到知识库列表不能视作用户同意使用全部资料。
  const [useAllDocs, allowAll] = useState(false);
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
        onStart(receipt.result, audio.plan);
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
        <label>场景 <StealthSelect aria-label="场景" value={scenario} disabled={busy} onChange={next => {
          setScenario(next);
          setCheck(undefined);
        }} options={[{value: 'general', label: '通用面试'}]}/></label>
      </div>
      <div className="pair">
        <AudioSetup audio={audio} busy={busy || !online} settings={settings}
            invalidate={() => setCheck(undefined)}/>
        <article className="panel"><h2>回答与资料</h2>
          <div className="m3">
            <label>岗位面试包<StealthSelect aria-label="岗位面试包" value={packageId} disabled={loading || busy}
                onChange={next => {
                  select(next);
                  mode(packages.find(p => p.packageId === next)?.defaultTriggerMode ?? 'auto');
                  setCheck(undefined);
                }}
                options={[
                  {value: '', label: '自由练习 · 不绑定面试包'},
                  ...packages.map(p => ({value: p.packageId, label: p.name + ' · v' + p.revision})),
                ]}/></label>
            <label>本场问答模式<ModeSelect value={triggerMode} disabled={loading || busy}
                change={value => { mode(value); setCheck(undefined); }}/></label>
            <label>截图目标屏<DisplayPicker {...capture} detailed/></label>
            <small>{vision?.configured ? '视觉模型：' + providerName(vision) + ' · ' + vision.model :
              '未配置视觉模型'}</small>
            <p>{llm?.configured ? '回答模型：' + providerName(llm) + ' · ' + llm.model :
              llm ? '未配置回答模型' : '回答模型状态待确认'}</p>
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
      <div className="preflight-strip">
        <div className="scope-line">
          <strong><ShieldCheck/>本场数据边界</strong>
          <span>字幕与问答保存在本机。{audio.plan.length ?
            '所选音轨发送至语音识别服务。' : '开场不采集、不发送音频。'}</span>
          {(llm?.configured || vision?.configured || audio.provider?.configured) &&
            <span className="destinations">
              {llm?.configured && <span>问题与相关资料 → {new URL(llm.baseUrl).host}</span>}
              {vision?.configured && <span>主动截图 → {new URL(vision.baseUrl).host}（隐藏后截图快捷键仍可用）</span>}
              {audio.provider?.configured && <span>转写音频 → {new URL(audio.provider.endpoint).host}</span>}
            </span>}
        </div>
        <div className="check-line" aria-live="polite">
          <strong><CheckCircle2/>预检结果</strong>
          {!online ? <span role="alert">本机服务未连接，暂不能开始面试。</span> : check ? <>
            <span className={check.blockers.length ? 'danger' : 'success'}>
              阻断项：{check.blockers.join('、') || '无'}</span>
            {!!check.warnings.length && <span className="warning">警告：{check.warnings.join('、')}</span>}
            <details><summary>查看能力与音轨</summary>
              <p>可用能力：{capabilities(check.capabilities)}</p>
              <p>本场音轨：{audio.plan.map(item => item.source === 'mic' ? '本人麦克风' : '系统声')
                  .join('、') || '仅文字'} · {audio.provider?.configured ? 'ASR 已配置' : '语音不可用'}</p>
            </details>
          </> : <span>开始前请先运行预检。</span>}
          {error && <span role="alert">{error}</span>}
        </div>
      </div>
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
      <small>透明度只影响背景。</small>
    </article>
    <article className="panel"><h2>本机服务：{runtime ? '已连接（v' + runtime.protocolVersion + '）' : '未连接'}</h2>
      {!runtime && <p>请重启拾答。</p>}
    </article>
    <article className="panel"><h2>共享与录屏保护</h2>
      <p>{state.protectionRequested ?
        '已请求 Windows 在共享和录屏时隐藏拾答。本机仍可见，部分软件仍可能录到窗口。' :
        '未能请求 Windows 隐藏拾答，共享和录屏时可能包含窗口。'}共享前请先检查预览。</p>
    </article>
    <article className="panel"><h2>全局热键</h2>
      {keys.map(key => <div className="row binding" key={key.action}>{key.label}
        <div className="spacer"/><kbd>{key.accelerator.replace('CommandOrControl', 'Ctrl / ⌘')}</kbd>
        <span className={key.registered ? 'success' : 'danger'}>{key.registered ? '已注册' : '冲突或注册失败'}</span>
      </div>)}
      <small>热键失效时，可从系统托盘恢复窗口。</small>
      <details className="inset">
        <summary>面试中的截图快捷键</summary>
        <p>隐藏拾答后仍可主动截图，框选时只显示选区。单张直接发送，连拍后按发送键一起提交。</p>
        {CAPTURE_SHORTCUTS.map(([suffix, action, label]) => <div className="row binding" key={action}>
          {label}<div className="spacer"/><kbd>Ctrl + Shift + {suffix}</kbd>
        </div>)}
      </details>
    </article>
    <article className="panel"><label>正文字号　<StealthSelect aria-label="正文字号" value={String(font)}
        onChange={next => setFont(Number(next))}
        options={[13, 15, 17, 19].map(size => ({value: String(size), label: size + ' px'}))}/></label></article>
  </section>;
}
