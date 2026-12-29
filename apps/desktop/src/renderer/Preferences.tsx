/** 回答偏好极简面板：仅保留单一提示词输入框，保存时自动关闭隐藏的短答结论与旧场景模板。 */
import {useEffect, useState} from 'react';
import type {PromptLayers} from '@shida/contracts';
import {useOperation} from './InterviewFields';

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
      <textarea
        aria-label="全局偏好"
        rows={4}
        placeholder="输入希望 AI 遵守的回答要求（例如：口语自然、控制在 200 字以内、用英文回答）"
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
