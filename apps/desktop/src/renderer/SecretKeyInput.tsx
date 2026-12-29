/** 四个独立凭据槽共用的非受控输入。明文只存在于密码框，不进入 React 状态。 */
import {type Ref, useImperativeHandle, useLayoutEffect, useRef, useState} from 'react';

export interface SecretKeyHandle {
  take(): string|undefined;
  forCatalog(): string|undefined;
  clear(): void;
}

/** 父组件用服务地址作为 key，地址变更销毁旧输入；只有同一服务才能展示原掩码。 */
export function SecretKeyInput({ref, label, maskedKey, disabled, asr = false, onDraft}: {
  ref: Ref<SecretKeyHandle>; label: string; maskedKey?: string; disabled?: boolean; asr?: boolean;
  onDraft?: (filled: boolean) => void;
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
  /** 读列表后仍可一次保存。明文只在原生密码框短暂停留，不写入组件状态。 */
  function read(clear: boolean) {
    const value = editing || !maskedKey ? input.current!.value : '';
    if (clear) { restore(); onDraft?.(false); }
    if (value.includes('•') || /[^\x21-\x7e]/.test(value)) {
      throw new Error(asr ? 'ASR_INVALID' : 'MODEL_INVALID');
    }
    return value || undefined;
  }
  useImperativeHandle(ref, () => ({
    clear() { restore(); onDraft?.(false); },
    take: () => read(true),
    forCatalog: () => read(false),
  }), [maskedKey, asr, editing, onDraft]);

  return <label>{label}<input ref={input} type={maskedKey && !editing ? 'text' : 'password'}
      disabled={disabled} autoComplete="off" spellCheck={false}
      placeholder={maskedKey ? '留空沿用原密钥' : '请输入新密钥'}
      onFocus={({currentTarget}) => {
        if (!editing && maskedKey) currentTarget.value = '';
        edit(true);
      }}
      onChange={event => { edit(true); onDraft?.(!!event.currentTarget.value); }}
      onBlur={({currentTarget}) => { if (!currentTarget.value) restore(); }}/></label>;
}
