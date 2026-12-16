/** 选句和键盘提问共用命令入口与选题规则，不在前端另建题目或伪造回答。 */
import type {CommandEnvelope} from '@shida/contracts';
import {useState} from 'react';

type Action = 'Question.Ask'|'Question.Edit'|'Answer.Retry'|'Answer.Cancel'|
    'Question.Confirm'|'Question.Dismiss';
const latest = {selected: '', pinned: false};

export function useQuestionActions(sessionId: string, disabled: boolean) {
  const [instruction, setInstruction] = useState('');
  const [focus, setFocus] = useState(latest);
  const [edit, setEdit] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const blocked = disabled || busy;

  function choose(selected = '', pinned = false) {
    setFocus({selected, pinned});
  }

  async function send(command: CommandEnvelope<Action>): Promise<boolean> {
    if (blocked) return false;
    setBusy(true);
    setFailure('');
    try {
      // 不给取消或忽略携带单次要求；仅在生成命令成功受理后清空，不从旧回答恢复。
      const generate = command.type !== 'Answer.Cancel' && command.type !== 'Question.Dismiss';
      if (generate && instruction.trim()) command.payload.oneShotInstruction = instruction.trim();
      await window.shida.command<Action>(command);
      if (generate) setInstruction('');
      if (command.type === 'Question.Ask' || command.type === 'Question.Confirm') {
        // 快照先于或晚于回执均可；按回执到达时的固定状态决定是否跟随最新题。
        setFocus(current => current.pinned ? current : latest);
      }
      if (command.type === 'Question.Edit') setEdit(undefined);
      return true;
    } catch (error) {
      const released = '原图已按隐私策略释放，请重新截图提交';
      setFailure(error instanceof Error && error.message.includes(released) ?
        released : '未确认操作结果，请核对会话状态后再试。');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function ask(text: string, segmentIds?: string[]): Promise<boolean> {
    if (!text.trim() || edit !== undefined) return false;
    return send({commandId: crypto.randomUUID(), sessionId, type: 'Question.Ask',
      payload: {text: text.trim(), contentFormat: 'mixed', ...(segmentIds?.length ? {segmentIds} : {})}});
  }

  return {...focus, choose, edit, setEdit, busy, blocked, failure, ask, send, instruction, setInstruction};
}
