// @vitest-environment jsdom
/** 智能整理的可选授权、预览和应用走真实页面，只替换具名 IPC。 */
import {cleanup, fireEvent, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {DocumentSummary} from '@shida/contracts';
import {button, click, fixture, selectOption} from './uiFixture';

declare const jsdom: {window: Window};
beforeEach(() => vi.stubGlobal('localStorage', jsdom.window.localStorage));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const doc: DocumentSummary = {
  documentId: 'd', versionId: 'v', title: '面试题库', docKind: 'qa', fileName: '资料.txt',
  charCount: 20, chunkCount: 1, parseStatus: 'fts_ready', cloudConsent: false,
  createdAt: '', updatedAt: '', structureRevision: 1, structureMode: 'local', pointCount: 1, questionCount: 1,
};

it('智能整理默认关闭，明确选择后显示目标，预览时按纯文本对照，应用不提交正文', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.llmStatus).mockResolvedValue({...await api.llmStatus(), configured: true});
  vi.mocked(api.listDocuments).mockResolvedValueOnce([]).mockResolvedValue([doc]);
  vi.mocked(api.importTextDocument).mockResolvedValue(doc);
  const text = 'Redis\n<script>资料</script>';
  vi.mocked(api.organizeDocument).mockImplementation(async input => ({
    jobId: input.commandId, documentId: 'd', status: 'preview', total: 1, completed: 1, message: '',
    view: {source: text, mode: 'ai', revision: 2, digest: 'test', nodes: [
      {kind: 'heading', start: 0, end: 6, level: 1, text: 'Redis\n'},
      {kind: 'paragraph', start: 6, end: 25, level: 0, text: '<script>资料</script>'},
    ]},
  }));
  vi.mocked(api.structureAction).mockImplementation(async input => ({
    ...input, status: 'done' as const, total: 0, completed: 0, message: '',
  }));
  fireEvent.click(await screen.findByText('知识库'));
  const box = await screen.findByLabelText<HTMLInputElement>('AI 智能整理');
  expect(box.checked).toBe(false);
  await waitFor(() => expect(box.matches(':disabled')).toBe(false));
  click('粘贴文字');
  fireEvent.change(screen.getByLabelText('粘贴文本'), {target: {value: text}});
  fireEvent.click(box);
  expect(screen.getByText(/api.deepseek.com.*可能产生费用/)).toBeTruthy();
  expect(api.organizeDocument).not.toHaveBeenCalled();
  click('粘贴文本入库');
  await screen.findByText('提取正文逐字校验通过');
  expect(screen.getByText('AI 解析完成，待应用').closest('[role=status]')).toBeTruthy();
  expect(screen.getByRole('navigation', {name: '资料目录'})).toBeTruthy();
  expect(api.organizeDocument).toHaveBeenCalledTimes(1);
  expect(api.structureAction).not.toHaveBeenCalled();
  expect(api.setDocumentConsent).not.toHaveBeenCalled();
  click('对照查看');
  expect(screen.queryByLabelText('资料目录')).toBeNull();
  expect(screen.getByLabelText('原始提取正文').textContent).toBe(text);
  expect(screen.getByLabelText('整理正文').querySelector('script')).toBeNull();
  click('Markdown');
  expect(screen.queryByLabelText('资料目录')).toBeNull();
  expect(screen.getByLabelText('Markdown 源码').textContent).toContain('# Redis');
  click('原始正文');
  expect(screen.queryByLabelText('资料目录')).toBeNull();
  click('整理结果');
  expect(screen.getByLabelText('资料目录')).toBeTruthy();
  click('应用并更新全文索引');
  await screen.findByText(/AI 解析已应用，全文索引已更新/);
  expect(api.structureAction).toHaveBeenCalledExactlyOnceWith(
    {jobId: expect.any(String), documentId: 'd', action: 'apply'});
  expect(api.rebuildIndex).not.toHaveBeenCalled();
});

it('旧资料本地预览不使用回答模型，切换为单份试搜仅发送对应版本', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.listDocuments).mockResolvedValue([doc, {...doc, documentId: 'x', versionId: 'y', title: '其它'}]);
  vi.mocked(api.searchLibrary).mockResolvedValue([]);
  vi.mocked(api.organizeDocument).mockImplementation(async input => ({
    documentId: input.documentId, jobId: input.commandId, status: 'working', total: 2, completed: 1, message: '',
  }));
  vi.mocked(api.structureAction).mockResolvedValue({jobId: 'j', documentId: 'd',
    status: 'cancelled', total: 2, completed: 1, message: ''});
  fireEvent.click(await screen.findByText('知识库'));
  await waitFor(() => expect(button('本地解析').matches(':disabled')).toBe(false));
  click('本地解析');
  await screen.findByText('已完成 1 / 2');
  expect(api.organizeDocument).toHaveBeenCalledWith(expect.objectContaining({useAi: false, revision: 1}));
  click('取消处理');
  expect(api.structureAction).toHaveBeenCalledWith(expect.objectContaining({action: 'cancel'}));
  await screen.findByText(/已取消处理/);
  click('检索试搜');
  selectOption('试搜范围', 'doc:v');
  fireEvent.change(screen.getByLabelText('查询词'), {target: {value: 'Redis'}});
  click('试搜');
  await waitFor(() => expect(api.searchLibrary).toHaveBeenCalledWith({query: 'Redis', documentVersionIds: ['v']}));
});

it('删除使用顶层模态框，默认取消，退出后只有明确确认才删除选中资料', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.listDocuments).mockResolvedValue([doc]);
  fireEvent.click(await screen.findByText('知识库'));
  await waitFor(() => expect(button('删除资料').matches(':disabled')).toBe(false));
  click('删除资料');
  const modal = screen.getByRole<HTMLDialogElement>('dialog', {name: '删除资料'});
  expect(modal.open).toBe(true);
  expect(modal.textContent).toContain('面试题库');
  expect(document.activeElement).toBe(button('取消'));
  fireEvent(modal, new Event('cancel', {cancelable: true}));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.deleteDocument).not.toHaveBeenCalled();
  click('删除资料');
  click('确认删除');
  await waitFor(() => expect(api.deleteDocument).toHaveBeenCalledExactlyOnceWith('d'));
});

it('AI 服务异常会说明整理失败，不应用未确认的内容', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.listDocuments).mockResolvedValue([doc]);
  vi.mocked(api.llmStatus).mockResolvedValue({...await api.llmStatus(), configured: true});
  vi.mocked(api.organizeDocument).mockRejectedValueOnce(new Error('private response'));
  vi.mocked(api.structureAction).mockRejectedValueOnce(new Error('no such job'));
  fireEvent.click(await screen.findByText('知识库'));
  await waitFor(() => expect(button('AI 解析').matches(':disabled')).toBe(false));
  click('AI 解析');
  await screen.findByText(/未能取得整理结果/);
  expect(screen.queryByText(/private response/)).toBeNull();
  expect(api.structureAction).not.toHaveBeenCalledWith(expect.objectContaining({action: 'apply'}));
});

it('文件在本地完成解析后先显示处理量，保留本地解析不触发模型', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.llmStatus).mockResolvedValue({...await api.llmStatus(), configured: true});
  vi.mocked(api.listDocuments).mockResolvedValueOnce([]).mockResolvedValue([doc]);
  vi.mocked(api.pickAndImportDocument).mockResolvedValue(doc);
  fireEvent.click(await screen.findByText('知识库'));
  const box = await screen.findByLabelText<HTMLInputElement>('AI 智能整理');
  await waitFor(() => expect(box.matches(':disabled')).toBe(false));
  fireEvent.click(box);
  click('选择文件导入');
  await screen.findByText(/约 20 字/);
  expect(api.organizeDocument).not.toHaveBeenCalled();
  click('仅保留本地解析');
  await screen.findByRole('heading', {name: '面试题库'});
  expect(api.organizeDocument).not.toHaveBeenCalled();
});

it('问答模型暂时不可读时仍能勾选，重新检测后恢复，资料刷新也重查配置', async () => {
  fixture();
  const api = window.shida;
  const saved = {...await api.llmStatus(), configured: true};
  vi.mocked(api.llmStatus).mockRejectedValue(new Error('offline'));
  fireEvent.click(await screen.findByText('知识库'));
  const box = await screen.findByLabelText<HTMLInputElement>('AI 智能整理');
  await waitFor(() => expect(box.matches(':disabled')).toBe(false));
  fireEvent.click(box);
  await screen.findByText(/未能读取问答模型/);
  expect(box.checked).toBe(true);
  vi.mocked(api.llmStatus).mockResolvedValue(saved);
  click('重新检测');
  await screen.findByText(/api.deepseek.com.*可能产生费用/);
  const before = vi.mocked(api.llmStatus).mock.calls.length;
  click('刷新');
  await waitFor(() => expect(api.llmStatus).toHaveBeenCalledTimes(before + 1));
  expect(box.checked).toBe(true);
  expect(api.organizeDocument).not.toHaveBeenCalled();
});

it('勾选后导入 Markdown 仍走本地解析，不预览外发，不触发问答模型', async () => {
  fixture();
  const api = window.shida;
  const md = {...doc, fileName: '笔记.MD'};
  vi.mocked(api.llmStatus).mockResolvedValue({...await api.llmStatus(), configured: true});
  vi.mocked(api.listDocuments).mockResolvedValueOnce([]).mockResolvedValue([md]);
  vi.mocked(api.pickAndImportDocument).mockResolvedValue(md);
  fireEvent.click(await screen.findByText('知识库'));
  const box = await screen.findByLabelText('AI 智能整理');
  await waitFor(() => expect(box.matches(':disabled')).toBe(false));
  fireEvent.click(box);
  click('选择文件导入');
  await screen.findByText(/已按 Markdown 结构在本地解析/);
  expect(screen.queryByText('开始 AI 解析')).toBeNull();
  expect(screen.queryByText('AI 解析')).toBeNull();
  expect(api.organizeDocument).not.toHaveBeenCalled();
});

it('没有问答模型时允许勾选导入，保留资料并明确说明没有外发', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.listDocuments).mockResolvedValueOnce([]).mockResolvedValue([doc]);
  vi.mocked(api.pickAndImportDocument).mockResolvedValue(doc);
  fireEvent.click(await screen.findByText('知识库'));
  const box = await screen.findByLabelText<HTMLInputElement>('AI 智能整理');
  await waitFor(() => expect(box.matches(':disabled')).toBe(false));
  fireEvent.click(box);
  expect(box.checked).toBe(true);
  await screen.findByText(/尚未配置问答模型/);
  click('选择文件导入');
  await screen.findByText(/已在本地导入，未发送资料/);
  expect(api.organizeDocument).not.toHaveBeenCalled();
});

it('已应用 AI 的资料显示标记，支持再次解析，Markdown 使用验证后的排版', async () => {
  fixture();
  const api = window.shida;
  const pdf = {...doc, fileName: '简历.pdf', structureMode: 'ai' as const, structureRevision: 3};
  vi.mocked(api.llmStatus).mockResolvedValue({...await api.llmStatus(), configured: true});
  vi.mocked(api.listDocuments).mockResolvedValue([pdf]);
  vi.mocked(api.organizeDocument).mockImplementation(async input => ({
    jobId: input.commandId, documentId: 'd', status: 'preview', total: 1, completed: 1, message: '',
    view: {source: '项目\n经历', mode: 'ai', revision: 4, digest: 'test', nodes: [
      {kind: 'heading', start: 0, end: 5, level: 11, text: '项目\n经历', markdown: '########### 项目经历'},
    ]},
  }));
  vi.mocked(api.structureAction).mockRejectedValue(new Error('test'));
  fireEvent.click(await screen.findByText('知识库'));
  await screen.findByText('已 AI 解析');
  await waitFor(() => expect(button('再次 AI 解析').matches(':disabled')).toBe(false));
  click('再次 AI 解析');
  await screen.findByText('AI 解析完成，待应用');
  expect(api.organizeDocument).toHaveBeenCalledWith(expect.objectContaining({useAi: true, revision: 3}));
  click('Markdown');
  expect(screen.getByLabelText('Markdown 源码').textContent).toBe('########### 项目经历');
  click('原始正文');
  expect(screen.getByLabelText('原始提取正文').textContent).toBe('项目\n经历');
});
