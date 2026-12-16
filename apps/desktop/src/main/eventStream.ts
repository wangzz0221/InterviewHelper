/** 单会话事件游标。连接只重放已提交事件，绝不重发业务命令。 */
import {SCHEMA_VERSION, type EventEnvelope, type LegacyDeltaEvent, type Snapshot} from '@shida/contracts';
import WebSocket from 'ws';
import type {StreamUpdate} from '../bridge';

export function watchSession(
    base: string, authorization: string, id: string, read: () => Promise<Snapshot>,
    publish: (update: StreamUpdate) => void): () => void {
  let closed = false;
  let socket: WebSocket|undefined;
  let timer: ReturnType<typeof setTimeout>|undefined;
  let cursor = 0;
  let epoch = '';
  let delay = 300;
  let running = false;

  function retry(): void {
    if (closed) return;
    publish({kind: 'connection', connected: false});
    timer = setTimeout(connect, delay);
    delay = Math.min(delay * 2, 5000);
  }

  async function refresh(): Promise<boolean> {
    const snapshot = await read();
    if (closed) return false;
    if (snapshot.sessionId !== id || !snapshot.serviceEpoch ||
        (epoch === snapshot.serviceEpoch && snapshot.committedSeq < cursor)) {
      throw new Error('会话快照不一致');
    }
    epoch = snapshot.serviceEpoch;
    cursor = snapshot.committedSeq;
    running = snapshot.questions.some(q =>
      q.versions.some(v => v.answers.some(a => a.status === 'running')));
    publish({kind: 'snapshot', snapshot});
    if (snapshot.status !== 'active') closed = true;
    return !closed;
  }

  async function connect(): Promise<void> {
    if (closed) return;
    try {
      if (!epoch && !await refresh()) return;
      const params = new URLSearchParams({sessionId: id, afterSeq: String(cursor), serviceEpoch: epoch});
      const ws = new WebSocket(base + '/v1/events?' + params, {
        headers: {Authorization: authorization}, handshakeTimeout: 5000,
        followRedirects: false,
      });
      socket = ws;
      ws.on('open', () => {
        if (closed) return;
        // 临时片号不在持久游标里。运行中任务在握手后再取一次，覆盖离线和握手间隙。
        if (running) {
          queue = queue.then(async () => {
            const previous = epoch;
            if (!await refresh() || previous !== epoch) ws.close();
          }).catch(() => { epoch = ''; ws.terminate(); });
        }
        delay = 300;
        publish({kind: 'connection', connected: true});
      });
      // 串行消费：结构事件不带题干，需要先取快照，再跳过快照已覆盖的分片。
      let queue = Promise.resolve();
      ws.on('message', data => {
        queue = queue.then(async () => {
          if (closed || socket !== ws) return;
          const event: EventEnvelope|LegacyDeltaEvent = JSON.parse(data.toString());
          const sameStream = event.schemaVersion === SCHEMA_VERSION &&
              event.sessionId === id && event.serviceEpoch === epoch;
          // 瞬态帧也必须验证会话和代次，但不参与提交游标的断号判断。
          if (event.type === 'Transcript.Partial' || event.type === 'Track.Level') {
            if (sameStream && event.committedSeq === undefined) publish({kind: 'audio', event});
            return;
          }
          if (event.type === 'Answer.Delta' && event.committedSeq === undefined) {
            if (sameStream) publish({kind: 'delta', event});
            return;
          }
          if (!sameStream || event.type === 'Snapshot.Required' ||
              !Number.isSafeInteger(event.committedSeq) || event.committedSeq > cursor + 1) {
            // 换代或断号后废弃旧连接中已排队的帧，用新快照的代次和游标重订阅。
            epoch = '';
            socket = undefined;
            ws.terminate();
            return;
          }
          if (event.committedSeq <= cursor) return;
          if (event.type === 'Track.StateChanged' || event.type === 'Transcript.Finalized' ||
              event.type === 'Transcript.Corrected') {
            cursor = event.committedSeq;
            publish({kind: 'audio', event});
          } else if (event.type === 'Session.ModeChanged' || event.type === 'Candidate.Updated' ||
              event.type === 'Translation.StateChanged' || event.type === 'Transcript.Translated') {
            // 与正文增量共用游标；单句翻译和候选状态不需要整场快照替换。
            cursor = event.committedSeq;
            publish({kind: 'interview', event});
          } else if (event.type === 'Answer.Delta') {
            cursor = event.committedSeq;
            publish({kind: 'delta', event});
          } else {
            const previous = epoch;
            if (!await refresh() || previous !== epoch) {
              socket = undefined;
              ws.close();
            }
          }
        }).catch(() => {
          epoch = '';
          socket = undefined;
          ws.terminate();
        });
      });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        void queue.then(() => {
          socket = undefined;
          retry();
        });
      });
    } catch {
      retry();
    }
  }

  void connect();
  return () => {
    closed = true;
    clearTimeout(timer);
    socket?.terminate();
  };
}
