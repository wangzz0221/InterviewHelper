/** 只在明确匹配当前快照坐标时追加正文；切换代次只能通过完整快照。 */
import {SCHEMA_VERSION, type Snapshot, type TrackState, type TranscriptSegment} from '@shida/contracts';
import type {AudioEvent, StreamUpdate} from '../bridge';

/** 临时句仅属于本次显示，不混入快照定稿或问题历史。 */
export interface ViewSnapshot extends Snapshot {
  partials?: TranscriptSegment[];
  needsSnapshot?: boolean;
}

export function segmentKey(segment: TranscriptSegment): string {
  return JSON.stringify([segment.source, segment.trackEpoch, segment.itemId]);
}

export function trackActive(track?: TrackState): boolean {
  return track?.status === 'starting' || track?.status === 'running' || track?.status === 'reconnecting';
}

function matchesRunning(session: Snapshot, item: TranscriptSegment): boolean {
  return session.tracks.some(track => track.source === item.source &&
      track.trackEpoch === item.trackEpoch && track.status === 'running');
}

function withPartials(session: ViewSnapshot, partials: TranscriptSegment[]): ViewSnapshot {
  const {partials: previous, ...snapshot} = session;
  return partials.length ? {...snapshot, partials} : snapshot;
}

function projectAudio(current: ViewSnapshot, event: AudioEvent): ViewSnapshot {
  const {payload} = event;
  const track = current.tracks.find(item => item.source === payload.source);
  const partials = current.partials ?? [];
  if (event.type === 'Track.Level') {
    if (!track || track.status !== 'running' || track.trackEpoch !== payload.trackEpoch ||
        !Number.isFinite(event.payload.level)) return current;
    const level = Math.min(1, Math.max(0, event.payload.level));
    return {...current, tracks: current.tracks.map(item => item === track ? {...item, level} : item)};
  }
  if (event.type === 'Transcript.Partial') {
    const item = event.payload;
    const key = segmentKey(item);
    if (item.sessionId !== current.sessionId || item.isFinal || !matchesRunning(current, item) ||
        current.segments.some(segment => segmentKey(segment) === key)) return current;
    // partial 是整句替换而不是字符增量；两路同名 itemId 必须各自保留。
    const next = partials.filter(segment => segmentKey(segment) !== key);
    next.push(item);
    return withPartials(current, next.sort((a, b) => a.startMs - b.startMs));
  }
  // 迟到或重复的业务数据不改写终态，但已提交的事件仍消耗同一游标。
  const next = {...current, committedSeq: event.committedSeq};
  if (event.type === 'Track.StateChanged') {
    const state = event.payload;
    if (track && state.trackEpoch < track.trackEpoch) return next;
    next.tracks = [...current.tracks.filter(item => item.source !== state.source), state];
    return withPartials(next, partials.filter(segment => matchesRunning(next, segment)));
  }
  const segment = event.payload;
  const key = segmentKey(segment);
  const old = current.segments.find(item => segmentKey(item) === key);
  if (!segment.isFinal || segment.sessionId !== current.sessionId ||
      (old && old.revision >= segment.revision)) return next;
  // 更正允许修改已停轨的历史定稿；不得接受已作废代次的新定稿。
  if (event.type === 'Transcript.Finalized' && (old || (track && !matchesRunning(current, segment)))) {
    return next;
  }
  next.segments = [...current.segments.filter(item => segmentKey(item) !== key), segment]
      .sort((a, b) => a.startMs - b.startMs);
  if (event.type === 'Transcript.Corrected' && segment.segmentId in current.translations) {
    next.translations = {...current.translations};
    delete next.translations[segment.segmentId];
  }
  return withPartials(next, partials.filter(item => segmentKey(item) !== key));
}

export function project(current: ViewSnapshot, update: StreamUpdate): ViewSnapshot {
  if (update.kind === 'connection') {
    if (update.connected) return current;
    return withPartials({...current, tracks: current.tracks.map(track => ({...track, level: 0}))}, []);
  }
  if (update.kind === 'snapshot') {
    const next = update.snapshot;
    if (next.sessionId !== current.sessionId ||
        (next.serviceEpoch === current.serviceEpoch && next.committedSeq < current.committedSeq)) {
      return current;
    }
    // 题目结构变化也会刷新快照，同代次尚未定稿的字幕不应随之闪退。
    if (!current.partials || next.serviceEpoch !== current.serviceEpoch ||
        next.status !== 'active') return next;
    const finalized = new Set(next.segments.map(segmentKey));
    return withPartials(next, current.partials.filter(item =>
      matchesRunning(next, item) && !finalized.has(segmentKey(item))));
  }
  const {event} = update;
  if (event.schemaVersion !== SCHEMA_VERSION || event.sessionId !== current.sessionId ||
      event.serviceEpoch !== current.serviceEpoch || current.status !== 'active') return current;
  if (event.type === 'Transcript.Partial' || event.type === 'Track.Level') return projectAudio(current, event);
  if (event.committedSeq !== undefined && event.committedSeq !== current.committedSeq + 1) {
    return current;
  }
  // 只有当前会话的连续提交能推进游标。迟到的翻译不入视图，也不能卡住后续正文。
  const next = event.committedSeq === undefined ? current : {...current, committedSeq: event.committedSeq};
  switch (event.type) {
    case 'Session.ModeChanged':
      return {...next, triggerMode: event.payload.triggerMode};
    case 'Candidate.Updated': {
      const candidate = event.payload;
      if (candidate.sessionId !== current.sessionId) return next;
      // 原位替换而非先删后追加，避免正在编辑的候选卡跳到列表末尾。
      const candidates = current.candidates.slice();
      const index = candidates.findIndex(c => c.candidateId === candidate.candidateId);
      if (index < 0) candidates.push(candidate);
      else candidates[index] = candidate;
      return {...next, candidates};
    }
    case 'Translation.StateChanged':
      // 与快照按目标语言筛选的规则一致；同语种暂停不删除已完成的译文。
      return {...next, translation: event.payload, translations:
        event.payload.targetLanguage === current.translation.targetLanguage ? current.translations : {}};
    case 'Transcript.Translated': {
      const {sessionId, segmentId, translatedText, targetLanguage} = event.payload;
      if (!current.translation.enabled || sessionId !== current.sessionId ||
          targetLanguage !== current.translation.targetLanguage ||
          !current.segments.some(s => s.segmentId === segmentId && s.source === 'system' && s.isFinal)) {
        return next;
      }
      return {...next, translations: {...current.translations, [segmentId]: translatedText}};
    }
  }
  if (event.type !== 'Answer.Delta') return projectAudio(current, event);
  const frame = event.payload;
  // v3 持久片没有起始序号，每个事件只包含一个片段。
  const from = frame.fromSeq ?? (event.committedSeq === undefined ? NaN : frame.deltaSeq);
  let gap = false;
  let appended = false;
  const questions = current.questions.map(question => {
    if (question.questionId !== frame.questionId) return question;
    const versions = question.versions.map(version => {
      if (version.questionRevision !== frame.questionRevision ||
          version.questionVersionId !== frame.questionVersionId) return version;
      const answers = version.answers.map(answer => {
        if (answer.answerVersionId !== frame.answerVersionId || answer.taskId !== frame.taskId ||
            answer.status !== 'running' || frame.deltaSeq <= answer.deltaSeq) return answer;
        if (!Number.isSafeInteger(frame.deltaSeq) || from !== answer.deltaSeq + 1 ||
            from > frame.deltaSeq || typeof frame.delta !== 'string') {
          gap = true;
          return answer;
        }
        appended = true;
        return {...answer, sourceText: answer.sourceText + frame.delta, deltaSeq: frame.deltaSeq};
      });
      return {...version, answers};
    });
    return {...question, versions};
  });
  if (gap) return {...next, needsSnapshot: true};
  return appended ? {...next, questions} : next;
}
