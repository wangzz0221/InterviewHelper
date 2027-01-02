// @vitest-environment jsdom
/** 隔离图像解码与模型，核对用户触发、数量边界和草稿改动。 */
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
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
  const extractPackage = vi.fn().mockResolvedValue({company: '新公司', role: '开发',
    cleanJd: '新增', suggestedTerms: [{term: 'go'}, {term: 'RAG'}, {term: 'rag'}, {term: 'RL'}]});
  vi.stubGlobal('shida', {llmStatus: async () => status, extractPackage,
    visionStatus: async () => ({...status, configured: vision, model: 'vision'})});
  const patch = vi.fn();
  const pkg = {company: '手写', rawJd: '原文', glossary: [{term: 'Go'}]} as InterviewPackage;
  render(<PackageImport {...{pkg, patch}}/>);
  return {patch, extractPackage};
}

it('显式提取后只应用勾选字段和新术语，默认追加', async () => {
  const {patch, extractPackage} = setup();
  fireEvent.change(screen.getByLabelText('岗位文字'), {target: {value: 'JD'}});
  await screen.findByText(/example.org · chat/);
  expect(extractPackage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('AI 一键提取'));
  fireEvent.click(await screen.findByLabelText('岗位'));
  fireEvent.click(screen.getByLabelText('完整 JD'));
  fireEvent.click(screen.getByLabelText('RAG'));
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('应用所选'));
  expect(patch).toHaveBeenCalledWith({role: '开发', rawJd: '原文\n\n新增',
    glossary: [{term: 'Go'}, {term: 'RAG'}]});
});

it.each([true, false])('粘贴与上传共用四张限额，取消释放图片，视觉配置 %s', async vision => {
  const {patch, extractPackage} = setup(vision);
  const drawImage = vi.fn();
  vi.stubGlobal('createImageBitmap', async () => ({width: 3200, height: 800, close: vi.fn()}));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      {drawImage, fillRect: vi.fn()} as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9j/QUJD');
  const file = new File(['x'], 'x.webp', {type: 'image/webp'});
  const paste = () => fireEvent.paste(screen.getByLabelText('岗位文字'), {clipboardData: {files: [file]}});
  paste();
  await screen.findByText(/1\/4/);
  fireEvent.change(screen.getByLabelText(/上传截图/), {target: {files: [file, file, file]}});
  await screen.findByText(/4\/4/);
  paste();
  expect(screen.getByText(/最多添加/)).toBeTruthy();
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1600, 400);
  await screen.findByText(vision ? /example.org · vision/ : /配置视觉模型/);
  fireEvent.click(screen.getByText('AI 一键提取'));
  if (vision) {
    await screen.findByText('应用所选');
    expect(extractPackage.mock.calls[0][0].images).toHaveLength(4);
  } else {
    expect(extractPackage).not.toHaveBeenCalled();
  }
  fireEvent.click(screen.getByText('取消导入'));
  await screen.findByText(/example.org · chat/);
  expect(screen.getByText(/0\/4/)).toBeTruthy();
  expect(patch).not.toHaveBeenCalled();
});
