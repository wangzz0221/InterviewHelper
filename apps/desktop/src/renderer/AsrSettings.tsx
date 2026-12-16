/** 凭据只在密码框中短暂停留。状态与错误提示均不接受原始请求体或异常文本。 */
import type {AsrProviderStatus} from '@shida/contracts';
import {useEffect, useRef, useState} from 'react';
import {SecretKeyInput, type SecretKeyHandle} from './SecretKeyInput';
import {ASR_DEFAULTS} from '../bridge';

const messages = {
  ASR_CONFLICT: '请先停止音轨再更换语音配置（409）。',
  ASR_STORAGE_UNAVAILABLE: '系统安全存储不可用，已拒绝明文保存。请检查 Windows 用户环境。',
  ASR_STORAGE_FAILED: '无法读写加密凭据，请检查本机安全存储或清除后重新配置。',
  ASR_KEY_REQUIRED: '首次配置或更换端点时，请重新输入 X-Api-Key。',
  ASR_INVALID: '语音配置无效，请检查密钥、端点、模型和静音断句阈值。',
  ASR_SYNC_FAILED: '语音配置未能同步到本机服务，请重新保存。',
};

export function asrMessage(error: unknown): string {
  const message = error && typeof error === 'object' && 'message' in error &&
      typeof error.message === 'string' ? error.message : '';
  return Object.entries(messages).find(([code]) => message.includes(code))?.[1] ??
      '语音服务暂不可用，请检查本机服务。';
}

export function AsrSettings({online}: {online: boolean}) {
  const key = useRef<SecretKeyHandle>(null);
  const [status, setStatus] = useState<AsrProviderStatus>();
  const [endpoint, setEndpoint] = useState(ASR_DEFAULTS.endpoint);
  const [model, setModel] = useState(ASR_DEFAULTS.model);
  const [silenceDurationMs, setSilenceDurationMs] = useState(ASR_DEFAULTS.silenceDurationMs);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  function display(value: AsrProviderStatus) {
    setStatus(value);
    setEndpoint(value.endpoint);
    setModel(value.model);
    setSilenceDurationMs(value.silenceDurationMs);
  }

  useEffect(() => {
    let valid = true;
    setStatus(undefined);
    setNotice('');
    setError('');
    if (!online) return;
    setBusy(true);
    void window.shida.asrStatus().then(value => {
      if (valid) display(value);
    }).catch(error => {
      if (valid) setError(asrMessage(error));
    }).finally(() => { if (valid) setBusy(false); });
    return () => { valid = false; };
  }, [online]);

  /** 仅探测 Core 当前保存的配置，不提交未保存的草稿或开启音轨。 */
  async function probe() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await window.shida.probeAsr();
      if (result.ok) setNotice(result.message);
      else setError(result.message);
    } catch {
      setError('语音服务探测失败，请检查本机服务和网络。');
    } finally {
      setBusy(false);
    }
  }

  async function update(clear: boolean) {
    if (!key.current || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      // 非受控输入：交给白名单 IPC 后立即擦除，包括校验失败的情况。
      if (clear) key.current.clear();
      const request = clear ? window.shida.clearAsrConfig() : window.shida.saveAsrConfig({
        apiKey: key.current.take(),
        endpoint: endpoint.trim() || ASR_DEFAULTS.endpoint,
        model: model.trim() || ASR_DEFAULTS.model,
        silenceDurationMs,
      });
      display(await request);
      setNotice(clear ? '凭据已清除。' : '已加密保存，实际鉴权结果以音轨连接为准。');
    } catch (reason) {
      setError(asrMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return <article className="panel asr-settings">
    <div className="row"><h2>语音识别（豆包 Realtime ASR 2.0）</h2>
      <span className="badge">{status?.configured ? '已配置 ' + (status.maskedKey ?? '****') :
        status ? '未配置' : '状态未知'}</span></div>
    <SecretKeyInput key={endpoint} label="X-Api-Key" ref={key} disabled={!online || busy}
        maskedKey={status?.configured && status.endpoint === endpoint ? status.maskedKey : undefined}/>
    <label>端点<input value={endpoint} disabled={busy} spellCheck={false}
        onChange={event => setEndpoint(event.target.value)}/></label>
    <label>模型<input value={model} disabled={busy} spellCheck={false}
        onChange={event => setModel(event.target.value)}/></label>
    <div className="asr-silence">
      <label htmlFor="asr-silence-ms">静音断句阈值</label>
      <input id="asr-silence-ms" type="range" min={250} max={1200} step={50}
          aria-describedby="asr-silence-hint" aria-valuetext={silenceDurationMs + ' 毫秒'}
          value={silenceDurationMs} disabled={!online || busy}
          onChange={event => setSilenceDurationMs(event.currentTarget.valueAsNumber)}/>
      <span>{silenceDurationMs} ms</span>
      <small id="asr-silence-hint">越小切句越快，越大越不易打断思考停顿。</small>
    </div>
    <small>密钥由系统安全存储加密。仅使用可信端点，更换端点需重新输入密钥。</small>
    <div className="row">
      <button className="primary" disabled={!online || busy} onClick={() => void update(false)}>保存配置</button>
      <button disabled={!online || busy || !status?.configured} onClick={() => void probe()}>测试连通性</button>
      <button disabled={!online || busy} onClick={() => void update(true)}>清除凭据</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </article>;
}
