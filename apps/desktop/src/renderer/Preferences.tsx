/** 回答偏好面板：支持切换语言、短答开关、编辑系统默认回答规则与补充额外要求。 */
import {useEffect, useState} from 'react';
import type {Language, PromptLayers} from '@shida/contracts';
import type {AnswerRules} from '../bridge';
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
  const [outputLanguage, setOutputLanguage] = useState<Language>('zh-CN');
  const [shortSummaryFirst, setShortSummaryFirst] = useState(true);
  const [saved, setSaved] = useState<PromptLayers>();
  const [rules, setRules] = useState('');
  const [rulesState, setRulesState] = useState<AnswerRules>();
  const {run, busy, message, setMessage} = useOperation();

  useEffect(() => {
    void run(async () => {
      const [value, defaults] = await Promise.all([api.getPrompts(), api.getAnswerRules()]);
      setSaved(value);
      setText(value.globalPref);
      setOutputLanguage(value.outputLanguage);
      setShortSummaryFirst(value.shortSummaryFirst);
      setRulesState(defaults);
      setRules(defaults.rules);
    });
  }, [api]);

  const promptsDirty = saved !== undefined && (
    text !== saved.globalPref ||
    outputLanguage !== saved.outputLanguage ||
    shortSummaryFirst !== saved.shortSummaryFirst ||
    Boolean(saved.scenarioTemplate)
  );
  const rulesDirty = rulesState !== undefined && rules !== rulesState.rules;
  const dirty = promptsDirty || rulesDirty;
  const loaded = saved !== undefined && rulesState !== undefined;

  return <article className="panel m3 preferences" aria-label="回答偏好">
    <h2>回答偏好</h2>
    {loaded && <fieldset disabled={busy}>
      <div className="row pref-toggles">
        <div className="segments" role="group" aria-label="默认输出语言">
          {([['zh-CN', '中文作答'], ['en-US', '英文作答']] as const).map(([value, label]) =>
            <button key={value} type="button" aria-pressed={outputLanguage === value}
                onClick={() => { setOutputLanguage(value); setMessage(''); }}>{label}</button>)}
        </div>
        <label className="check">
          <input type="checkbox" checked={shortSummaryFirst}
              onChange={event => { setShortSummaryFirst(event.target.checked); setMessage(''); }}/>
          先给 80–160 字口语化短答结论
        </label>
      </div>
      <details className="pref-rules">
        <summary>系统默认规则（{rulesDirty ? '已修改待保存' : rulesState.isDefault ? '默认生效' : '已自定义'} · 点击修改）</summary>
        <textarea aria-label="系统默认规则" rows={4} maxLength={4000} value={rules}
            onChange={event => { setRules(event.target.value); setMessage(''); }}/>
        <div className="row pref-rules-actions">
          <small>防提示词注入与资料权限边界由系统固定保留</small>
          <div className="spacer"/>
          <button type="button" disabled={rulesState.isDefault && !rulesDirty}
              onClick={() => void run(async () => {
                const reset = await api.saveAnswerRules({reset: true});
                setRulesState(reset);
                setRules(reset.rules);
                return '已恢复系统默认规则';
              })}>恢复默认规则</button>
        </div>
      </details>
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
          if (promptsDirty) {
            const stored = await api.savePrompts({
              globalPref: text,
              scenarioTemplate: '',
              outputLanguage,
              shortSummaryFirst,
            });
            setSaved(stored);
            setText(stored.globalPref);
            setOutputLanguage(stored.outputLanguage);
            setShortSummaryFirst(stored.shortSummaryFirst);
          }
          if (rulesDirty) {
            const storedRules = await api.saveAnswerRules({rules});
            setRulesState(storedRules);
            setRules(storedRules.rules);
          }
          return '回答偏好已保存';
        })}>保存</button>
        <button disabled={!dirty} onClick={() => {
          setText(saved.globalPref);
          setOutputLanguage(saved.outputLanguage);
          setShortSummaryFirst(saved.shortSummaryFirst);
          setRules(rulesState.rules);
          setMessage('');
        }}>还原修改</button>
        <small role="status">{message || (dirty ? '有未保存的修改' : '')}</small>
      </div>
    </fieldset>}
    {!loaded && message && <p role="alert">{message}</p>}
  </article>;
}
