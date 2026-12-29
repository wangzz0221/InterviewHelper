/** 生成模型统一配置，向量检索保留独立的授权与密钥。 */
import {useEffect, useRef, useState} from 'react';
import type {EmbeddingProviderStatus} from '@shida/contracts';
import {ModelSettings} from './ModelSettings';
import {SecretKeyInput, type SecretKeyHandle} from './SecretKeyInput';
import {ModelDownload} from './ModelDownload';
import {Preferences} from './Preferences';
import {retrieval, useOperation} from './InterviewFields';
import {StealthSelect} from './StealthSelect';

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
  const directoryButton = <button onClick={() => void run(async () => {
    const next = await api.pickLocalDir();
    if (next) { load(next); return '已保存所选本地目录'; }
  })}>选择本地模型目录</button>;
  return <article className="panel m3" aria-label="向量检索"><h2>向量检索</h2>
    <small>{retrieval(status)} {status?.maskedKey}</small>
    <fieldset disabled={busy}>
      <label>向量服务<StealthSelect aria-label="向量服务" value={cloud ? 'cloud' : 'local'}
          onChange={next => choose(next === 'cloud')}
          options={[{value: 'local', label: '本地 ONNX BGE'}, {value: 'cloud', label: '云端向量'}]}/></label>
      {cloud ? <>
        <div className="fields">
          <label>接口地址<input value={baseUrl} onChange={e => { address(e.target.value); }}/></label>
          <label>模型<input value={model} onChange={e => setModel(e.target.value)}/></label>
          <label>向量维度（可选）<input type="number" min="1" max="65536" value={dimension}
              onChange={e => size(e.target.value)}/></label>
          <SecretKeyInput key={baseUrl} ref={key} label="API Key"
              maskedKey={status?.cloudConfigured && status.cloudEndpoint === baseUrl ? status.maskedKey : undefined}/>
        </div>
        <small>在知识库授权资料后重建索引。</small>
      </> : <>
        <p>当前目录：{status?.localModelDir || '默认目录'} · {status?.localModelReady ? '模型就绪' : '模型未就绪'}</p>
        {status?.mode === 'local' ?
          <ModelDownload ready={status.localModelReady} refresh={setStatus}>{directoryButton}</ModelDownload> :
          directoryButton}
        {status?.mode === 'cloud' && <small>保存本地模式或选择目录将移除云端向量凭据。</small>}
      </>}
      <div className="row">
        <button className="primary" onClick={() => void run(async () => {
          load(await api.saveEmbeddingConfig(cloud ? {mode: 'cloud', baseUrl, model,
            dimension: dimension ? Number(dimension) : undefined, apiKey: key.current?.take()} : {mode: 'local'}));
          return '向量配置已保存';
        })}>保存</button>
        <button onClick={() => void run(async () => {
          key.current?.clear(); load(await api.clearEmbeddingConfig()); return '已恢复本地默认目录';
        })}>清除</button>
      </div>
    </fieldset>
    {message && <p role="status">{message}</p>}
  </article>;
}

/** 配置读取故障按卡片隔离，不因单个凭据损坏而禁用其他服务。 */
export function LlmSettings() {
  return <><ModelSettings/><Preferences/><Vectors/></>;
}
