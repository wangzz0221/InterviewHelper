// @vitest-environment jsdom
/** 在真实记忆化边界内部计数，区分父级创建元素与子组件实际执行。 */
import {act, cleanup, fireEvent, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {audio, header, running, segment} from '../test/audioFixtures';
import {click, delta, fixture, question, snapshot} from '../test/uiFixture';
import {project} from '../src/renderer/stream';

const renders = vi.hoisted(() => vi.fn());
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>();
  return {...react, memo(component: React.FunctionComponent, compare?: () => boolean) {
    if (!['Toolbar', 'TranscriptPanel', 'QuestionPanel', 'MicTranscript', 'Bubble'].includes(component.name)) {
      return react.memo(component, compare);
    }
    return react.memo((props: object) => {
      renders(component.name);
      return component(props);
    }, compare);
  }};
});

declare const jsdom: {window: Window};
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
  renders.mockClear();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('双轨电平只更新仪表，流式正文不执行历史字幕组件或改变回看位置', async () => {
  const live = snapshot([question(1)]);
  live.tracks = [running('system'), running('mic')];
  live.segments = Array.from({length: 300}, (_, i) =>
    segment('字幕' + i, {itemId: String(i), segmentId: String(i)}));
  const {emit, control} = fixture(live);
  const list = (await screen.findByText('字幕299')).closest('.bubbles')!;
  await waitFor(() => expect(control).toHaveBeenCalledWith('workbench'));
  await act(async () => { await Promise.resolve(); });
  Object.defineProperty(list, 'scrollHeight', {value: 5000});
  list.scrollTop = 120;
  fireEvent.scroll(list);
  expect(renders).toHaveBeenCalledWith('Bubble');
  renders.mockClear();
  for (let i = 1; i <= 50; i++) {
    for (const source of ['system', 'mic'] as const) {
      emit(audio({...header, type: 'Track.Level', payload: {source, trackEpoch: 1, level: i / 100}}));
    }
  }
  expect(screen.getByLabelText('系统声电平').getAttribute('value')).toBe('0.5');
  expect(screen.getByLabelText('麦克风电平').getAttribute('value')).toBe('0.5');
  expect(renders).not.toHaveBeenCalled();
  emit(delta(live, '新正文'));
  expect(screen.getByText('新正文')).toBeTruthy();
  expect(renders.mock.calls).toEqual([['QuestionPanel']]);
  expect(list.scrollTop).toBe(120);
});

it('首字同步，中间只排一帧，终态快照立即撤销待提交帧', async () => {
  let live = snapshot([question(1)]);
  const {emit} = fixture(live);
  await screen.findByLabelText('手动提问');
  const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(72);
  const cancel = vi.spyOn(window, 'cancelAnimationFrame');
  function append(value: string) {
    const update = delta(live, value);
    live = project(live, update);
    emit(update);
  }
  append('首');
  expect(screen.getByText('首')).toBeTruthy();
  expect(raf).not.toHaveBeenCalled();
  append('字');
  append('🌱');
  expect(raf).toHaveBeenCalledTimes(1);
  expect(screen.getByText('首')).toBeTruthy();
  act(() => raf.mock.calls[0][0](16));
  expect(screen.getByText('首字🌱')).toBeTruthy();
  append('末');
  cancel.mockClear();
  const final = structuredClone(live);
  final.questions[0].versions[0].answers[0].status = 'cancelled';
  emit({kind: 'snapshot', snapshot: final});
  expect(cancel).toHaveBeenCalledWith(72);
  expect(screen.getByText('首字🌱末')).toBeTruthy();
});

it('折叠时投影快照和后续增量，展开时同步最新正文', async () => {
  const live = snapshot([question(1)]);
  const {emit} = fixture(live);
  await screen.findByLabelText('手动提问');
  click('折叠');
  const next = project(live, delta(live, '隐藏'));
  emit({kind: 'snapshot', snapshot: next});
  emit(delta(next, '期间'));
  expect(screen.queryByText('隐藏期间')).toBeNull();
  click('展开');
  expect(screen.getByText('隐藏期间')).toBeTruthy();
});
