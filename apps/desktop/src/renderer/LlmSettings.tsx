/** 四种服务不共享输入或保存入口。密钥仅在原生密码框内暂存，发出命令时立即清空。 */
import {useEffect, useRef, useState} from 'react';
import type {
  EmbeddingProviderStatus, InterviewPackage, Language, LlmPreset, LlmProviderStatus, PromptLayers,
} from '@shida/contracts';
import type {LlmInput} from '../bridge';
import {SecretKeyInput, type SecretKeyHandle} from './SecretKeyInput';
import {ModelDownload} from './ModelDownload';
import {retrieval, useOperation} from './InterviewFields';

const presets = {
  deepseek: {baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat'},
  qwen: {baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus'},
  custom: {baseUrl: '', model: ''},
};
export const providers = {deepseek: 'DeepSeek', qwen: '通义千问', custom: '自定义 HTTPS'};

/** 显示保存后的配置，同一地址下改模型可沿用本槽密文。 */
function Generation({vision = false}: {vision?: boolean}) {
  const defaults = vision ? {...presets, qwen: {...presets.qwen, model: 'qwen2.5-vl-72b-instruct'}} : presets;
  const api = window.shida;
  const key = useRef<SecretKeyHandle>(null);
  const {run, busy, message} = useOperation();
  const [status, setStatus] = useState<LlmProviderStatus>();
  const [draft, set] = useState<LlmInput>(vision ?
    {preset: 'qwen', ...defaults.qwen} : {preset: 'deepseek', ...defaults.deepseek});
  function load(next: LlmProviderStatus) {
    setStatus(next);
    const {preset, baseUrl, model, translationModel} = next;
    set({preset, baseUrl, model, translationModel});
  }
  useEffect(() => { void run(async () => load(await (vision ? api.visionStatus() : api.llmStatus()))); }, [api, vision]);
  return <article className="panel m3"><h2>{vision ? '视觉模型 · 截图解题' : '回答生成服务'}</h2>
    {vision && <p>独立密钥。探测只发送 1×1 合成图，修改地址或模型后需重新授权。</p>}
    <small>{status?.configured ? providers[status.preset] + ' · ' + status.model + ' ' + status.maskedKey :
      vision ? '未配置视觉模型' : '未配置生成服务（仅支持转写与检索）'}</small>
    <fieldset disabled={busy}>
      <div className="fields">
        <label>{vision ? '视觉服务预设' : '生成服务预设'}<select value={draft.preset} onChange={e => {
          const preset = e.target.value as LlmPreset;
          set({preset, ...defaults[preset]});
        }}>{Object.entries(providers).map(([id, name]) => <option value={id} key={id}>{vision && id !== 'custom' ? name + ' 视觉' : name}</option>)}</select></label>
        <label>{vision ? '视觉 Base URL' : '生成 Base URL'}<input value={draft.baseUrl} onChange={e => {
          set({...draft, baseUrl: e.target.value});
        }}/></label>
        <label>{vision ? '视觉模型 ID' : '主模型 ID'}<input value={draft.model} onChange={e => set({...draft, model: e.target.value})}/></label>
        {!vision && <label>翻译模型 ID（可选）<input value={draft.translationModel ?? ''}
            onChange={e => set({...draft, translationModel: e.target.value || undefined})}/></label>}
        <SecretKeyInput key={draft.preset + ':' + draft.baseUrl} ref={key} label={vision ? '视觉 API Key' : '回答生成 API Key'}
            maskedKey={status?.configured && draft.baseUrl === status.baseUrl &&
              draft.preset === status.preset ? status.maskedKey : undefined}/>
      </div>
      <div className="row">
        <button className="primary" onClick={() => void run(async () => {
          const input = {...draft, apiKey: key.current?.take()};
          load(await (vision ? api.saveVisionConfig(input) : api.saveLlmConfig(input)));
          return vision ? '视觉模型已保存' : '回答服务已保存';
        })}>{vision ? '保存视觉模型' : '保存回答服务'}</button>
        <button disabled={!status?.configured} onClick={() => void run(async () =>
          (await (vision ? api.probeVision() : api.probeLlm())).message)}>
          {vision ? '测试视觉连通性' : '测试连通性'}</button>
        <button onClick={() => void run(async () => {
          key.current?.clear(); load(await (vision ? api.clearVisionConfig() : api.clearLlmConfig()));
          return vision ? '已清除视觉模型凭据' : '已清除回答服务凭据';
        })}>{vision ? '清除视觉密钥' : '清除回答密钥'}</button>
      </div>
    </fieldset>
    {message && <p role="status">{message}</p>}
  </article>;
}

/** 目录选择由主进程完成，不显示绝对路径，不提供任意路径输入框。 */
function Vectors() {
  const api = window.shida;
  const key = useRef<SecretKeyHandle>(null);
  const {run, busy, message} = useOperation();
  const [status, setStatus] = useState<EmbeddingProviderStatus>();
  const [cloud, choose] = useState(false);
  const [baseUrl, address] = useState('');
  const [model, setModel] = useState('');
  const [dimension, size] = useState('');
  function load(next: EmbeddingProviderStatus) {
    setStatus(next); choose(next.mode === 'cloud');
    address(next.cloudEndpoint); setModel(next.cloudModel); size('');
  }
  useEffect(() => { void run(async () => load(await api.embeddingStatus())); }, [api]);
  return <article className="panel m3"><h2>向量检索模型（本地优先）</h2>
    <small>{retrieval(status)} {status?.maskedKey}</small>
    <fieldset disabled={busy}>
      <label>向量服务<select value={cloud ? 'cloud' : 'local'} onChange={e => {
        choose(e.target.value === 'cloud');
      }}><option value="local">本地 ONNX BGE</option><option value="cloud">云端向量</option></select></label>
      {cloud ? <>
        <div className="fields">
          <label>向量 Base URL<input value={baseUrl} onChange={e => { address(e.target.value); }}/></label>
          <label>向量模型 ID<input value={model} onChange={e => setModel(e.target.value)}/></label>
          <label>向量维度（可选）<input type="number" min="1" max="65536" value={dimension}
              onChange={e => size(e.target.value)}/></label>
          <SecretKeyInput key={baseUrl} ref={key} label="云端向量 API Key"
              maskedKey={status?.cloudConfigured && status.cloudEndpoint === baseUrl ? status.maskedKey : undefined}/>
        </div>
        <small>密钥独立保存。请在知识库逐篇授权，再预览清单、确认外发并重建索引。</small>
      </> : <>
        <p>当前目录：{status?.localModelDir || '默认目录'} · {status?.localModelReady ? '模型就绪' : '模型未就绪'}</p>
        <p>将 model.onnx + tokenizer.json 离线放到 %LOCALAPPDATA%\Shida\models\bge-small-zh-v1.5 或选择本机目录。</p>
        {status?.mode === 'local' && !status.localModelReady &&
          <small>当前仅使用内置全文检索，不发起任何云请求</small>}
        <button onClick={() => void run(async () => {
          const next = await api.pickLocalDir();
          if (next) { load(next); return '已保存所选本地目录'; }
        })}>选择本地模型目录</button>
        {status?.mode === 'local' && <ModelDownload ready={status.localModelReady} refresh={setStatus}/>}
        {status?.mode === 'cloud' && <small>保存本地模式或选择目录将移除云端向量凭据。</small>}
      </>}
      <div className="row">
        <button className="primary" onClick={() => void run(async () => {
          load(await api.saveEmbeddingConfig(cloud ? {mode: 'cloud', baseUrl, model,
            dimension: dimension ? Number(dimension) : undefined, apiKey: key.current?.take()} : {mode: 'local'}));
          return '向量配置已保存';
        })}>保存向量配置</button>
        <button onClick={() => void run(async () => {
          key.current?.clear(); load(await api.clearEmbeddingConfig()); return '已恢复本地默认目录';
        })}>清除向量配置</button>
      </div>
    </fieldset>
    {message && <p role="status">{message}</p>}
  </article>;
}

/** 偏好和临时预览分开，只有持久层传给保存接口；旧预览不得覆盖后来的选择。 */
function Preferences() {
  const api = window.shida;
  const [layers, set] = useState<PromptLayers>();
  const [packages, list] = useState<InterviewPackage[]>([]);
  const [packageId, select] = useState('');
  const [oneShotInstruction, once] = useState('');
  const [preview, show] = useState('');
  const {run, busy, message} = useOperation();
  useEffect(() => {
    void run(async () => { set(await api.getPrompts()); list(await api.listPackages()); });
  }, [api]);
  useEffect(() => {
    if (!layers) return;
    let live = true;
    const timer = setTimeout(() => {
      void api.previewPrompts({layers, packageId: packageId || undefined, oneShotInstruction})
          .then(value => { if (live) show(value.effective); })
          .catch(() => { if (live) show('预览不可用'); });
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [api, layers, packageId, oneShotInstruction]);
  return <article className="panel m3"><h2>四级提示词偏好</h2>
    {layers && <fieldset disabled={busy}>
      <div className="fields">
        <label>全局偏好<textarea value={layers.globalPref} onChange={e => set({...layers, globalPref: e.target.value})}/></label>
        <label>场景模板<textarea value={layers.scenarioTemplate}
            onChange={e => set({...layers, scenarioTemplate: e.target.value})}/></label>
        <label>默认输出语言<select value={layers.outputLanguage}
            onChange={e => set({...layers, outputLanguage: e.target.value as Language})}>
          <option value="zh-CN">中文</option><option value="en-US">英文</option></select></label>
        <label className="check"><input type="checkbox" checked={layers.shortSummaryFirst}
            onChange={e => set({...layers, shortSummaryFirst: e.target.checked})}/>先给口语化短答结论</label>
      </div>
      <button className="primary" onClick={() => void run(async () => {
        set(await api.savePrompts(layers)); return '提示词偏好已保存';
      })}>保存提示词偏好</button>
      <div className="inset"><strong>四层合并预览 · 以下选择不保存</strong>
        <div className="row"><select aria-label="预览岗位包" value={packageId} onChange={e => select(e.target.value)}>
          <option value="">无岗位提示词</option>
          {packages.map(p => <option key={p.packageId} value={p.packageId}>{p.name}</option>)}
        </select>
          <input aria-label="预览单次要求" value={oneShotInstruction} onChange={e => once(e.target.value)}
              placeholder="单次要求，例如用英文回答"/></div>
        <p>{preview}</p></div>
    </fieldset>}
    {message && <p role="status">{message}</p>}
  </article>;
}

/** 配置读取故障按卡片隔离，不因单个凭据损坏而禁用其他服务。 */
export function LlmSettings() {
  return <><Generation/><Generation vision/><Vectors/><Preferences/></>;
}
