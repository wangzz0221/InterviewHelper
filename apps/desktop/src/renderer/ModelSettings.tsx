/** 同一服务的三个用途共用一个密钥输入。历史独立视觉配置必须由用户主动替换。 */
import {useEffect, useId, useRef, useState, type Ref} from 'react';
import {ChevronDown, Image, Languages, MessageSquareText, RefreshCw, type LucideIcon} from 'lucide-react';
import type {LlmPreset, LlmProviderStatus} from '@shida/contracts';
import type {LlmInput} from '../bridge';
import {modelDefaults, presets, providerName} from '../modelPresets';
import {useOperation} from './InterviewFields';
import {SecretKeyInput, type SecretKeyHandle} from './SecretKeyInput';
import {StealthSelect} from './StealthSelect';

type Visual = LlmProviderStatus & {sharedKey?: boolean};

/** 只复制可编辑的公开字段，避免把掩码或共享引用当成密钥回传。 */
function fields({preset, baseUrl, model, translationModel, customName, thinkingMode}: LlmProviderStatus): LlmInput {
  return {preset, baseUrl, model, translationModel, customName, thinkingMode};
}

/** 与服务一起保存。旧配置不含档位时保持关闭，避免切换版本后突然增加等待。 */
function ThinkingControl({draft, update, label = '模型思考'}: {
  draft: LlmInput; update: (next: LlmInput) => void; label?: string;
}) {
  const mode = draft.thinkingMode ?? 'off';
  const enabled = mode !== 'off';
  return <div className="thinking-control">
    <div className="row">
      <label><input type="checkbox" role="switch" checked={enabled}
          onChange={e => update({...draft, thinkingMode: e.target.checked ? 'low' : 'off'})}/> {label}</label>
      {enabled && <div role="group" aria-label={label + '强度'}>
        {([['low', '低'], ['high', '高'], ['max', '最高']] as const).map(([value, title]) =>
          <button type="button" key={value} aria-pressed={mode === value}
              onClick={() => update({...draft, thinkingMode: value})}>{title}</button>)}
      </div>}
    </div>
    <small>{enabled ? '强度越高，等待时间和费用可能增加。' : '关闭可减少首字等待。'}
      适用于支持切换的 DeepSeek 和 Qwen 型号，其他型号沿用服务商默认值。</small>
  </div>;
}

function sameService(draft: LlmInput, saved?: LlmProviderStatus): boolean {
  return !!saved?.configured && draft.preset === saved.preset && draft.baseUrl === saved.baseUrl;
}

/** 每行只负责一个用途。同一份目录可按输入筛选，也能展开浏览所有候选项。 */
function ModelField({label, value, change, fallback, choices, icon: Icon, hint}: {
  label: string; value: string; change: (value: string) => void; fallback?: string; choices: string[];
  icon: LucideIcon; hint: string;
}) {
  const id = useId();
  const [query, search] = useState('');
  const [expanded, expand] = useState(false);
  const [cursor, move] = useState(0);
  const matches = choices.filter(item => item.toLowerCase().includes(query.trim().toLowerCase()));
  if (fallback && !query) matches.unshift('');
  function select(name: string) {
    change(name); expand(false); search(''); move(0);
  }
  function highlight(index: number) {
    move(index);
    document.getElementById(id + '-' + index)?.scrollIntoView?.({block: 'nearest'});
  }
  return <div className="model-role">
    <div className="role-purpose"><Icon size={17}/><div>
      <label htmlFor={id}>{label}</label><small>{hint}</small>
    </div></div>
    <div className="model-field" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) { expand(false); search(''); }
    }}>
      <input id={id} role="combobox" aria-expanded={expanded} aria-controls={id + '-menu'}
          aria-autocomplete="list" aria-activedescendant={expanded && matches.length ? id + '-' + cursor : undefined}
          value={value} placeholder={fallback ?? '选择或输入模型 ID'} autoComplete="off" spellCheck={false}
          onChange={e => {
            change(e.target.value); search(e.target.value); move(0); expand(!!choices.length);
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') { expand(false); search(''); }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (!expanded) { search(''); expand(true); move(0); }
              else if (matches.length) highlight((cursor + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
            }
            if (event.key === 'Enter' && expanded && matches[cursor] !== undefined) {
              event.preventDefault(); select(matches[cursor]);
            }
          }}/>
      {!!choices.length && <button className="model-picker" aria-label={'选择' + label}
          onMouseDown={e => e.preventDefault()} onClick={() => {
            document.getElementById(id)?.focus(); search(''); move(0); expand(!expanded);
          }}><ChevronDown size={16}/></button>}
      {expanded && <div id={id + '-menu'} role="listbox" className="model-options scroll"
          aria-label={label + '列表'}>
        {matches.map((name, index) => <button key={name} id={id + '-' + index} role="option"
            aria-selected={name === value} data-highlight={index === cursor} tabIndex={-1}
            onMouseDown={e => e.preventDefault()} onClick={() => select(name)}>
          {name || fallback}
        </button>)}
        {!matches.length && <small>可直接使用输入的型号</small>}
      </div>}
    </div>
  </div>;
}

/** 地址或服务商变化后必须重新输入密钥，避免把旧输入发送给新服务。 */
function ServiceFields({draft, saved, update, secret, standalone = false, onDraft}: {
  draft: LlmInput; saved?: LlmProviderStatus; update: (next: LlmInput) => void;
  secret: Ref<SecretKeyHandle>; standalone?: boolean; onDraft?: (filled: boolean) => void;
}) {
  return <div className="fields model-service">
    <label>服务商<StealthSelect aria-label="服务商" value={draft.preset}
        onChange={next => update(modelDefaults(next as LlmPreset, standalone))}
        options={Object.entries(presets).map(([id, row]) => ({value: id, label: row.name}))}/></label>
    {draft.preset === 'custom' && <label>服务名称<input value={draft.customName ?? ''}
        placeholder="例如 SiliconFlow" onChange={e => update({...draft,
          customName: Array.from(e.target.value).slice(0, 40).join('') || undefined})}/></label>}
    <label>接口地址<input value={draft.baseUrl} placeholder="https://…/v1"
        onChange={e => update({...draft, baseUrl: e.target.value})}/></label>
    <SecretKeyInput key={draft.preset + ':' + draft.baseUrl} ref={secret} label="API Key" onDraft={onDraft}
        maskedKey={sameService(draft, saved) ? saved?.maskedKey : undefined}/>
  </div>;
}

/** 只有视觉确实使用另一套凭据时才显示第二组输入，不回填共享密钥。 */
function IndependentVision({saved, onSave}: {saved?: Visual; onSave: (next: Visual) => void}) {
  const api = window.shida;
  const key = useRef<SecretKeyHandle>(null);
  const [draft, set] = useState(() => saved?.configured && !saved.sharedKey ?
    fields(saved) : modelDefaults('deepseek', true));
  const {run, busy, message} = useOperation();
  const current = saved?.sharedKey ? undefined : saved;
  return <fieldset className="separate-model" aria-label="独立视觉服务" disabled={busy}>
    <strong>独立视觉服务</strong>
    {current?.configured && <span className="badge">{providerName(current)} · {current.model}</span>}
    {saved?.sharedKey && <small>保存独立服务后才会停止共享。</small>}
    <ServiceFields draft={draft} update={set} saved={current} secret={key} standalone/>
    <label>视觉模型<input value={draft.model} onChange={e => set({...draft, model: e.target.value})}/></label>
    <ThinkingControl draft={draft} update={set} label="视觉模型思考"/>
    <div className="row">
      <button className="primary" onClick={() => void run(async () => {
        const next = await api.saveVisionConfig({...draft, apiKey: key.current?.take()});
        onSave(next); set(fields(next));
        return '视觉模型已保存';
      })}>保存视觉模型</button>
      <button disabled={!sameService(draft, current) || draft.model !== current?.model}
          onClick={() => void run(async () => (await api.probeVision()).message)}>测试视觉</button>
      <button disabled={!!saved?.sharedKey} onClick={() => void run(async () => {
        key.current?.clear(); onSave(await api.clearVisionConfig());
      })}>清除独立视觉配置</button>
    </div>
    {message && <p role="status">{message}</p>}
  </fieldset>;
}

/** 列表请求只在明确点击时使用本次输入或同址的已存凭据，打开页面不访问供应商。 */
export function ModelSettings() {
  const api = window.shida;
  const key = useRef<SecretKeyHandle>(null);
  const {run, busy, message, setMessage} = useOperation();
  const [saved, remember] = useState<LlmProviderStatus>();
  const [vision, rememberVision] = useState<Visual>();
  const [draft, set] = useState(() => modelDefaults('deepseek', false));
  const [visual, choose] = useState('');
  const [independent, separate] = useState(false);
  const [newKey, keyChanged] = useState(false);
  const [catalog, suggest] = useState<string[]>([]);
  function loadVision(next: Visual) {
    rememberVision(next);
    separate(next.configured && !next.sharedKey);
    choose(next.sharedKey ? next.model : '');
  }
  function load(next: LlmProviderStatus) {
    remember(next); set(fields(next)); suggest([]);
  }
  useEffect(() => {
    void run(async () => {
      const [chat, image] = await Promise.allSettled([api.llmStatus(), api.visionStatus()]);
      if (chat.status === 'fulfilled') load(chat.value);
      if (image.status === 'fulfilled') loadVision(image.value);
      else separate(true);
      if (chat.status === 'rejected' || image.status === 'rejected') {
        return '部分配置读取失败，请清除对应配置后重新填写。';
      }
    });
  }, [api]);

  const active = sameService(draft, saved);
  const replacing = vision?.configured && !vision.sharedKey && !independent;
  const preset = presets[draft.preset];
  const choices = catalog.length ? catalog : [...new Set([preset.chat, preset.vision, ...(active ?
    [saved?.model, saved?.translationModel, vision?.sharedKey ? vision.model : ''] : [])]
      .filter((value): value is string => !!value))];
  function changeKey(filled: boolean) {
    keyChanged(filled);
    suggest([]);
    setMessage('');
  }
  function pick(next: LlmInput) {
    set(next); setMessage('');
  }
  async function discover() {
    const apiKey = key.current?.forCatalog();
    if (!apiKey && !active) return '请先填写当前服务的 API Key。';
    const list = await api.listLlmModels(apiKey ? {apiKey, baseUrl: draft.baseUrl} : undefined).catch(() => []);
    suggest(list);
    if (!list.length) return '未读取到模型列表，请核对接口和密钥，或直接输入模型 ID。';
    return '已读取 ' + list.length + ' 个模型，可按名称搜索。';
  }
  const testable = active && !newKey;
  return <article className="panel m3 models" aria-label="模型调用">
    <div className="row model-heading"><h2>模型调用</h2><div className="spacer"/>
      <small className="badge">{saved?.configured ? '已保存 · ' + providerName(saved) : '尚未配置'}</small></div>
    <fieldset disabled={busy} aria-label="问答服务">
      <div className="model-connection">
        <ServiceFields draft={draft} secret={key} saved={saved} onDraft={changeKey} update={next => {
          if (next.preset !== draft.preset || next.baseUrl !== draft.baseUrl) {
            changeKey(false); choose('');
          }
          pick(next);
        }}/>
        <div className="row model-discover">
          <small>{catalog.length ? '已获取 ' + catalog.length + ' 个可选型号' :
            '可直接手填型号，或用当前密钥读取服务商的模型列表。'}</small>
          <div className="spacer"/>
          <button disabled={!draft.baseUrl.trim() || (!active && !newKey)} onClick={() => void run(discover)}>
            <RefreshCw size={14}/>读取模型列表</button>
        </div>
      </div>
      <div className="model-roles">
        <ModelField label="问答模型" icon={MessageSquareText} hint="回答问题、岗位分析和资料解析"
            value={draft.model} choices={choices} change={model => pick({...draft, model})}/>
        <ModelField label="翻译模型（可选）" icon={Languages} hint="实时翻译对方的发言"
            value={draft.translationModel ?? ''} fallback="留空跟随问答模型"
            choices={choices} change={value => pick({...draft, translationModel: value || undefined})}/>
        {!independent && <ModelField label="视觉模型（可选）" icon={Image} hint="截图解题，需支持图片输入"
            value={visual} fallback="留空关闭截图解题" choices={choices}
            change={value => { choose(value); setMessage(''); }}/>}
      </div>
      <ThinkingControl draft={draft} update={pick}/>
      <div className="row model-help">
        <small>{independent ? '问答与翻译共用密钥。' : '以上模型共用同一 API Key。'}</small>
        <div className="spacer"/>
        <label><input type="checkbox" checked={independent} onChange={e => {
          separate(e.target.checked); setMessage('');
        }}/> 视觉使用独立服务</label>
      </div>
      {replacing && <p className="warning">填写视觉型号并保存后，将替换原独立视觉配置。</p>}
      <div className="row model-save">
        <button className="primary" disabled={!draft.model.trim() || !draft.baseUrl.trim() ||
            (replacing && !visual.trim()) || (independent && vision?.sharedKey)}
            onClick={() => void run(async () => {
              const next = await api.saveLlmConfig({...draft, model: draft.model.trim(),
                translationModel: draft.translationModel?.trim() || undefined,
                ...(!independent ? {visionModel: visual.trim()} : {}), apiKey: key.current?.take()});
              load(next);
              if (!independent) loadVision(await api.visionStatus());
              return '模型配置已保存';
            })}>保存</button>
        <button disabled={!testable || draft.model !== saved?.model}
            onClick={() => void run(async () => (await api.probeLlm()).message)}>测试问答</button>
        {!independent && <button disabled={!testable || !vision?.sharedKey || visual !== vision.model}
            onClick={() => void run(async () => (await api.probeVision()).message)}>测试视觉</button>}
        <div className="spacer"/>
        <button className="link" onClick={() => void run(async () => {
          key.current?.clear(); load(await api.clearLlmConfig());
          if (vision?.sharedKey) loadVision(await api.visionStatus());
          return '已清除问答及共用密钥的模型配置';
        })}>{vision?.sharedKey ? '清除共享配置' : '清除'}</button>
      </div>
      {message && <p role="status">{message}</p>}
    </fieldset>
    {independent && <IndependentVision saved={vision} onSave={next => { loadVision(next); setMessage(''); }}/>}
  </article>;
}
