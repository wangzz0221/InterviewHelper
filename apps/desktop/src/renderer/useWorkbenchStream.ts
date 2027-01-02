/** 逐事件投影，只有可见正文的中间增量等待动画帧。 */
import {createContext, useLayoutEffect, useState} from 'react';
import type {Snapshot, TrackSource} from '@shida/contracts';
import type {StreamUpdate} from '../bridge';
import {project, type ViewSnapshot} from './stream';

function meter() {
  let value = 0;
  const listeners = new Set<() => void>();
  return {
    read: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(next: number) {
      if (value === next) return;
      value = next;
      listeners.forEach(listener => listener());
    },
  };
}

export const Levels = createContext<Record<TrackSource, ReturnType<typeof meter>>|null>(null);

function createStream(initial: Snapshot, commit: (next: ViewSnapshot) => void,
    fail: (message: string) => void, setTranslationActive: (active: boolean) => void) {
  let current: ViewSnapshot = initial;
  let visible = false;
  let connected = false;
  let frame: number|undefined;
  let request = 0;
  const levels = {system: meter(), mic: meter()};
  const values = {system: 0, mic: 0};

  function cancel() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
  }

  function flush() {
    cancel();
    if (visible) commit(current);
  }

  function syncLevels() {
    for (const source of ['system', 'mic'] as const) {
      values[source] = current.tracks.find(track => track.source === source)?.level ?? 0;
      if (visible) levels[source].publish(values[source]);
    }
  }

  function receive(update: StreamUpdate) {
    const previous = current;
    const next = project(previous, update);
    if (update.kind === 'connection') connected = update.connected;
    else if (next === previous) return;
    if (update.kind === 'audio' && (update.event.type === 'Track.Level' ||
        update.event.type === 'Track.StateChanged')) {
      // 沿用投影的代次校验和限幅，电平不进入 React 会话快照。
      if (next.tracks === previous.tracks) {
        current = next;
        flush();
        return;
      }
      const {source} = update.event.payload;
      values[source] = next.tracks.find(track => track.source === source)!.level;
      if (visible) levels[source].publish(values[source]);
      if (update.event.type === 'Track.Level') return;
    }
    current = next;
    if (update.kind === 'snapshot' || (update.kind === 'connection' && !connected)) syncLevels();
    // 折叠期间也要响应翻译开启事件，及时执行原有的停止计费逻辑。
    if (previous.translation.enabled !== next.translation.enabled || previous.status !== next.status) {
      setTranslationActive(next.translation.enabled && next.status === 'active');
    }

    // 补快照独立于绘制，即使折叠也要修复缺口，旧代次回包不得覆盖新状态。
    if (update.kind === 'snapshot' || !connected) request++;
    if (connected && next.needsSnapshot && (!previous.needsSnapshot ||
        update.kind === 'connection' || previous.committedSeq !== next.committedSeq)) {
      const token = ++request;
      void window.shida.snapshot(initial.sessionId).then(snapshot => {
        if (token === request) receive({kind: 'snapshot', snapshot});
      }).catch(() => {
        if (token === request) fail('回答增量不连续，暂未取得完整快照');
      });
    }
    if (!visible) return;
    if (update.kind === 'delta' && !next.needsSnapshot) {
      const part = update.event.payload;
      const old = previous.questions.find(q => q.questionId === part.questionId)?.versions
          .find(v => v.questionVersionId === part.questionVersionId)?.answers
          .find(a => a.answerVersionId === part.answerVersionId);
      if (!old || /\S/.test(old.sourceText) || !/\S/.test(part.delta)) {
        frame ??= window.requestAnimationFrame(flush);
        return;
      }
    }
    flush();
  }

  return {levels, receive, show(active: boolean) {
    visible = active;
    flush();
    if (active) {
      levels.system.publish(values.system);
      levels.mic.publish(values.mic);
    }
  }, dispose() {
    request++;
    cancel();
  }, syncLevels};
}

export function useWorkbenchStream(initial: Snapshot, visible: boolean,
    setConnected: (value: boolean) => void, fail: (message: string) => void) {
  const [session, commit] = useState<ViewSnapshot>(initial);
  const [translationActive, setTranslationActive] = useState(initial.translation.enabled && initial.status === 'active');
  const [stream] = useState(() => createStream(initial, commit, fail, setTranslationActive));
  useLayoutEffect(() => {
    stream.syncLevels();
    const off = window.shida.subscribe(initial.sessionId, update => {
      if (update.kind === 'connection') setConnected(update.connected);
      stream.receive(update);
    });
    return () => { off(); stream.dispose(); };
  }, [initial.sessionId, stream, setConnected]);
  useLayoutEffect(() => stream.show(visible), [stream, visible]);
  return {session, levels: stream.levels, translationActive};
}
