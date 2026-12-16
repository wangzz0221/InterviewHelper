// @vitest-environment jsdom
/** 只用隔离的桌面桥测试真实 React 页面，不加载系统配置和屏幕内容。 */
import {act, cleanup, fireEvent, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {InterviewPackage} from '@shida/contracts';
import type {CaptureState} from '../src/bridge';
import {button, click, fixture, question, snapshot} from './uiFixture';

declare const jsdom: {window: Window};
beforeEach(() => vi.stubGlobal('localStorage', jsdom.window.localStorage));
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

it('VIS-01/02/03/07 授权条、整批、待发仅发送具名操作，无预览', async () => {
  const {command} = fixture(snapshot([question(1)]));
  await screen.findByText('单图直发');
  const api = window.shida;
  const update = vi.mocked(api.onCapture).mock.calls.at(-1)![0];
  const initial = await api.captureState();
  const change = (value: Partial<CaptureState>) => act(() => update({...initial, ...value}));
  click('全屏截图');
  click('区域截图');
  click('连续截图');
  expect(vi.mocked(api.capture).mock.calls.flat()).toEqual(['full', 'region', 'multi']);
  change({phase: 'grant', message: 'vision.invalid (vl)'});
  expect(screen.getByText(/vision.invalid/)).toBeTruthy();
  click('开启本场直发');
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
    type: 'Session.SetGrant', sessionId: 'live', payload: {capability: 'vision_cloud', enabled: true},
  })));
  change({phase: 'collecting', queuedCount: 2});
  expect(screen.getByText('2/4')).toBeTruthy();
  click('撤回末张');
  click('发送 2 张');
  click('取消整批');
  change({phase: 'held', held: true, queuedCount: 1});
  expect(button('立即发送').matches(':disabled')).toBe(true);
  click('停止上一题并发送');
  click('丢弃');
  expect(vi.mocked(api.capture).mock.calls.slice(-5).flat()).toEqual(
      ['undo', 'send', 'cancel', 'replace', 'cancel']);
  expect(document.querySelector('.capture-bar img, .capture-bar canvas')).toBeNull();
  change({});
  click('鼠标穿透');
  click('切换目标显示器');
  expect(api.selectDisplay).toHaveBeenCalledWith(1);
});

it('VIS-06/UI-05 跟随、手动恢复、单次切换语言与记住岗位分别提交', async () => {
  const q = question(1);
  q.sourceKind = 'visual';
  q.kind = 'coding';
  Object.assign(q.versions[0].answers[0], {codeLanguage: 'Java', status: 'completed'});
  const data = {...snapshot([q]), packageId: 'p'};
  const {command, emit} = fixture(data);
  const api = window.shida;
  await screen.findByText('Java', {selector: 'strong'});
  expect(api.codingWidth).toHaveBeenCalledWith({questionId: 'q1', expand: true});
  const state = await api.windowState();
  act(() => vi.mocked(api.onWindow).mock.calls.at(-1)![0]({...state, codingWidth: true}));
  click('恢复原宽');
  expect(api.codingWidth).toHaveBeenCalledWith({questionId: 'q1', restore: true, expand: false});
  fireEvent.change(screen.getByLabelText('重答代码语言'), {target: {value: 'Go'}});
  click('改语言重答');
  expect(command).toHaveBeenCalledWith(expect.objectContaining({
    type: 'Answer.Retry', payload: {questionId: 'q1', codeLanguage: 'Go'},
  }));
  expect(api.updatePackage).not.toHaveBeenCalled();
  const pkg = {packageId: 'p', revision: 2, codeLanguage: 'Rust'} as InterviewPackage;
  vi.mocked(api.getPackage).mockResolvedValue(pkg);
  click('记为此岗位默认');
  await waitFor(() => expect(api.updatePackage).toHaveBeenCalledWith({...pkg, codeLanguage: 'Java'}));
  emit({kind: 'snapshot', snapshot: {...snapshot([q, question(2)]), committedSeq: 2}});
  expect(api.capture).toHaveBeenCalledWith('cancel');
  expect(api.codingWidth).toHaveBeenLastCalledWith({questionId: 'q2', expand: false});
});

it('LLM-03 视觉配置使用独立掩码及探测', async () => {
  fixture();
  const api = window.shida;
  const status = {...await api.visionStatus(), configured: true, maskedKey: '••••••••1234'};
  vi.mocked(api.visionStatus).mockResolvedValue(status);
  vi.mocked(api.saveVisionConfig).mockResolvedValue(status);
  vi.mocked(api.probeVision).mockResolvedValue({ok: true, message: '图文可用'});
  fireEvent.click(await screen.findByText('设置'));
  await screen.findByDisplayValue('••••••••1234');
  click('测试视觉连通性');
  await screen.findByText('图文可用');
  click('保存视觉模型');
  await screen.findByText('视觉模型已保存');
  expect(api.saveVisionConfig).toHaveBeenCalledWith(expect.objectContaining({
    model: 'qwen2.5-vl-72b-instruct', apiKey: undefined,
  }));
  expect(api.probeLlm).not.toHaveBeenCalled();
  expect(api.saveLlmConfig).not.toHaveBeenCalled();
});

it('VIS-03 准备页默认关闭，明确勾选才在启动后授权本场', async () => {
  const {command} = fixture();
  const api = window.shida;
  vi.mocked(api.visionStatus).mockResolvedValue({...await api.visionStatus(), configured: true});
  fireEvent.click(await screen.findByText('去面试准备'));
  await screen.findByText(/dashscope.aliyuncs.com/);
  const box = screen.getByLabelText('本场允许截图外发至视觉模型') as HTMLInputElement;
  expect(box.checked).toBe(false);
  fireEvent.click(box);
  await waitFor(() => expect(button('运行预检').matches(':disabled')).toBe(false));
  click('运行预检');
  await waitFor(() => expect(button('开始面试').matches(':disabled')).toBe(false));
  click('开始面试');
  await screen.findByText('单图直发');
  expect(command.mock.calls.map(([cmd]) => cmd.type).slice(-2)).toEqual(['Session.Start', 'Session.SetGrant']);
});
