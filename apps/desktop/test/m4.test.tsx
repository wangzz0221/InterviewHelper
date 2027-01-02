// @vitest-environment jsdom
/** 只用隔离的桌面桥测试真实 React 页面，不加载系统配置和屏幕内容。 */
import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {InterviewPackage} from '@shida/contracts';
import type {CaptureState} from '../src/bridge';
import {button, click, fixture, question, selectOption, snapshot} from './uiFixture';

declare const jsdom: {window: Window};
beforeEach(() => vi.stubGlobal('localStorage', jsdom.window.localStorage));
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

it('VIS-01/02/03/07 默认直发、整批、待发仅发送具名操作，无预览', async () => {
  const {command} = fixture(snapshot([question(1)]));
  await screen.findByText('单图直发');
  const api = window.shida;
  const update = vi.mocked(api.onCapture).mock.calls.at(-1)![0];
  const initial = await api.captureState();
  const change = (value: Partial<CaptureState>) => act(() => update({...initial, ...value}));
  change({timing: {grabMs: 32, submitMs: 8, base64Size: 204800}});
  expect(screen.getByText('本机 40 ms').getAttribute('data-tip')).toContain('图片编码 200 KiB');
  change({timing: {grabMs: 32, submitMs: 8, base64Size: 204800, firstMs: 1530}});
  expect(screen.getByText('首字 1.53 s').getAttribute('data-tip')).toContain('本机提交 8 ms');
  change({});
  click('全屏截图');
  click('区域截图');
  click('连续截图');
  expect(vi.mocked(api.capture).mock.calls.flat()).toEqual(['full', 'region', 'multi']);
  expect(screen.queryByText('开启本场直发')).toBeNull();
  expect(command).not.toHaveBeenCalledWith(expect.objectContaining({type: 'Session.SetGrant'}));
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
  expect(document.querySelectorAll('select')).toHaveLength(0);
  selectOption('重答代码语言', 'Go');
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

it('模型调用在同一面板选择三个型号，按需读取列表，翻译留空跟随问答', async () => {
  fixture();
  const api = window.shida;
  const saved = {...await api.llmStatus(), configured: true, maskedKey: '••••••••1234'};
  vi.mocked(api.llmStatus).mockResolvedValue(saved);
  vi.mocked(api.listLlmModels).mockResolvedValue(['answer-id', 'translation-id', 'image-id']);
  vi.mocked(api.saveLlmConfig).mockImplementation(async ({model, translationModel}) =>
    ({...saved, model, translationModel}));
  fireEvent.click(await screen.findByText('设置'));
  const card = within(await screen.findByRole('article', {name: '模型调用'}));
  await card.findByDisplayValue(saved.maskedKey);
  const thinking = card.getByLabelText<HTMLInputElement>('模型思考');
  expect(thinking.checked).toBe(false);
  expect(card.queryByText('最高')).toBeNull();
  fireEvent.click(thinking);
  expect(card.getByText('低').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(card.getByText('高'));
  expect(card.getAllByLabelText('API Key')).toHaveLength(1);
  expect(api.listLlmModels).not.toHaveBeenCalled();
  expect(card.getByPlaceholderText('留空跟随问答模型')).toBeTruthy();
  expect(card.getByPlaceholderText('留空关闭截图解题')).toBeTruthy();
  fireEvent.click(card.getByText('读取模型列表'));
  await card.findByText(/已读取 3 个模型/);
  for (const [name, value] of [['问答模型', 'answer-id'], ['翻译模型（可选）', 'translation-id'],
    ['视觉模型（可选）', 'image-id']]) {
    fireEvent.click(card.getByLabelText('选择' + name));
    fireEvent.click(card.getByRole('option', {name: value}));
    expect(card.getByLabelText<HTMLInputElement>(name).value).toBe(value);
  }
  vi.mocked(api.visionStatus).mockResolvedValue({...saved, model: 'image-id', sharedKey: true});
  fireEvent.click(card.getByText('保存'));
  await card.findByText('模型配置已保存');
  expect(api.saveLlmConfig).toHaveBeenCalledWith(expect.objectContaining({
    model: 'answer-id', translationModel: 'translation-id', visionModel: 'image-id', apiKey: undefined,
    thinkingMode: 'high',
  }));
  expect(api.saveVisionConfig).not.toHaveBeenCalled();
  expect(card.getByLabelText<HTMLInputElement>('视觉模型（可选）').value).toBe('image-id');
  fireEvent.change(card.getByLabelText('翻译模型（可选）'), {target: {value: ' '}});
  fireEvent.click(card.getByText('保存'));
  await card.findByText('模型配置已保存');
  expect(vi.mocked(api.saveLlmConfig).mock.calls.at(-1)?.[0].translationModel).toBeUndefined();
  fireEvent.change(card.getByLabelText('接口地址'), {target: {value: 'https://other.invalid/v1'}});
  expect(card.getByText('读取模型列表').matches(':disabled')).toBe(true);
  expect(card.getByLabelText<HTMLInputElement>('视觉模型（可选）').value).toBe('');
  expect(api.probeVision).not.toHaveBeenCalled();
});

it('首次配置可先读目录再选型号，搜索和保存共用一次输入，换地址立即丢弃旧密钥', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.listLlmModels).mockResolvedValue(['text-one', 'text-two', 'vl-one']);
  vi.mocked(api.saveLlmConfig).mockImplementation(async ({preset, baseUrl, model}) =>
    ({preset, baseUrl, model, configured: true, maskedKey: '••••••••test'}));
  fireEvent.click(await screen.findByText('设置'));
  const card = within(await screen.findByRole('article', {name: '模型调用'}));
  await waitFor(() => expect(card.getByLabelText('服务商').matches(':disabled')).toBe(false));
  selectOption(card.getByLabelText('服务商'), 'custom');
  fireEvent.change(card.getByLabelText('接口地址'), {target: {value: 'https://draft.invalid/v1'}});
  fireEvent.change(card.getByLabelText('API Key'), {target: {value: 'synthetic-test'}});
  fireEvent.click(card.getByText('读取模型列表'));
  await card.findByText(/已读取 3 个模型/);
  expect(api.listLlmModels).toHaveBeenCalledWith({baseUrl: 'https://draft.invalid/v1', apiKey: 'synthetic-test'});
  expect(api.saveLlmConfig).not.toHaveBeenCalled();
  const input = card.getByLabelText<HTMLInputElement>('问答模型');
  fireEvent.change(input, {target: {value: 'two'}});
  expect(card.queryByRole('option', {name: 'text-one'})).toBeNull();
  fireEvent.keyDown(input, {key: 'Enter'});
  expect(input.value).toBe('text-two');
  fireEvent.click(card.getByText('保存'));
  await card.findByText('模型配置已保存');
  expect(api.saveLlmConfig).toHaveBeenCalledWith(expect.objectContaining({model: 'text-two', apiKey: 'synthetic-test'}));
  fireEvent.change(card.getByLabelText('接口地址'), {target: {value: 'https://changed.invalid/v1'}});
  expect(card.getByLabelText<HTMLInputElement>('API Key').value).toBe('');
  expect(card.getByText('读取模型列表').matches(':disabled')).toBe(true);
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
  const card = within(screen.getByRole('group', {name: '独立视觉服务'}));
  fireEvent.click(card.getByText('测试视觉'));
  await screen.findByText('图文可用');
  fireEvent.click(card.getByText('保存视觉模型'));
  await screen.findByText('视觉模型已保存');
  expect(api.saveVisionConfig).toHaveBeenCalledWith(expect.objectContaining({
    model: 'deepseek-flash', apiKey: undefined,
  }));
  expect(api.probeLlm).not.toHaveBeenCalled();
  expect(api.saveLlmConfig).not.toHaveBeenCalled();
});

it('六个服务商均按槽位填充快速模型，自定义名称随保存结果回显', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.saveVisionConfig).mockImplementation(async ({preset, baseUrl, model, customName}) =>
    ({configured: true, preset, baseUrl, model, customName}));
  fireEvent.click(await screen.findByText('设置'));
  const rows = [
    ['qwen', 'Qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-flash', 'qwen3-vl-flash'],
    ['kimi', 'Kimi', 'https://api.moonshot.cn/v1', 'moonshot-v1-8k', 'moonshot-v1-8k-vision-preview'],
    ['glm', 'GLM', 'https://open.bigmodel.cn/api/paas/v4', 'glm-4-flash', 'glm-4v-flash'],
    ['openai', 'OpenAI', 'https://api.openai.com/v1', 'gpt-4o-mini', 'gpt-4o-mini'],
    ['deepseek', 'DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-chat', 'deepseek-flash'],
    ['custom', '自定义 API', '', '', ''],
  ];
  for (const name of ['问答服务', '独立视觉服务']) {
    if (name === '独立视觉服务') fireEvent.click(screen.getByLabelText('视觉使用独立服务'));
    const card = within(await screen.findByRole('group', {name}));
    const select = card.getByLabelText<HTMLButtonElement>('服务商');
    await waitFor(() => expect(select.matches(':disabled')).toBe(false));
    fireEvent.click(select);
    expect(screen.getAllByRole('option')).toHaveLength(6);
    fireEvent.click(select);
    expect(!!card.queryByLabelText('翻译模型（可选）')).toBe(name === '问答服务');
    for (const [value, label, url, chat, vision] of rows) {
      selectOption(select, value);
      expect(select.textContent).toBe(label);
      expect(card.getByLabelText<HTMLInputElement>('接口地址').value).toBe(url);
      expect(card.getByLabelText<HTMLInputElement>(name === '问答服务' ? '问答模型' : '视觉模型').value)
          .toBe(name === '问答服务' ? chat : vision);
      expect(!!card.queryByLabelText('服务名称')).toBe(value === 'custom');
    }
    if (name === '独立视觉服务') {
      for (const [field, value] of [['服务名称', 'SiliconFlow'], ['接口地址', 'https://test.invalid'],
        ['视觉模型', 'demo'], ['API Key', 'only-test']]) {
        fireEvent.change(card.getByLabelText(field), {target: {value}});
      }
      fireEvent.click(card.getByText('保存视觉模型'));
      await card.findByText('SiliconFlow · demo');
      expect(card.getByLabelText<HTMLInputElement>('服务名称').value).toBe('SiliconFlow');
    }
  }
});

it('VIS-03 准备页展示自定义服务名，开场无需手动授权', async () => {
  const {command} = fixture();
  const api = window.shida;
  vi.mocked(api.visionStatus).mockResolvedValue({...await api.visionStatus(), configured: true,
    preset: 'custom', customName: 'SiliconFlow'});
  fireEvent.click(await screen.findByText('去面试准备'));
  await waitFor(() => expect(button('运行预检').matches(':disabled')).toBe(false));
  expect(screen.queryByText(/视觉模型：/)).toBeNull();
  expect(screen.queryByText(/回答模型：/)).toBeNull();
  expect(screen.queryByLabelText('本场允许截图外发至视觉模型')).toBeNull();
  click('运行预检');
  await waitFor(() => expect(button('开始面试').matches(':disabled')).toBe(false));
  click('开始面试');
  await screen.findByText('单图直发');
  expect(command.mock.calls.map(([cmd]) => cmd.type)).toEqual(['Session.Preflight', 'Session.Start']);
});
