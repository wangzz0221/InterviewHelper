// @vitest-environment jsdom
/** 真实 React 组件和 AnswerView 配合受控桥接回执，验证界面操作而非 Electron 平台行为。 */
import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {ASR_DEFAULTS} from '../src/bridge';
import {button, click, delta, fixture, question, resize, snapshot} from './uiFixture';
import {project} from '../src/renderer/stream';
import {audio, configuredAsr, header, partial, running, segment} from './audioFixtures';
// Node 26 自带同名全局属性但未开启存储，显式使用当前测试文档的隔离存储区。
declare const jsdom: {window: Window};
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('设置页不再重复外观控件，重开工作台恢复标题栏偏好', async () => {
  const {view} = fixture();
  const bar = await screen.findByLabelText('主窗口标题栏');
  const app = view.container.querySelector<HTMLElement>('.app')!;
  expect(app.dataset.theme).toBe('dark');
  expect(app.style.getPropertyValue('--bg-alpha')).toBe('0.84');
  expect(app.style.opacity).toBe('');
  const slider = within(bar).getByRole('slider', {name: '透明度'});
  expect([slider.getAttribute('min'), slider.getAttribute('max'), slider.getAttribute('step')])
      .toEqual(['25', '100', '1']);
  click('白');
  expect(app.dataset.theme).toBe('light');
  fireEvent.change(slider, {target: {value: '57'}});
  expect(app.style.getPropertyValue('--bg-alpha')).toBe('0.57');
  click('设置');
  const settings = within(screen.getByRole('main'));
  expect(settings.queryByRole('slider', {name: '透明度'})).toBeNull();
  expect(within(bar).getByText('57%')).toBeTruthy();
  fireEvent.change(slider, {target: {value: '65'}});
  expect(within(bar).getByText('65%')).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('shida.appearance')!)).toEqual({theme: 'light', alpha: 65});
  view.unmount();
  const restored = fixture(snapshot());
  // 恢复已有会话会先挂载主窗，再异步替换为工作台；不要持有已卸载的标题栏。
  await screen.findByLabelText('手动提问');
  const toolbar = screen.getByLabelText('窗口工具栏');
  expect(within(toolbar).getByText('65%')).toBeTruthy();
  expect(button('白').getAttribute('aria-pressed')).toBe('true');
  click('黑');
  expect(restored.view.container.querySelector('.app')?.getAttribute('data-theme')).toBe('dark');
  fireEvent.change(within(toolbar).getByRole('slider'), {target: {value: '25'}});
  expect(JSON.parse(localStorage.getItem('shida.appearance')!)).toEqual({theme: 'dark', alpha: 25});
});

it('穿透时工具条上报进入和离开，滑杆在保留区内，可直接点击关闭', async () => {
  const {control} = fixture(snapshot());
  await screen.findByLabelText('手动提问');
  const bar = screen.getByLabelText('窗口工具栏');
  click('鼠标穿透');
  expect(within(bar).getByText('工具条可点 · 正文穿透中')).toBeTruthy();
  fireEvent.mouseEnter(bar);
  fireEvent.change(within(bar).getByRole('slider'), {target: {value: '90'}});
  fireEvent.mouseLeave(bar);
  expect(vi.mocked(window.shida.setInteractiveZone).mock.calls).toEqual([[true], [false]]);
  fireEvent.mouseEnter(bar);
  fireEvent.click(screen.getByText('穿透开'));
  expect(control).toHaveBeenLastCalledWith('passThrough');
  expect(button('鼠标穿透').getAttribute('aria-pressed')).toBe('false');
});

it('最近三题展示最新修订摘要，换行不占字数，悬停保留原题', async () => {
  const revised = question(4);
  const text = '如何评估\n混合检索效果以及召回率？';
  revised.versions.push({...question(4, 2).versions[0], text});
  fixture(snapshot([question(1), question(2), question(3), revised]));
  const label = await screen.findByRole('button', {name: '4. 如何评估混合检索效果…'});
  expect(label.title).toBe('');
  expect(label.dataset.tip).toBe(text);
  expect(button('2. 问题2修订1')).toBeTruthy();
  expect(screen.queryByText('1. 问题1修订1')).toBeNull();
  expect(screen.queryByText(/^第 \d+ 题$/)).toBeNull();
});

const first = '你提到在项目里做了混合检索。';
const second = '为什么不直接用纯向量检索，怎么评估效果？';

it('设置页保存、清除配置，禁止回显明文或转发异常原文', async () => {
  fixture();
  fireEvent.click(await screen.findByText('设置'));
  const card = within(await screen.findByRole('article', {name: '语音识别（豆包 ASR）'}));
  const key = card.getByLabelText<HTMLInputElement>('API Key');
  expect(key.type).toBe('password');
  expect(screen.getByDisplayValue(ASR_DEFAULTS.endpoint)).toBeTruthy();
  await waitFor(() => expect(key.disabled).toBe(false));
  expect(screen.getByText('800 ms')).toBeTruthy();
  const testKey = 'example-test-value-1234';
  fireEvent.change(key, {target: {value: testKey}});
  fireEvent.click(card.getByText('保存'));
  expect(key.value).toBe('');
  expect(window.shida.saveAsrConfig).toHaveBeenCalledWith({...ASR_DEFAULTS, apiKey: testKey});
  await screen.findByText('已配置 ••••••••1234');
  expect(key.value).toBe('••••••••1234');
  expect(document.body.textContent).not.toContain(testKey);
  expect(JSON.stringify(localStorage)).not.toContain(testKey);
  vi.mocked(window.shida.clearAsrConfig).mockRejectedValueOnce(new Error('ASR_CONFLICT ' + testKey));
  fireEvent.click(card.getByText('清除'));
  await screen.findByText(/请先停止音轨再更换语音配置/);
  expect(document.body.textContent).not.toContain(testKey);
  fireEvent.click(card.getByText('清除'));
  await screen.findByText('凭据已清除。');
  expect(screen.getByText('未配置')).toBeTruthy();
});

it('静音断句滑杆回显已保存值，留空密钥即可调节，清除后恢复默认值', async () => {
  fixture();
  vi.mocked(window.shida.asrStatus).mockResolvedValue(configuredAsr(600));
  fireEvent.click(await screen.findByText('设置'));
  await screen.findByText('600 ms');
  const card = within(screen.getByRole('article', {name: '语音识别（豆包 ASR）'}));
  const key = card.getByLabelText<HTMLInputElement>('API Key');
  vi.mocked(window.shida.probeAsr).mockResolvedValueOnce({ok: true, message: '豆包语音服务可用'})
      .mockResolvedValueOnce({ok: false, message: '握手失败'});
  fireEvent.click(card.getByText('测试连接'));
  await card.findByText('豆包语音服务可用');
  fireEvent.click(card.getByText('测试连接'));
  expect((await card.findByRole('alert')).textContent).toBe('握手失败');
  expect(key.value).toBe('••••••••1234');
  fireEvent.focus(key);
  expect(key.type).toBe('password');
  expect(key.value).toBe('');
  fireEvent.blur(key);
  expect(key.value).toBe('••••••••1234');
  const slider = screen.getByRole<HTMLInputElement>('slider', {name: '静音断句'});
  expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['250', '1200', '50', '600']);
  fireEvent.change(slider, {target: {value: '350'}});
  expect(screen.getByText('350 ms')).toBeTruthy();
  fireEvent.click(card.getByText('保存'));
  await screen.findByText(/已加密保存/);
  expect(window.shida.saveAsrConfig).toHaveBeenCalledWith({
    ...ASR_DEFAULTS, apiKey: undefined, silenceDurationMs: 350,
  });
  expect(slider.value).toBe('350');
  fireEvent.click(card.getByText('清除'));
  await screen.findByText('凭据已清除。');
  expect(slider.value).toBe('800');
});

function mockDevices() {
  const device = {channels: 2, sampleRate: 48000, isDefault: true};
  vi.mocked(window.shida.asrStatus).mockResolvedValue({...ASR_DEFAULTS, configured: true});
  vi.mocked(window.shida.audioDevices).mockResolvedValue({devices: [
    {...device, kind: 'loopback', deviceId: 'other', name: '耳机', isDefault: false},
    {...device, kind: 'loopback', deviceId: 'output', name: '扬声器'},
    {...device, kind: 'input', deviceId: 'external', name: '外接麦克风', isDefault: false},
    {...device, kind: 'input', deviceId: 'input', name: '内置麦克风'},
  ]});
}

it.each(['系统声回环', '本人转写（麦克风）'])('双轨可用时默认勾选，取消%s后刷新不重开', async label => {
  const {command} = fixture();
  mockDevices();
  fireEvent.click(await screen.findByText('去面试准备'));
  await screen.findByText('扬声器（默认）');
  const system = screen.getByLabelText<HTMLInputElement>('系统声回环');
  const mic = screen.getByLabelText<HTMLInputElement>('本人转写（麦克风）');
  expect([system.checked, mic.checked]).toEqual([true, true]);
  expect(screen.getByLabelText<HTMLButtonElement>('系统声设备').value).toBe('output');
  expect(screen.getByLabelText<HTMLButtonElement>('麦克风设备').value).toBe('input');
  const disabled = screen.getByLabelText<HTMLInputElement>(label);
  fireEvent.click(disabled);
  expect(disabled.checked).toBe(false);
  click('刷新设备');
  await waitFor(() => expect(disabled.disabled).toBe(false));
  expect([system.checked, mic.checked]).toEqual([disabled !== system, disabled !== mic]);
  expect(command).not.toHaveBeenCalled();
});

it('无凭据或缺少设备时不勾选，分轨首次可用时才初始化', async () => {
  fixture();
  mockDevices();
  vi.mocked(window.shida.asrStatus).mockResolvedValueOnce({...ASR_DEFAULTS, configured: false});
  fireEvent.click(await screen.findByText('去面试准备'));
  await screen.findByText('扬声器（默认）');
  const system = screen.getByLabelText<HTMLInputElement>('系统声回环');
  const mic = screen.getByLabelText<HTMLInputElement>('本人转写（麦克风）');
  expect([system.checked, mic.checked]).toEqual([false, false]);
  vi.mocked(window.shida.audioDevices).mockResolvedValueOnce({devices: [
    {kind: 'loopback', deviceId: 'output', name: '扬声器', isDefault: true, sampleRate: 48000, channels: 2},
  ]});
  click('刷新设备');
  await waitFor(() => expect(system.checked).toBe(true));
  expect(mic.checked).toBe(false);
  fireEvent.click(system);
  click('刷新设备');
  await waitFor(() => expect(mic.checked).toBe(true));
  expect(system.checked).toBe(false);
});

it.each([false, true])('预检只枚举设备，先系统声再按授权决定开麦：%s', async openMic => {
  const {command} = fixture();
  mockDevices();
  fireEvent.click(await screen.findByText('去面试准备'));
  await screen.findByText('扬声器（默认）');
  expect((screen.getByLabelText('系统声设备') as HTMLButtonElement).value).toBe('output');
  expect((screen.getByLabelText('麦克风设备') as HTMLButtonElement).value).toBe('input');
  click('刷新设备');
  await waitFor(() => expect(button('刷新设备').hasAttribute('disabled')).toBe(false));
  expect(window.shida.audioDevices).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByLabelText('系统声设备'));
  fireEvent.click(screen.getAllByRole('option').find(item => item.getAttribute('data-value') === 'other')!);
  if (!openMic) fireEvent.click(screen.getByLabelText('本人转写（麦克风）'));
  click('运行预检');
  await screen.findByText('阻断项：无');
  expect(command.mock.calls.map(([cmd]) => cmd.type)).toEqual(['Session.Preflight']);
  click('开始面试');
  await screen.findByLabelText('手动提问');
  const payloads = command.mock.calls.filter(([cmd]) => cmd.type === 'Track.Start')
      .map(([cmd]) => cmd.payload);
  expect(payloads).toEqual([{source: 'system', deviceId: 'other'},
    ...(openMic ? [{source: 'mic', deviceId: 'input'}] : [])]);
});

it('缺少凭据时提示纯文字练习，可跳到设置，未申请任何音轨', async () => {
  const {command} = fixture();
  fireEvent.click(await screen.findByText('去面试准备'));
  fireEvent.click(await screen.findByText('去设置配置'));
  const card = within(await screen.findByRole('article', {name: '语音识别（豆包 ASR）'}));
  expect(card.getByLabelText('API Key')).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
});

it('开场一轨失败仍按授权开启另一轨，保留工作台并展示警告', async () => {
  const {command} = fixture(undefined, [], true);
  mockDevices();
  fireEvent.click(await screen.findByText('去面试准备'));
  await screen.findByText('扬声器（默认）');
  click('运行预检');
  await screen.findByText('阻断项：无');
  click('开始面试');
  await screen.findByText(/系统声启动未确认/);
  expect(screen.getByLabelText('手动提问')).toBeTruthy();
  expect(command.mock.calls.at(-1)?.[0]).toMatchObject({
    type: 'Track.Start', payload: {source: 'mic', deviceId: 'input'},
  });
});

it('预检时已授权的麦克风消失，不静默改用其他设备', async () => {
  const {command} = fixture();
  mockDevices();
  fireEvent.click(await screen.findByText('去面试准备'));
  await screen.findByText('扬声器（默认）');
  vi.mocked(window.shida.audioDevices).mockResolvedValueOnce({devices: [
    {kind: 'loopback', deviceId: 'output', name: '扬声器', isDefault: true, sampleRate: 48000, channels: 2},
    {kind: 'input', deviceId: 'new', name: '另一支麦克风', isDefault: true, sampleRate: 16000, channels: 1},
  ]});
  click('运行预检');
  await screen.findByText(/设备或语音配置已变化/);
  expect((screen.getByLabelText('麦克风设备') as HTMLButtonElement).value).toBe('');
  expect(button('开始面试').hasAttribute('disabled')).toBe(true);
  expect(command).not.toHaveBeenCalled();
});

it('无题时字幕只能发新题，收到普通题后支持纯文字追问', async () => {
  const live = snapshot();
  live.segments = [segment('解释一下哈希冲突')];
  const {command, emit} = fixture(live);
  // 首屏快照可能先于订阅连接到达，等字幕可交互后再模拟点击。
  const line = await screen.findByText('解释一下哈希冲突');
  await waitFor(() => expect(line.closest('button')?.disabled).toBe(false));
  fireEvent.click(line);
  expect(screen.queryByText(/追问本题|新题问答/)).toBeNull();
  click('生成问答（1）');
  await screen.findByText('生成问答（0）');
  expect(command.mock.calls[0][0].payload).not.toHaveProperty('parentQuestionId');
  emit({kind: 'snapshot', snapshot: {...snapshot([question(1)]), committedSeq: 2}});
  fireEvent.change(screen.getByLabelText('手动提问'), {target: {value: '  举个例子  '}});
  click('追问本题');
  await waitFor(() => expect(button('追问本题').matches(':disabled')).toBe(true));
  expect(command.mock.calls[1][0].payload).toMatchObject({text: '举个例子', parentQuestionId: 'q1'});
  expect(command.mock.calls[1][0].payload).not.toHaveProperty('segmentIds');
});

it('选中截图题后，两处追问共享真实定稿，底部合并草稿且失败后保留', async () => {
  const q = question(1);
  q.sourceKind = 'visual';
  q.kind = 'coding';
  q.versions[0].answers[0].status = 'completed';
  const live = snapshot([q, question(2)]);
  live.segments = [segment('把变量改为 n')];
  const {command} = fixture(live);
  const input = await screen.findByLabelText('手动提问') as HTMLTextAreaElement;
  click('1. 问题1修订1');
  const line = screen.getByText('把变量改为 n');
  await waitFor(() => expect(line.closest('button')?.disabled).toBe(false));
  for (const trigger of ['追问本题（1）', '追问本题']) {
    fireEvent.click(line);
    expect(screen.getByText('追问本题将包含已选 1 句')).toBeTruthy();
    expect(button('追问本题').matches(':disabled')).toBe(false);
    click(trigger);
    await screen.findByText('追问本题（0）');
    expect(command.mock.calls.at(-1)![0]).toMatchObject({type: 'Question.Ask', payload: {
      text: '把变量改为 n', parentQuestionId: 'q1', segmentIds: ['seg'],
    }});
    // 未固定时提问后默认跟随最新题，再次选回截图题。
    click('1. 问题1修订1');
  }
  fireEvent.click(line);
  fireEvent.change(input, {target: {value: '  再考虑空数组  '}});
  command.mockRejectedValueOnce(new Error('离线'));
  click('追问本题');
  await screen.findByRole('alert');
  expect(input.value).toBe('  再考虑空数组  ');
  expect(line.closest('button')?.getAttribute('aria-pressed')).toBe('true');
  click('追问本题');
  await screen.findByText('追问本题（0）');
  expect(input.value).toBe('');
  expect(command.mock.calls.at(-1)![0]).toMatchObject({type: 'Question.Ask', payload: {
    text: '把变量改为 n\n再考虑空数组', parentQuestionId: 'q1', segmentIds: ['seg'],
  }});
});

it.each(['工作台', '复盘'])('%s 可复制代码，仅复盘保留整答工具', async page => {
  const source = '**思路**\n\n~~~python\nprint(1)\n~~~';
  const live = snapshot([question(1, 1, 1, source)]);
  if (page === '工作台') {
    fixture(live);
  } else {
    fixture(undefined, [{...live, status: 'ended'}]);
    fireEvent.click(await screen.findByText('查看详情'));
  }
  fireEvent.click(await screen.findByText('复制代码'));
  await screen.findByText('已复制');
  if (page === '工作台') {
    expect(screen.queryByText(/^(查看原文|复制纯文本|复制原文)$/)).toBeNull();
    const wrap = button('折行');
    const before = wrap.getAttribute('aria-pressed');
    fireEvent.click(wrap);
    expect(wrap.getAttribute('aria-pressed')).not.toBe(before);
    expect(vi.mocked(window.shida.copyText).mock.calls).toEqual([['print(1)']]);
    return;
  }
  click('复制纯文本');
  click('复制原文');
  await waitFor(() => expect(screen.getAllByText('已复制')).toHaveLength(3));
  expect(vi.mocked(window.shida.copyText).mock.calls).toEqual([
    ['print(1)'], ['思路\nprint(1)'], [source],
  ]);
});

it('真实契约字幕替换、定稿、电平、缺口及多段提问，固定题与手动草稿保持', async () => {
  const live = snapshot([question(1), question(2)]);
  live.tracks = [running('system'), running('mic')];
  const {command, emit} = fixture(live);
  const input = await screen.findByLabelText('手动提问');
  expect(screen.queryByText('添加模拟分段')).toBeNull();
  click('1. 问题1修订1');
  click('固定');
  fireEvent.change(input, {target: {value: '待补充'}});
  emit(partial('半句'));
  emit(partial('完整临时句'));
  expect(screen.queryByText('半句')).toBeNull();
  expect(screen.getByText('完整临时句').closest('button')?.disabled).toBe(true);
  emit(audio({...header, type: 'Transcript.Finalized', committedSeq: 2, payload: segment('第二段')}));
  expect(screen.queryByText('完整临时句')).toBeNull();
  emit(audio({...header, type: 'Track.Level', payload: {source: 'system', trackEpoch: 1, level: .7}}));
  expect((screen.getByLabelText('系统声电平') as HTMLMeterElement).value).toBe(.7);
  emit(audio({...header, type: 'Transcript.Finalized', committedSeq: 3,
    payload: segment('第一段', {itemId: 'early', segmentId: 'seg-early', startMs: 1000})}));
  emit(audio({...header, type: 'Transcript.Finalized', committedSeq: 4,
    payload: segment('本人说话', {source: 'mic'})}));
  expect(screen.getByText('本人说话').closest('button')?.disabled).toBe(true);
  fireEvent.click(screen.getByText('第二段'));
  fireEvent.click(screen.getByText('第一段'));
  emit(audio({...header, type: 'Transcript.Corrected', committedSeq: 5,
    payload: segment('第二段已修订', {revision: 2})}));
  click('新题问答（2）');
  await screen.findByText('新题问答（0）');
  expect(command).toHaveBeenCalledTimes(1);
  expect(command.mock.calls[0][0].payload).not.toHaveProperty('parentQuestionId');
  expect(command.mock.calls[0][0]).toMatchObject({type: 'Question.Ask',
    payload: {text: '第一段\n第二段已修订', segmentIds: ['seg-early', 'seg']}});
  expect(screen.getByDisplayValue('待补充')).toBe(input);
  expect(button('取消固定').getAttribute('aria-pressed')).toBe('true');
  emit(audio({...header, type: 'Track.StateChanged', committedSeq: 6,
    payload: {...running('mic'), status: 'error', gapReason: '本人表达复盘将有缺口'}}));
  expect(screen.getByText('本人表达复盘将有缺口')).toBeTruthy();
  expect(screen.getByText('异常')).toBeTruthy();
  expect(screen.getByText('采集中')).toBeTruthy();
});

it('ASR-06 收起本人栏不停止，工具栏关麦保留定稿，可显式重开', async () => {
  const live = snapshot();
  live.tracks = [running('system'), running('mic')];
  live.segments = [segment('历史定稿', {source: 'mic'})];
  const {command, emit} = fixture(live);
  await screen.findByText('历史定稿');
  emit(partial('尚未定稿', 'mic'));
  click('收起本人栏');
  expect(command).not.toHaveBeenCalled();
  click('本人转写：开');
  await screen.findByRole('button', {name: '本人转写：关'});
  expect(screen.getByText('历史定稿')).toBeTruthy();
  expect(screen.queryByText('尚未定稿')).toBeNull();
  // 关闭命令已返回，但关闭之前提交的定稿才刚通过事件流送达。
  emit(audio({...header, type: 'Transcript.Finalized', committedSeq: 2,
    payload: segment('尾句', {source: 'mic', itemId: 'late'})}));
  expect(screen.getByText('尾句')).toBeTruthy();
  click('本人转写：关');
  await screen.findByRole('button', {name: '本人转写：开'});
  expect(command.mock.calls.map(([cmd]) => [cmd.type, cmd.payload])).toEqual([
    ['Track.SetTranscription', {source: 'mic', enabled: false}],
    ['Track.SetTranscription', {source: 'mic', enabled: true}],
  ]);
});

it('模拟转写按时间合并为一次提问，成功清空选区并跟随新题，不清手动草稿', async () => {
  const {command, emit} = fixture(snapshot([question(1), question(2)]));
  await screen.findByText('未开启语音识别（可在设置页配置豆包 API Key）');
  expect(screen.queryByText(first)).toBeNull();
  click('添加模拟分段');
  expect(button('新题问答（0）').hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('临时').closest('button')?.disabled).toBe(true);
  click('1. 问题1修订1');
  fireEvent.change(screen.getByLabelText('手动提问'), {target: {value: '独立草稿'}});
  fireEvent.click(screen.getByText(second));
  fireEvent.click(screen.getByText(first));
  expect(document.querySelectorAll('.bubble.sel')).toHaveLength(2);
  click('精简');
  click('完整');
  click('新题问答（2）');
  await screen.findByText('新题问答（0）');
  expect(command).toHaveBeenCalledTimes(1);
  expect(command.mock.calls[0][0].payload).not.toHaveProperty('segmentIds');
  expect(command.mock.calls[0][0]).toMatchObject({
    type: 'Question.Ask', sessionId: 'live', payload: {text: first + '\n' + second},
  });
  const next = snapshot([question(1), question(2), question(3)]);
  emit({kind: 'snapshot', snapshot: {...next, committedSeq: 2}});
  expect(screen.getByText('当前问题 3/3')).toBeTruthy();
  expect(screen.getByDisplayValue('独立草稿')).toBeTruthy();
  expect(document.querySelectorAll('.bubble.sel')).toHaveLength(0);
});

it('片段支持反选和清空，失败保留选区，重新生成不抢固定题', async () => {
  const {command, emit} = fixture(snapshot([question(1), question(2)]));
  fireEvent.click(await screen.findByText('添加模拟分段'));
  click('1. 问题1修订1');
  click('固定');
  fireEvent.click(screen.getByText(first));
  fireEvent.click(screen.getByText(first));
  expect(button('新题问答（0）').hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByText(second));
  click('清空选择');
  expect(document.querySelectorAll('.bubble.sel')).toHaveLength(0);
  fireEvent.click(screen.getByText(first));
  command.mockRejectedValueOnce(new Error('离线'));
  click('追问本题（1）');
  await screen.findByRole('alert');
  expect(document.querySelectorAll('.bubble.sel')).toHaveLength(1);
  click('追问本题（1）');
  await screen.findByText('追问本题（0）');
  expect(command.mock.calls[1][0].payload).toMatchObject({parentQuestionId: 'q1', text: first});
  expect(command.mock.calls[1][0].payload).not.toHaveProperty('segmentIds');
  emit({kind: 'snapshot', snapshot: {...snapshot([question(1), question(2), question(3)]), committedSeq: 2}});
  expect(screen.getByText('当前问题 1/3')).toBeTruthy();
  expect(button('取消固定').getAttribute('aria-pressed')).toBe('true');
});

it('UI-01 六项导航、历史筛选、详情排版、返回后保留选中行和滚动', async () => {
  const one = {...snapshot([question(1, 1, 1, '**本地回答**')]), sessionId: 'abc', status: 'ended'} as const;
  fixture(undefined, [one, {...one, sessionId: 'xyz'}]);
  const nav = await screen.findByRole('navigation');
  expect(within(nav).getAllByRole('button').map(node => node.textContent))
      .toEqual(['首页', '面试包', '面试准备', '笔试', '知识库', '设置']);
  // 标题与导航会先于列表请求完成渲染，等两行数据到达后再验证筛选。
  expect(await screen.findAllByRole('button', {name: '查看详情'})).toHaveLength(2);
  const search = screen.getByLabelText('搜索面试记录');
  fireEvent.change(search, {target: {value: 'abc'}});
  const list = screen.getByRole('table').parentElement!;
  list.scrollTop = 88;
  click('查看详情');
  expect((await screen.findByText('本地回答')).tagName).toBe('STRONG');
  // 模拟浏览器隐藏列表后重置滚动位置，杜绝仅依赖同一 DOM 节点的假通过。
  list.scrollTop = 0;
  click('返回列表');
  expect(screen.getByDisplayValue('abc')).toBe(search);
  expect(button('查看详情').closest('tr')?.getAttribute('aria-selected')).toBe('true');
  expect(list.scrollTop).toBe(88);
  expect(document.activeElement).toBe(button('查看详情'));
  click('设置');
  expect(screen.getByText('本机服务：已连接（v1.0）')).toBeTruthy();
  expect(screen.queryByText(/serviceEpoch|protocolVersion/)).toBeNull();
  expect(screen.getByText('冲突或注册失败')).toBeTruthy();
  expect(screen.getByText(/已请求 Windows.*共享前请先检查预览/)).toBeTruthy();
});

it('删除仅作用于当前筛选的勾选行，确认一次，删除失败保持记录', async () => {
  const data = ['技术一面', '技术二面', '业务面'].map((packageName, index) => ({
    ...snapshot(), status: 'ended' as const, sessionId: 's' + index, packageName,
  }));
  fixture(undefined, data);
  const api = window.shida;
  await screen.findByText('业务面');
  fireEvent.click(screen.getByLabelText(/选择 业务面/));
  fireEvent.change(screen.getByLabelText('搜索面试记录'), {target: {value: '技术'}});
  expect(screen.queryByText(/删除选中/)).toBeNull();
  fireEvent.click(screen.getByLabelText('全选当前筛选结果'));
  click('删除选中（2）'); click('取消');
  expect(api.deleteSessions).not.toHaveBeenCalled();
  click('删除选中（2）'); click('确认删除');
  await screen.findByText('没有匹配的记录');
  expect(api.deleteSessions).toHaveBeenCalledExactlyOnceWith(['s0', 's1']);
  click('清空筛选');
  expect(screen.getByText('业务面')).toBeTruthy();
  vi.mocked(api.deleteSessions).mockRejectedValueOnce(new Error('测试异常'));
  fireEvent.click(screen.getByRole('button', {name: /删除记录 业务面/})); click('确认删除');
  await screen.findByRole('alert');
  expect(screen.getByText('业务面')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: /删除记录 业务面/})); click('确认删除');
  await screen.findByText('还没有面试记录');
  expect(api.deleteSessions).toHaveBeenLastCalledWith(['s2']);
});

it('UI-02 空态引导、阻断项禁止启动，预检通过后进入工作台并可结束', async () => {
  const {command, check, off} = fixture();
  fireEvent.click(await screen.findByText('无资料快速开始'));
  await waitFor(() => expect(button('运行预检').hasAttribute('disabled')).toBe(false));
  expect(screen.getByText('本场数据边界')).toBeTruthy();
  expect(button('开始面试').hasAttribute('disabled')).toBe(true);
  check.blockers = ['已有活动会话'];
  click('运行预检');
  expect(await screen.findByText('阻断项：已有活动会话')).toBeTruthy();
  expect(button('开始面试').hasAttribute('disabled')).toBe(true);
  check.blockers = [];
  click('运行预检');
  await screen.findByText('阻断项：无');
  expect(screen.getByText('警告：仅模拟')).toBeTruthy();
  click('开始面试');
  await screen.findByText('等待第一个问题');
  expect(screen.queryByRole('navigation')).toBeNull();
  click('结束面试');
  await screen.findByText('面试记录');
  // 首页 DOM 提交和工作台 useEffect 清理分属两步，必须等退订完成再核对次数。
  await waitFor(() => expect(off).toHaveBeenCalledOnce());
  expect(command.mock.calls.map(([cmd]) => cmd.type)).toEqual([
    'Session.Preflight', 'Session.Preflight', 'Session.Start', 'Session.End',
  ]);
  expect(new Set(command.mock.calls.map(([cmd]) => cmd.commandId)).size).toBe(4);
});

it('UI-03/04 三栏、两栏、精简、折叠与热键切换不清草稿或抢走固定题', async () => {
  const initial = snapshot([question(1), question(2), question(3)]);
  const {view, control, emit, command, off} = fixture(initial);
  await screen.findByText('问题3修订1');
  const area = view.container.querySelector('.workspace')!;
  expect(area.classList.contains('three')).toBe(true);
  click('1. 问题1修订1');
  click('固定');
  const input = screen.getByLabelText('手动提问');
  fireEvent.change(input, {target: {value: '保留草稿'}});
  const answer = view.container.querySelector('.answer')!;
  answer.scrollTop = 60;
  resize(920);
  expect(area.classList.contains('two')).toBe(true);
  expect(screen.getByText('本人转写（麦克风）')).toBeTruthy();
  resize(1250);
  click('收起本人栏');
  resize(920);
  resize(1250);
  expect(area.classList.contains('two')).toBe(true);
  click('精简');
  expect(area.classList.contains('compact')).toBe(true);
  click('折叠');
  expect(area.hasAttribute('hidden')).toBe(true);
  emit({kind: 'snapshot', snapshot: {...snapshot([...initial.questions, question(4)]), committedSeq: 2}});
  await act(() => control('collapse'));
  expect(screen.getByText('当前问题 1/4')).toBeTruthy();
  expect(screen.getByDisplayValue('保留草稿')).toBe(input);
  expect(button('取消固定').getAttribute('aria-pressed')).toBe('true');
  expect(view.container.querySelector('.answer')?.scrollTop).toBe(60);
  click('返回最新');
  expect(screen.getByText('问题4修订1')).toBeTruthy();
  click('鼠标穿透');
  expect(button('鼠标穿透').getAttribute('aria-pressed')).toBe('true');
  click('紧急停止');
  expect(off).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText('手动提问')).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it('UI-04 流式排版、修订、重答、取消精确绑定当前任务；组合与普通回车不发送', async () => {
  const initial = snapshot([question(1)]);
  const {emit, command} = fixture(initial);
  const input = await screen.findByLabelText('手动提问');
  fireEvent.change(input, {target: {value: '新问题'}});
  fireEvent.keyDown(input, {key: 'Enter'});
  fireEvent.keyDown(input, {key: 'Enter', ctrlKey: true, isComposing: true});
  expect(command).not.toHaveBeenCalled();
  fireEvent.keyDown(input, {key: 'Enter', ctrlKey: true});
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  expect(command.mock.calls[0][0]).toMatchObject({type: 'Question.Ask', payload: {text: '新问题'}});
  emit(delta(initial, '**增量正文**'));
  expect(screen.getByText('增量正文').tagName).toBe('STRONG');
  click('编辑');
  fireEvent.change(screen.getByLabelText('修订问题'), {target: {value: '修订题干'}});
  click('保存修订');
  await waitFor(() => expect(screen.queryByLabelText('修订问题')).toBeNull());
  expect(command.mock.calls[1][0]).toMatchObject({type: 'Question.Edit', expectedVersion: 1,
    payload: {questionId: 'q1', text: '修订题干'}});
  emit({kind: 'snapshot', snapshot: {...snapshot([question(1, 2)]), committedSeq: 3}});
  expect(screen.queryByText('增量正文')).toBeNull();
  click('重答');
  await waitFor(() => expect(button('重答').hasAttribute('disabled')).toBe(false));
  expect(command.mock.calls[2][0]).toMatchObject({type: 'Answer.Retry', expectedVersion: 2});
  for (const [cmd] of command.mock.calls) expect(cmd.payload).not.toHaveProperty('mock');
  emit({kind: 'snapshot', snapshot: {...snapshot([question(1, 2, 2)]), committedSeq: 4}});
  click('停止生成');
  await waitFor(() => expect(command.mock.calls[3][0]).toMatchObject({
    type: 'Answer.Cancel', sessionId: 'live', payload: {taskId: 't122'},
  }));
});

it('HARD-02 合并增量不推进游标，重叠或断号请求快照，旧库仍单片追加', async () => {
  const s = snapshot([question(1)]);
  const legacy = delta(s, '甲');
  const old = project(s, legacy);
  expect(old.committedSeq).toBe(2);
  expect(old.questions[0].versions[0].answers[0].sourceText).toBe('甲');
  const merged = (fromSeq: number, deltaSeq: number, text: string) => ({
    kind: 'delta' as const,
    event: {...legacy.event, committedSeq: undefined,
      payload: {...legacy.event.payload, fromSeq, deltaSeq, delta: text}},
  });
  const first = merged(1, 2, '甲乙');
  const next = project(s, first);
  expect(next.committedSeq).toBe(1);
  expect(project(next, first)).toBe(next);
  expect(next.questions[0].versions[0].answers[0].sourceText).toBe('甲乙');
  expect(project(next, merged(2, 3, '乙丙')).needsSnapshot).toBe(true);
  const gap = merged(4, 4, '不应拼接');
  expect(project(next, gap).questions).toBe(next.questions);
  const {emit} = fixture(s);
  await screen.findByLabelText('手动提问');
  const recovered = snapshot([question(1, 1, 1, '缺口已恢复')]);
  recovered.questions[0].versions[0].answers[0].deltaSeq = 4;
  const read = vi.spyOn(window.shida, 'snapshot').mockResolvedValue(recovered);
  emit(first);
  emit(gap);
  await screen.findByText('缺口已恢复');
  expect(read).toHaveBeenCalledWith(s.sessionId);
  expect(screen.queryByText(/不应拼接/)).toBeNull();
});

it('旧服务代次、错任务、重复、跳号和终态后的增量不得改写正文', () => {
  const s = snapshot([question(1)]);
  const update = delta(s, '追加');
  const next = project(s, update);
  expect(project(next, update)).toBe(next);
  expect(project(s, {...update, event: {...update.event, serviceEpoch: 'old'}})).toBe(s);
  for (const change of [{taskId: 'old'}, {questionId: 'old'}, {questionRevision: 2},
    {answerVersionId: 'old'}, {deltaSeq: 2}]) {
    const wrong = {...update, event: {...update.event, payload: {...update.event.payload, ...change}}};
    expect(project(s, wrong).questions).toEqual(s.questions);
  }
  s.questions[0].versions[0].answers[0].status = 'cancelled';
  expect(project(s, update).questions).toEqual(s.questions);
});

it('历史回看在没有问题时也能按时间展示双轨定稿和对应译文', async () => {
  const row = snapshot();
  row.status = 'ended';
  row.segments = [segment('我的答复', {source: 'mic', startMs: 65000, segmentId: 'mic'}),
    segment('原文'), segment('未完成', {isFinal: false, segmentId: 'draft'})];
  row.translations = {seg: '已保存译文'};
  fixture(undefined, [row]);
  fireEvent.click(await screen.findByText('查看详情'));
  const panel = within((await screen.findByText('本场双轨字幕记录（2 条）')).closest('article')!);
  expect(panel.getAllByText(/^(面试官|本人)$/).map(x => x.textContent)).toEqual(['面试官', '本人']);
  for (const text of ['00:03', '原文', '已保存译文', '01:05', '我的答复']) expect(panel.getByText(text)).toBeTruthy();
  expect(panel.queryByText('未完成')).toBeNull();
  expect(screen.getByText('本场没有提问。')).toBeTruthy();
});
