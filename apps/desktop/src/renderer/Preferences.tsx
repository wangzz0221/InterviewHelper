/** 回答偏好极简面板：仅保留单一提示词输入框，保存时自动关闭隐藏的短答结论与旧场景模板。 */
import {useEffect, useState} from 'react';
import type {PromptLayers} from '@shida/contracts';
import {useOperation} from './InterviewFields';

/** 按每分钟约 240 个非空白字符估算，仅作阅读参考。 */
export function GlobalIntro() {
  const [saved, store] = useState<string>();
  const [text, edit] = useState('');
  const {run, busy, message, setMessage} = useOperation();
  useEffect(() => {
    void run(async () => {
      const {selfIntro} = await window.shida.getGlobalSelfIntro();
      store(selfIntro);
      edit(selfIntro);
    });
  }, []);
  const count = Array.from(text.replace(/\s/g, '')).length;
  return <article className="panel m3 preferences" aria-label="全局自我介绍">
    <h2>全局自我介绍</h2>
    <small>本场面试包有专属稿时优先使用专属稿。支持 Markdown。</small>
    <fieldset disabled={busy || saved === undefined}>
      <textarea rows={5} aria-label="自我介绍正文" value={text}
          onChange={event => { edit(event.target.value); setMessage(''); }}/>
      <div className="row preference-actions">
        <button className="primary" disabled={saved === text} onClick={() => void run(async () => {
          const {selfIntro} = await window.shida.saveGlobalSelfIntro(text);
          store(selfIntro);
          edit(selfIntro);
          return '自我介绍已保存';
        })}>保存</button>
        <button disabled={saved === text} onClick={() => { edit(saved ?? ''); setMessage(''); }}>还原修改</button>
        <small role="status">{message}</small><div className="spacer"/>
        <small>{count} 字 · 约 {Math.ceil(count / 24) / 10} 分钟</small>
      </div>
    </fieldset>
  </article>;
}

export function Preferences() {
  const api = window.shida;
  const [text, setText] = useState('');
  const [saved, setSaved] = useState<PromptLayers>();
  const {run, busy, message, setMessage} = useOperation();

  useEffect(() => {
    void run(async () => {
      const value = await api.getPrompts();
      setSaved(value);
      setText(value.globalPref);
    });
  }, [api]);

  const dirty = saved !== undefined && (
    text !== saved.globalPref ||
    saved.shortSummaryFirst ||
    Boolean(saved.scenarioTemplate) ||
    saved.outputLanguage !== 'zh-CN'
  );
  const textChanged = saved !== undefined && text !== saved.globalPref;

  return <article className="panel m3 preferences" aria-label="回答偏好">
    <h2>回答偏好</h2>
    {saved && <fieldset disabled={busy}>
      <div className="pref-defaults">
        <small><strong>系统默认规则（留空即生效）</strong></small>
        <ul>
          <li>默认中文作答</li>
          {saved.shortSummaryFirst && <li>先给 80–160 字口语化短答结论再展开</li>}
          <li>严格基于已授权履历与证据，不虚构经历与实测数字，结合本场领域术语容错</li>
        </ul>
      </div>
      <textarea
        aria-label="全局偏好"
        rows={3}
        placeholder="补充额外要求，会叠加或覆盖默认表达（例如：用英文回答、控制在 200 字以内、直接给要点）"
        value={text}
        onChange={event => {
          setText(event.target.value);
          setMessage('');
        }}
      />
      <div className="row preference-actions">
        <button className="primary" disabled={!dirty} onClick={() => void run(async () => {
          const stored = await api.savePrompts({
            globalPref: text,
            scenarioTemplate: '',
            outputLanguage: 'zh-CN',
            shortSummaryFirst: false,
          });
          setSaved(stored);
          setText(stored.globalPref);
          return '回答偏好已保存';
        })}>保存</button>
        <button disabled={!textChanged} onClick={() => {
          setText(saved.globalPref);
          setMessage('');
        }}>还原修改</button>
        <small role="status">{message || (textChanged ? '有未保存的修改' : '')}</small>
      </div>
    </fieldset>}
    {!saved && message && <p role="alert">{message}</p>}
  </article>;
}
