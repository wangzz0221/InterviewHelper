// @vitest-environment jsdom
/** 使用真实工作台和首页，隔离本机服务，核验受保护窗口内的阅读交互。 */
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import {HotkeyEditor} from '../src/renderer/HotkeyEditor';
import {DEFAULT_KEYS} from '../src/hotkeys';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {click, fixture, question, snapshot} from './uiFixture';

declare const jsdom: {window: Window};
it('录制时拦截裸键和已绑定的截图组合，允许修改及单条还原', () => {
  render(<HotkeyEditor keys={DEFAULT_KEYS}/>);
  const button = screen.getByLabelText('录制紧急停止');
  fireEvent.click(button);
  fireEvent.keyDown(button, {key: 'p'});
  expect(screen.getByText(/至少需要一个修饰键/)).toBeTruthy();
  fireEvent.keyDown(button, {key: 'F', ctrlKey: true, shiftKey: true});
  expect(screen.getByText(/快捷键重复/)).toBeTruthy();
  fireEvent.keyDown(button, {key: 'p', altKey: true});
  expect(button.textContent).toBe('Alt+P');
  fireEvent.click(within(button.parentElement!).getByText('恢复默认'));
  expect(button.textContent).toBe('Ctrl+Alt+X');
});
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('精简工作台在原窗口阅读稿件，调字号和回顶期间仍接收问答，可用 Esc 或按钮关闭', async () => {
  const initial = snapshot();
  const {view, emit, off} = fixture(initial);
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const read = vi.spyOn(window.shida, 'getSessionIntro')
      .mockResolvedValue({text: '**我的经历**', source: 'package'});
  await screen.findByLabelText('手动提问');
  click('精简');
  expect(screen.getByRole('button', {name: '自我介绍'}).textContent).toContain('自我介绍');
  click('自我介绍');
  const dialog = screen.getByRole('dialog', {name: '自我介绍'});
  expect(view.container.querySelector('.workspace.compact')?.contains(dialog)).toBe(true);
  expect((await within(dialog).findByText('我的经历')).tagName).toBe('STRONG');
  expect(read).toHaveBeenCalledWith(initial.sessionId);
  const body = dialog.querySelector<HTMLElement>('.scroll')!;
  const original = parseInt(body.style.fontSize, 10);
  click('A+');
  expect(parseInt(body.style.fontSize, 10)).toBeGreaterThan(original);
  click('A-');
  expect(parseInt(body.style.fontSize, 10)).toBe(original);
  body.scrollTo = vi.fn();
  click('返回顶部');
  expect(body.scrollTo).toHaveBeenCalledWith({top: 0, behavior: 'smooth'});
  emit({kind: 'snapshot', snapshot: {...snapshot([question(1)]), committedSeq: initial.committedSeq + 1}});
  expect(off).not.toHaveBeenCalled();
  fireEvent.keyDown(window, {key: 'Escape'});
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findByText('问题1修订1')).toBeTruthy();
  click('自我介绍');
  await screen.findByText('我的经历');
  click('关闭');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it('首页按面试包名筛选，行内仅保留详情和删除，勾选后仍支持批量导出', async () => {
  const row = {...snapshot(), status: 'ended' as const};
  fixture(undefined, [row, {...row, sessionId: 'second', packageName: '平台开发'}]);
  await screen.findByText('平台开发');
  const table = within(screen.getByRole('table'));
  expect(table.getByRole('columnheader', {name: '面试包'})).toBeTruthy();
  expect(table.getByText('自由练习')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('搜索面试记录'), {target: {value: '平台'}});
  expect(table.queryByText('自由练习')).toBeNull();
  expect(table.getAllByRole('button')).toHaveLength(2);
  expect(table.getByRole('button', {name: '查看详情'})).toBeTruthy();
  expect(table.getByRole('button', {name: /删除记录 平台开发/})).toBeTruthy();
  fireEvent.click(table.getByLabelText(/选择 平台开发/));
  expect(screen.getByText('批量导出 MD（1）')).toBeTruthy();
  expect(screen.getByText('批量导出 JSON（1）')).toBeTruthy();
});

it('面试准备页隐藏模型显示、支持编辑默认回答规则并将预检结果放入底栏', async () => {
  fixture();
  const api = window.shida;
  fireEvent.click(await screen.findByText('去面试准备'));
  await screen.findByText(/系统默认规则（默认生效/);
  expect(screen.getByRole('button', {name: '中文作答'}).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByLabelText<HTMLInputElement>(/先给 80–160 字口语化短答结论/).checked).toBe(true);
  expect(screen.queryByText(/视觉模型：/)).toBeNull();
  expect(screen.queryByText(/回答模型：/)).toBeNull();
  fireEvent.click(screen.getByText(/系统默认规则（默认生效/));
  fireEvent.change(screen.getByLabelText('系统默认规则'), {target: {value: '自定义规则'}});
  const prefCard = within(screen.getByRole('article', {name: '回答偏好'}));
  fireEvent.click(prefCard.getByRole('button', {name: '保存'}));
  await screen.findByText('回答偏好已保存');
  expect(api.saveAnswerRules).toHaveBeenCalledWith({rules: '自定义规则'});
  await screen.findByText(/系统默认规则（已自定义/);
  fireEvent.click(prefCard.getByRole('button', {name: '恢复默认规则'}));
  await screen.findByText('已恢复系统默认规则');
  expect(api.saveAnswerRules).toHaveBeenLastCalledWith({reset: true});
  const footer = within(screen.getByRole('contentinfo'));
  expect(footer.getByText('预检结果')).toBeTruthy();
  expect(footer.getByText('仅文字练习')).toBeTruthy();
});
