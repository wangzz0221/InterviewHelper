/** 四个独立凭据槽共用的非受控输入。明文只存在于密码框，不进入 React 状态。 */
import {type Ref, useImperativeHandle, useLayoutEffect, useRef, useState} from 'react';

export interface SecretKeyHandle {
  take(): string|undefined;
  clear(): void;
}

/** 父组件用服务地址作为 key，地址变更销毁旧输入；只有同一服务才能展示原掩码。 */
export function SecretKeyInput({ref, label, maskedKey, disabled}: {
  ref: Ref<SecretKeyHandle>; label: string; maskedKey?: string; disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [editing, edit] = useState(false);

  // 先擦除再转成文本框，即便提交失败，也不把上一次的明文显示出来。
  function restore() {
    const field = input.current!;
    field.value = maskedKey ?? '';
    edit(false);
  }
  useLayoutEffect(restore, [maskedKey]);
  useImperativeHandle(ref, () => ({
    clear: restore,
    take() {
      const field = input.current!;
      const value = editing || !maskedKey ? field.value : '';
      restore();
      if (value.includes('•') || /[^\x21-\x7e]/.test(value)) {
        throw new Error(label === 'X-Api-Key' ? 'ASR_INVALID' : 'MODEL_INVALID');
      }
      return value || undefined;
    },
  }), [maskedKey, label, editing]);

  return <label>{label}<input ref={input} type={maskedKey && !editing ? 'text' : 'password'}
      disabled={disabled} autoComplete="off" spellCheck={false}
      placeholder={maskedKey ? '留空沿用原密钥' : '请输入新密钥'}
      onFocus={({currentTarget}) => {
        if (!editing && maskedKey) currentTarget.value = '';
        edit(true);
      }}
      onChange={() => edit(true)}
      onBlur={({currentTarget}) => { if (!currentTarget.value) restore(); }}/></label>;
}
