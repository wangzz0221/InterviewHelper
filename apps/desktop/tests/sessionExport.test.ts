/** 用合成快照、隔离目录和模拟的原生对话框核验导出边界。 */
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Snapshot} from '@shida/contracts';
import type {WebContents} from 'electron';
import {expect, it, vi} from 'vitest';
import {formatSessionJson, formatSessionMarkdown, safeExportFileName, writeUniqueFile} from '../src/main/sessionExport';
import {registerIpc, SessionRoute} from '../src/main/ipc';
import {CoreSupervisor} from '../src/main/coreSupervisor';
import type {WindowManager} from '../src/main/windowManager';

const electron = vi.hoisted(() => ({
  ipcMain: {handle: vi.fn(), on: vi.fn()}, clipboard: {writeText: vi.fn()},
  BrowserWindow: {fromWebContents: () => ({})},
  dialog: {showSaveDialog: vi.fn(), showOpenDialog: vi.fn()},
}));
vi.mock('electron', () => electron);

function fixture(): Snapshot {
  const common = {sessionId: 'abcdefgh123', trackEpoch: 1, itemId: 'i', revision: 1,
    endMs: 70000, occurredAt: '', isFinal: true};
  const citation = {citationIndex: 1, chunkId: 'c', documentId: 'd', versionId: 'v',
    documentTitle: '简历', titlePath: '', docKind: 'resume', channel: 'fts', score: 1,
    snippet: '摘要', conflictNote: '年份冲突'} as const;
  return {
    sessionId: common.sessionId, scenario: '技术', packageName: '包名:\n---', status: 'ended',
    startedAt: '2026-01-02T10:00:00', endedAt: '2026-01-02T10:02:00', questionCount: 2,
    triggerMode: 'manual', committedSeq: 1, serviceEpoch: '内部纪元', grants: [], tracks: [],
    translation: {enabled: true, targetLanguage: 'zh-CN', source: 'system'}, translations: {a: '你好'},
    segments: [
      {...common, source: 'mic', segmentId: 'b', startMs: 61000, text: '您好'},
      {...common, source: 'system', segmentId: 'a', startMs: 1000, text: 'Hello'},
      {...common, source: 'mic', segmentId: 'x', startMs: 0, text: '草稿', isFinal: false},
    ],
    questions: [{questionId: 'q', versions: []}, {
      questionId: 'p', kind: 'followup', triggerSource: 'manual', parentQuestionId: 'q',
      versions: [{questionVersionId: 'v', questionRevision: 2, text: '为什么？', answers: [{
        questionId: 'p', questionVersionId: 'v', questionRevision: 2, answerVersionId: 'a',
        taskId: 't', attempt: 3, deltaSeq: 1, status: 'completed', codeLanguage: 'Rust',
        contentFormat: 'markdown', sourceText: '正文 C:\\Users\\private /Users/alice/secret 接口 /api/v1/users\napi_key=secret',
        promptSnapshot: {system: '内部指令', oneShotInstruction: '简洁'},
        citations: [citation, {...citation, revoked: true, snippet: '禁止泄漏', documentTitle: '禁用标题'}],
      }]}],
    }],
    candidates: [{sessionId: common.sessionId, candidateId: 'k', text: '候选', kind: 'general',
      segmentIds: [], evidencePreview: [], status: 'pending', createdAt: ''}],
  };
}

it('安全转义场次信息，按定稿时间关联译文和追问', () => {
  const md = formatSessionMarkdown(fixture());
  expect(md).toMatch(/^---\nexport_schema: shida-interview-export\/v1\n/);
  expect(md).toContain('package_name: "包名:\\n---"');
  expect(md).toContain('duration_seconds: 120');
  expect(md).toContain('segment_count: 2');
  expect(md.match(/^## .+$/gm)).toEqual(['## 场次概览', '## 双轨对话时间线', '## 问答与追问记录', '## 未展开的候选问题']);
  expect(md).toContain('[00:01] 面试官：Hello\n> 译文：你好\n\n[01:01] 本人：您好');
  expect(md).toContain('父题：第 1 题');
  expect(md).toContain('AI 回答 3 · completed · Rust');
  expect(formatSessionMarkdown({...fixture(), candidates: []})).not.toContain('未展开');
});

it('结构化导出保留版本和题号，两种格式均隔离内部信息', () => {
  const json = formatSessionJson(fixture());
  expect(JSON.parse(json)).toMatchObject({
    schemaVersion: 'shida-export-v1', session: {durationSeconds: 120},
    timeline: [{translation: '你好'}, {source: 'mic'}], candidates: [{text: '候选'}],
    questions: [{number: 1}, {parentNumber: 1, versions: [{questionRevision: 2, answers: [{attempt: 3}]}]}],
  });
  for (const output of [json, formatSessionMarkdown(fixture())]) {
    expect(output).not.toMatch(/草稿|serviceEpoch|内部纪元|promptSnapshot|内部指令|禁止泄漏|禁用标题|private|secret/);
    for (const item of ['简洁', '[已撤销资料]', '年份冲突', '摘要', '正文', '/api/v1/users', 'followup', 'manual']) {
      expect(output).toContain(item);
    }
  }
});

it('文件名剔除设备名、非法字符和尾随点空格，限制长度', () => {
  for (const scenario of ['CON', 'prn', 'AUX', 'NUL', 'COM1', 'LPT9.txt']) {
    expect(safeExportFileName({...fixture(), scenario: scenario + '.. '}, 'md'))
        .toBe('20260102-1000-_' + scenario + '-abcdefgh.md');
  }
  const name = safeExportFileName({...fixture(), scenario: 'a\\/:*?"<>|\x01' + '长'.repeat(500)}, 'json');
  expect(name).not.toMatch(/[\\/:*?"<>|\x00-\x1f]/);
  expect(name.length).toBeLessThan(100);
});

it('独占创建并依次追加序号，保留原文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shida-export-'));
  try {
    for (const suffix of ['', '-2', '-3']) {
      expect(await writeUniqueFile(dir, 'a.md', '内容' + suffix)).toBe(join(dir, 'a' + suffix + '.md'));
    }
    expect(await readFile(join(dir, 'a.md'), 'utf8')).toBe('内容');
  } finally {
    await rm(dir, {recursive: true});
  }
});

function setup() {
  const url = 'file:///shida';
  const contents = {mainFrame: {url}} as unknown as WebContents;
  const core = new CoreSupervisor(() => {});
  const snapshot = vi.spyOn(core, 'snapshot').mockResolvedValue(fixture());
  registerIpc(contents, url, {} as WindowManager, undefined, core, new SessionRoute(core));
  const handlers = new Map<string, (event: unknown, value: unknown) => Promise<unknown>>(
      electron.ipcMain.handle.mock.calls.map(([name, handler]) => [name, handler]));
  const event = {sender: contents, senderFrame: contents.mainFrame};
  return {snapshot, copy: (id: unknown) => handlers.get('history:copyMarkdown')!(event, id),
    save: (input: unknown) => handlers.get('history:export')!(event, input)};
}

it('拒绝非法参数，精确控制剪贴板上限', async () => {
  const {snapshot, copy, save} = setup();
  for (const value of [null, {sessionIds: [], format: 'md'}, {sessionIds: ['a', '../'], format: 'md'},
    {sessionIds: ['a'], format: 'txt'}]) await expect(save(value)).rejects.toThrow();
  await expect(copy('../')).rejects.toThrow();
  expect(snapshot).not.toHaveBeenCalled();
  const s = fixture();
  s.segments[0].text += '长'.repeat(524288 - formatSessionMarkdown(s).length);
  snapshot.mockResolvedValue(s);
  expect(await copy('a')).toEqual({copied: true, charCount: 524288});
  s.segments[0].text += '长';
  expect(await copy('a')).toEqual({copied: false, truncated: true, charCount: 524289});
  expect(electron.clipboard.writeText).toHaveBeenCalledTimes(1);
});

it('去重后单场可取消，批量只返回数量且不覆盖', async () => {
  const {save} = setup();
  electron.dialog.showSaveDialog.mockResolvedValue({canceled: true});
  expect(await save({sessionIds: ['a', 'a'], format: 'md'})).toEqual({exported: 0, canceled: true});
  const dir = await mkdtemp(join(tmpdir(), 'shida-batch-'));
  try {
    electron.dialog.showOpenDialog.mockResolvedValue({filePaths: [dir], canceled: false});
    expect(await save({sessionIds: ['a', 'b', 'b'], format: 'json'})).toEqual({exported: 2, canceled: false});
    expect(await readdir(dir)).toHaveLength(2);
  } finally {
    await rm(dir, {recursive: true});
  }
});
