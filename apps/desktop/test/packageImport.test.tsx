// @vitest-environment jsdom
/** 隔离图像解码与模型，核对直接填入草稿、单步撤销、数量边界与图片释放。 */
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {InterviewPackage} from '@shida/contracts';
import {afterEach, expect, it, vi} from 'vitest';
import {PackageImport} from '../src/renderer/PackageImport';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(vision = true) {
  const status = {configured: true, baseUrl: 'https://example.org/v1', model: 'chat'};
  const extractPackage = vi.fn().mockResolvedValue({
    company: '新公司',
    role: '开发',
    cleanJd: '新增',
    suggestedTerms: [{term: 'go'}, {term: 'Redis'}, {term: 'GRPO'}, {term: 'RAG'}, {term: 'rag'}],
  });
  vi.stubGlobal('shida', {
    llmStatus: async () => status,
    extractPackage,
    visionStatus: async () => ({...status, configured: vision, model: 'vision'}),
  });
  const patch = vi.fn();
  const pkg = {company: '手写', rawJd: '原文', glossary: [{term: 'GRPO'}]} as InterviewPackage;
  render(<PackageImport {...{pkg, patch}}/>);
  return {patch, extractPackage};
}

it('上传控件位于文本框下方与提取按钮并列，提取后直接填入并支持撤销', async () => {
  const {patch, extractPackage} = setup();
  const textarea = screen.getByLabelText('岗位文字');
  const upload = screen.getByLabelText(/上传截图/);
  const extractBtn = screen.getByRole('button', {name: 'AI 一键提取'});
  expect(upload.closest('.pack-import-actions')).toBe(extractBtn.closest('.pack-import-actions'));
  expect(textarea.compareDocumentPosition(extractBtn.closest('.pack-import-actions')!)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText(/发送至/)).toBeNull();

  fireEvent.change(textarea, {target: {value: 'JD'}});
  expect(extractPackage).not.toHaveBeenCalled();
  fireEvent.click(extractBtn);

  await screen.findByText(/已自动填入 3 项岗位信息，新增 1 个专业术语（未保存）/);
  expect(screen.queryByText('应用所选')).toBeNull();
  expect(screen.queryByText(/发送至/)).toBeNull();
  expect(patch).toHaveBeenCalledWith({
    company: '新公司',
    role: '开发',
    rawJd: '原文\n\n新增',
    glossary: [{term: 'GRPO'}, {term: 'RAG'}],
  });

  fireEvent.click(screen.getByRole('button', {name: '撤销本次填入'}));
  expect(patch).toHaveBeenLastCalledWith({
    company: '手写',
    role: undefined,
    rawJd: '原文',
    glossary: [{term: 'GRPO'}],
  });
  expect(screen.queryByText('撤销本次填入')).toBeNull();
});

it.each([true, false])('粘贴与上传共用四张限额，提取或清空释放图片，视觉配置 %s', async vision => {
  const {patch, extractPackage} = setup(vision);
  const drawImage = vi.fn();
  vi.stubGlobal('createImageBitmap', async () => ({width: 3200, height: 800, close: vi.fn()}));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      {drawImage, fillRect: vi.fn()} as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9j/QUJD');
  const file = new File(['x'], 'x.webp', {type: 'image/webp'});
  const paste = () => fireEvent.paste(screen.getByLabelText('岗位文字'), {clipboardData: {files: [file]}});
  paste();
  await screen.findByText(/上传截图 \(1\/4\)/);
  fireEvent.change(screen.getByLabelText(/上传截图/), {target: {files: [file, file, file]}});
  await screen.findByText(/上传截图 \(4\/4\)/);
  paste();
  expect(screen.getByText(/最多添加/)).toBeTruthy();
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1600, 400);
  expect(screen.queryByText(/发送至/)).toBeNull();

  fireEvent.click(screen.getByRole('button', {name: 'AI 一键提取'}));
  if (vision) {
    await screen.findByText('撤销本次填入');
    expect(extractPackage.mock.calls[0][0].images).toHaveLength(4);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/\(4\/4\)/)).toBeNull();
    expect(screen.queryByLabelText(/移除截图/)).toBeNull();
  } else {
    await screen.findByText('请先在设置中配置视觉模型');
    expect(extractPackage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', {name: '清空'}));
    await waitFor(() => expect(screen.queryByLabelText(/移除截图/)).toBeNull());
    expect(patch).not.toHaveBeenCalled();
  }
});
