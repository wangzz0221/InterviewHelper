/** 准备页只预选本场可用音轨，预检不打开设备，开始面试后才采集。 */
import type {AsrProviderStatus, AudioDevice, TrackSource} from '@shida/contracts';
import {useEffect, useState} from 'react';
import type {AudioDevices} from '../bridge';
import {asrMessage} from './AsrSettings';
import {StealthSelect} from './StealthSelect';

export interface TrackChoice {source: TrackSource; deviceId: string;}
const sources = ['system', 'mic'] as const;
const labels = {system: '系统声回环', mic: '本人转写（麦克风）'};
const kind = {system: 'loopback', mic: 'input'};

function defaultId(devices: AudioDevice[], source: TrackSource): string {
  const list = devices.filter(device => device.kind === kind[source]);
  return (list.find(device => device.isDefault) ?? list[0])?.deviceId ?? '';
}

export function useAudioSetup(online: boolean) {
  const [devices, setDevices] = useState<AudioDevices>({devices: []});
  const [provider, setProvider] = useState<AsrProviderStatus>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState({system: '', mic: ''});
  // 每轨独立等待首次可用。明确关闭后保留 false，刷新不能当作首次初始化。
  const [choices, setChoices] = useState<Partial<Record<TrackSource, boolean>>>({});
  const enabled = {system: choices.system ?? false, mic: choices.mic ?? false};

  async function refresh() {
    setLoading(true);
    const [hardware, config] = await Promise.allSettled([
      window.shida.audioDevices(), window.shida.asrStatus(),
    ]);
    const result: AudioDevices = hardware.status === 'fulfilled' ? hardware.value :
        {devices: [], message: '设备枚举失败，可继续纯文字练习。'};
    const status = config.status === 'fulfilled' ? config.value : undefined;
    setError(config.status === 'rejected' ? asrMessage(config.reason) : '');
    setDevices(result);
    setProvider(status);
    setLoading(false);
    const next = {...choices};
    const ids = {...selected};
    for (const source of sources) {
      const fallback = defaultId(result.devices, source);
      if (choices[source] === undefined) {
        if (status?.configured && fallback) next[source] = true;
      } else if (choices[source]) {
        // 已选设备消失或接收端改变时关闭该轨，后续刷新也不能擅自改用其他输入。
        const previous = devices.devices.find(device => device.deviceId === selected[source]);
        next[source] = !!status?.configured && provider?.endpoint === status.endpoint &&
            result.devices.some(device => device.deviceId === selected[source] &&
                device.kind === kind[source] && device.name === previous?.name);
        if (next[source]) continue;
      }
      ids[source] = source === 'system' || next[source] ? fallback : '';
    }
    setChoices(next);
    setSelected(ids);
    // 预检期间才首次出现的音轨也需用户看过新计划后再确认。
    return sources.every(source => !!next[source] === enabled[source]);
  }

  useEffect(() => {
    if (online) void refresh();
  }, [online]);

  function toggle(source: TrackSource, checked: boolean) {
    setChoices({...choices, [source]: checked});
    if (source === 'mic') setSelected({...selected, mic: checked ? defaultId(devices.devices, 'mic') : ''});
  }

  const plan: TrackChoice[] = [];
  for (const source of sources) {
    if (enabled[source] && provider?.configured && selected[source]) {
      plan.push({source, deviceId: selected[source]});
    }
  }
  return {devices, provider, error, loading, selected, enabled, refresh, toggle, setSelected, plan};
}

interface Props {
  audio: ReturnType<typeof useAudioSetup>;
  busy: boolean;
  invalidate: () => void;
  settings: () => void;
}

export function AudioSetup({audio, busy, invalidate, settings}: Props) {
  const {provider, devices, selected, enabled, loading} = audio;
  return <article className="panel audio-setup">
    <div className="row"><h2>设备与语音</h2><div className="spacer"/>
      <button disabled={busy || loading} onClick={() => {
        invalidate();
        void audio.refresh();
      }}>刷新设备</button>
    </div>
    {loading ? <small>正在检查设备和凭据…</small> : provider?.configured ?
      <small className="success">豆包 ASR 已配置 {provider.maskedKey}</small> :
      <div><small>{audio.error || '未配置语音识别，仍可纯文字练习。'}</small>
        <button className="link" disabled={busy} onClick={settings}>去设置配置</button></div>}
    {sources.map(source => {
      const list = devices.devices.filter(device => device.kind === kind[source]);
      return <div className="device" key={source}>
        <label><input type="checkbox" checked={enabled[source]}
            disabled={busy || loading || !provider?.configured || !list.length}
            onChange={event => {
              invalidate();
              audio.toggle(source, event.target.checked);
            }}/>{labels[source]}</label>
        <StealthSelect aria-label={source === 'system' ? '系统声设备' : '麦克风设备'}
            disabled={busy || loading || !enabled[source]} value={selected[source]}
            onChange={next => {
              invalidate();
              audio.setSelected({...selected, [source]: next});
            }}
            options={[
              ...(!selected[source] ? [{value: '', label: list.length ? '未开启' : '暂无可用设备'}] : []),
              ...list.map(item => ({
                value: item.deviceId,
                label: item.name + (item.isDefault ? '（默认）' : ''),
              })),
            ]}/>
      </div>;
    })}
    {devices.message && <p className="warning">{devices.message}</p>}
  </article>;
}
