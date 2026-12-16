/** 音轨代次、提交游标与问题流共用同一快照，临时帧不消耗提交序号。 */
import {expect, it, vi} from 'vitest';
import {WebSocketServer} from 'ws';
import {watchSession} from '../src/main/eventStream';
import type {InterviewEvent} from '../src/bridge';
import {project, type ViewSnapshot} from '../src/renderer/stream';
import {audio, header, partial, running, segment} from './audioFixtures';

function initial(): ViewSnapshot {
  return {sessionId: 'live', serviceEpoch: 'epoch', status: 'active', scenario: 'general',
    triggerMode: 'auto', candidates: [], grants: [], translations: {},
    translation: {enabled: false, targetLanguage: 'zh-CN', source: 'system'},
    startedAt: '', committedSeq: 1, questionCount: 0, questions: [], segments: [],
    tracks: [running('system'), running('mic')]};
}

it('同号双轨不串句，重复临时句替换，送达定稿只清本轨，迟到临时句不翻转', () => {
  let state = project(initial(), partial('旧'));
  state = project(state, partial('本人', 'mic'));
  state = project(state, partial('新'));
  expect(state.partials?.map(item => item.text)).toEqual(['本人', '新']);
  expect(state.segments).toHaveLength(0);
  expect(state.committedSeq).toBe(1);
  state = project(state, {kind: 'snapshot', snapshot: initial()});
  expect(state.partials).toHaveLength(2);
  state = project(state, audio({...header, type: 'Transcript.Finalized', committedSeq: 2,
    payload: segment('最终')}));
  expect(state.partials?.map(item => item.text)).toEqual(['本人']);
  expect(project(state, partial('迟到'))).toBe(state);
  expect(state.segments.map(item => item.text)).toEqual(['最终']);
});

it('定稿按时间排序，更正高修订覆盖，重投和低修订不会替换', () => {
  let state = initial();
  for (const [index, item] of [
    segment('后'), segment('前', {itemId: 'earlier', startMs: 1000}),
    segment('更正', {revision: 2}), segment('旧值'),
  ].entries()) {
    state = project(state, audio({...header, type: index === 2 ? 'Transcript.Corrected' :
      'Transcript.Finalized', committedSeq: index + 2, payload: item}));
  }
  expect(state.segments.map(item => item.text)).toEqual(['前', '更正']);
  expect(state.committedSeq).toBe(5);
});

it('ASR-06 停止麦克风清空临时句和电平，保留已定稿；旧代次和错场帧无效', () => {
  let state = initial();
  state.segments = [segment('保留', {itemId: 'saved', source: 'mic'})];
  state = project(state, partial('未完成', 'mic'));
  const level = audio({...header, type: 'Track.Level', payload: {source: 'mic', trackEpoch: 1, level: .8}});
  state = project(state, level);
  expect(state.tracks[1].level).toBe(.8);
  expect(state.committedSeq).toBe(1);
  state = project(state, audio({...header, type: 'Track.StateChanged', committedSeq: 2,
    payload: {...running('mic'), trackEpoch: 2, status: 'stopped'}}));
  expect(state.partials).toBeUndefined();
  expect(state.segments[0].text).toBe('保留');
  expect(state.tracks[1].level).toBe(0);
  expect(project(state, level)).toBe(state);
  expect(project(state, partial('迟到', 'mic'))).toBe(state);
  expect(project(state, audio({...header, serviceEpoch: 'old', type: 'Track.Level',
    payload: {source: 'system', trackEpoch: 1, level: .8}}))).toBe(state);
  expect(project(state, audio({...header, sessionId: 'other', type: 'Transcript.Finalized',
    committedSeq: 3, payload: segment('另一场')}))).toBe(state);
  expect(project(state, audio({...header, type: 'Transcript.Finalized', committedSeq: 3,
    payload: segment('旧音轨', {source: 'mic'})})).segments).toEqual(state.segments);
});

it('四类连续事件只读一次初始快照，候选原位更新，错误语种只推进游标', async () => {
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法监听回环端口');
  const start = initial();
  start.segments = [segment('原文')];
  const read = vi.fn(async () => start);
  let view = start;
  const candidate = {sessionId: 'live', candidateId: 'c', text: '说明', status: 'pending' as const,
    kind: 'followup' as const, createdAt: '', evidencePreview: [], segmentIds: []};
  const line = {sessionId: 'live', segmentId: 'seg', translatedText: '新译文', targetLanguage: 'en-US'};
  const events: InterviewEvent[] = [
    {...header, committedSeq: 2, type: 'Session.ModeChanged', payload: {triggerMode: 'semi'}},
    {...header, committedSeq: 3, type: 'Translation.StateChanged',
      payload: {...start.translation, enabled: true, targetLanguage: 'en-US'}},
    {...header, committedSeq: 4, type: 'Transcript.Translated', payload: line},
    {...header, committedSeq: 5, type: 'Transcript.Translated',
      payload: {...line, translatedText: '旧译文', targetLanguage: 'zh-CN'}},
    {...header, committedSeq: 6, type: 'Candidate.Updated', payload: candidate},
    {...header, committedSeq: 7, type: 'Candidate.Updated', payload: {...candidate, candidateId: 'b'}},
    {...header, committedSeq: 8, type: 'Candidate.Updated', payload: {...candidate, status: 'dismissed'}},
  ];
  server.on('connection', socket => {
    for (const event of events) socket.send(JSON.stringify(event));
  });
  const close = watchSession('ws://127.0.0.1:' + address.port, 'Bearer test', 'live', read,
      update => { view = project(view, update); });
  try {
    await vi.waitFor(() => expect(view.committedSeq).toBe(8));
    expect(read).toHaveBeenCalledTimes(1);
    expect(view.triggerMode).toBe('semi');
    expect(view.translation.enabled).toBe(true);
    expect(view.translations).toEqual({seg: '新译文'});
    expect(view.candidates.map(c => [c.candidateId, c.status])).toEqual([['c', 'dismissed'], ['b', 'pending']]);
    expect(start.candidates).toEqual([]);
    expect(start.translations).toEqual({});
  } finally {
    close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
