// @vitest-environment jsdom
/** 覆盖桌面真实页面与事件投影；只替换 Electron 桥，所有外发操作均由测试捕获。 */
import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react';
import type {Citation, DocumentSummary, InterviewPackage, QuestionCandidate} from '@shida/contracts';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {header, segment} from './audioFixtures';
import {button, click, fixture, question, snapshot} from './uiFixture';

declare const jsdom: {window: Window};
beforeEach(() => vi.stubGlobal('localStorage', jsdom.window.localStorage));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const doc: DocumentSummary = {
  documentId: 'd', versionId: 'v', title: '项目手册', docKind: 'project', fileName: '资料.md',
  charCount: 321, chunkCount: 1, parseStatus: 'fts_ready', cloudConsent: true, createdAt: '', updatedAt: '',
};
const citation: Citation = {
  documentId: 'd', versionId: 'v', documentTitle: '项目手册', docKind: 'project',
  chunkId: 'c', citationIndex: 1, titlePath: '实验', pageNumber: 2, snippet: '召回率提升 9%',
  score: .79, channel: 'hybrid', conflictNote: '单位不一致',
};
const pack: InterviewPackage = {
  packageId: 'p', versionId: 'v1', revision: 1, updatedAt: '', name: '通用面试', company: '',
  role: '', level: '', rawJd: '', defaultTriggerMode: 'auto', codeLanguage: '', documentVersionIds: [],
  projectCards: [], selfIntro: {sec30: '', sec60: '', sec90: ''}, matrix: [], hotwords: [],
  packagePrompt: '', predictedQuestions: [],
};

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), {target: {value}});
}

async function ready(label: string) {
  await waitFor(() => expect(button(label).matches(':disabled')).toBe(false));
}

it('RAG-06 文件与粘贴入库、试搜、两步授权和撤销不扩大范围', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.embeddingStatus).mockResolvedValue({...await api.embeddingStatus(), mode: 'cloud',
    cloudConfigured: true, cloudEndpoint: 'https://embed.invalid'});
  vi.mocked(api.listPackages).mockResolvedValue([pack]);
  const local = {...doc, title: '本地笔记', documentId: 'd2', versionId: 'v2', cloudConsent: false};
  vi.mocked(api.listDocuments).mockResolvedValueOnce([]).mockResolvedValueOnce([doc])
      .mockResolvedValue([doc, local]);
  vi.mocked(api.importTextDocument).mockResolvedValue(doc);
  vi.mocked(api.pickAndImportDocument).mockResolvedValue(local);
  vi.mocked(api.previewIndexRebuild).mockResolvedValue({previewId: 'ticket', mode: 'cloud',
    provider: 'https://embed.invalid', model: 'e', authorizedDocuments: [doc],
    localOnlyDocuments: [local], estimatedChars: 321, estimatedChunks: 1, warning: '可能产生费用'});
  vi.mocked(api.rebuildIndex).mockResolvedValue({generationId: 'g'});
  vi.mocked(api.searchLibrary).mockResolvedValue([citation]);
  fireEvent.click(await screen.findByText('知识库'));
  await ready('选择文件导入');
  change('导入后同时绑定到岗位包', 'p');
  change('资料类型', 'project'); change('粘贴文本', '本地摘录');
  click('粘贴文本入库');
  await screen.findByText('项目手册');
  expect(api.importTextDocument).toHaveBeenCalledWith({bindPackageId: 'p', docKind: 'project', text: '本地摘录', title: ''});
  click('选择文件导入');
  await screen.findByText('本地笔记');
  expect(api.pickAndImportDocument).toHaveBeenCalledWith({bindPackageId: 'p', docKind: 'project', title: ''});
  change('查询词', '召回率'); click('试搜');
  await screen.findByText('召回率提升 9%');
  expect(api.searchLibrary).toHaveBeenCalledWith({query: '召回率', documentVersionIds: ['v', 'v2']});
  click('重建向量索引');
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/已授权外发：项目手册/)).toBeTruthy();
  expect(dialog.getByText(/仅限本地.*本地笔记/)).toBeTruthy();
  expect(dialog.getByText(/321 字/)).toBeTruthy();
  expect(api.rebuildIndex).not.toHaveBeenCalled();
  click('确认外发并重建');
  expect(api.rebuildIndex).toHaveBeenCalledWith({previewId: 'ticket'});
  await screen.findByText(/已提交重建/);
  vi.mocked(api.listDocuments).mockResolvedValue([{...doc, parseStatus: 'revoked'}, local]);
  fireEvent.click(screen.getAllByText('撤销停用')[0]);
  await screen.findByText(/已撤销/);
  expect(api.revokeDocument).toHaveBeenCalledWith('d');
  expect(screen.queryByText('召回率提升 9%')).toBeNull();
  fireEvent.click(screen.getAllByText('彻底删除')[0]);
  expect(screen.getByRole('dialog').textContent).toContain('所有面试包将失去该资料');
  click('取消');
  expect(api.deleteDocument).not.toHaveBeenCalled();
});

it('RAG-01/02 新建面试包、区分团队与个人、展示矩阵并把选包及本场模式交给预检和启动', async () => {
  const {command} = fixture();
  const api = window.shida;
  vi.mocked(api.listDocuments).mockResolvedValue([doc]);
  vi.mocked(api.createPackage).mockResolvedValue(pack);
  vi.mocked(api.updatePackage).mockImplementation(async value => ({...value, versionId: 'v2', revision: 2}));
  const analyzed: InterviewPackage = {...pack, defaultTriggerMode: 'semi', documentVersionIds: ['v'],
    revision: 3, versionId: 'v3', matrix: [{category: 'explicit', requirement: '熟悉 RAG',
      evidenceSummary: '只有教程', judgment: 'knowledge_only', followUps: ['如何测量？'], actionAdvice: '补充实测'}]};
  vi.mocked(api.analyzePackage).mockResolvedValue(analyzed);
  fireEvent.click(await screen.findByText('面试包'));
  await ready('新建岗位包'); click('新建岗位包');
  await screen.findByText('添加项目卡');
  change('默认触发模式', 'semi');
  change('原始 JD', '熟悉 RAG');
  fireEvent.click(screen.getByLabelText(/项目资料 · 项目手册/));
  click('添加项目卡');
  change('项目名', '检索评测');
  change('团队目标 / 项目整体工作', '上线');
  change('本人职责 / 我实际做过', '指标计算');
  click('本地拆解匹配');
  await screen.findByText('仅知识非履历');
  expect(api.updatePackage).toHaveBeenCalledWith(expect.objectContaining({
    documentVersionIds: ['v'], projectCards: [expect.objectContaining({teamWork: '上线', myRole: '指标计算'})],
  }));
  expect(api.analyzePackage).toHaveBeenCalledWith({packageId: 'p', useLlm: false});
  vi.mocked(api.listPackages).mockResolvedValue([analyzed]);
  click('以此包去面试准备');
  await ready('运行预检');
  expect((screen.getByLabelText('问答触发模式') as HTMLSelectElement).value).toBe('semi');
  change('问答触发模式', 'manual');
  click('运行预检');
  await screen.findByText('阻断项：无');
  click('开始面试');
  await screen.findByText('AI 回答');
  expect(command.mock.calls.map(([cmd]) => cmd.type)).toEqual(['Session.Preflight', 'Session.Start']);
  for (const [cmd] of command.mock.calls) {
    expect(cmd.payload).toEqual({packageId: 'p', triggerMode: 'manual', scenario: 'general', useAllDocuments: false});
  }
});

it('QUE-02/03 与 LLM-05 三模式、候选修改确认及忽略、单次要求和父题依据', async () => {
  const live = snapshot([question(1), question(2)]);
  live.questions[1].parentQuestionId = 'q1';
  Object.assign(live.questions[1].versions[0].answers[0], {citations: [{...citation, revoked: true}],
    status: 'failed', errorMessage: '服务限流'});
  const {emit, command} = fixture(live);
  await screen.findByText('服务限流');
  fireEvent.click(screen.getByText('引用依据（1）'));
  expect(screen.getByText(/指标冲突：单位不一致/)).toBeTruthy();
  expect(screen.getByText('该资料已撤销')).toBeTruthy();
  click('追问 · 查看父题');
  expect(screen.getByText('当前问题 1/2')).toBeTruthy();
  let seq = 1;
  for (const triggerMode of ['manual', 'auto', 'semi'] as const) {
    change('问答触发模式', triggerMode);
    await waitFor(() => expect(screen.getByLabelText('问答触发模式').matches(':disabled')).toBe(false));
    expect(command.mock.calls.at(-1)?.[0]).toMatchObject({type: 'Session.SetMode', payload: {triggerMode}});
    emit({kind: 'interview', event: {...header, type: 'Session.ModeChanged', committedSeq: ++seq, payload: {triggerMode}}});
  }
  const candidate: QuestionCandidate = {candidateId: 'a', sessionId: 'live', status: 'pending',
    text: '为什么？', kind: 'followup', segmentIds: [], evidencePreview: [citation], createdAt: ''};
  function update(payload: QuestionCandidate) {
    emit({kind: 'interview', event: {...header, type: 'Candidate.Updated', committedSeq: ++seq, payload}});
  }
  update(candidate);
  click('修改后生成');
  change('修改候选问题', '如何评测？');
  change('单次补充要求', '用英文');
  click('确认生成');
  await waitFor(() => expect((screen.getByLabelText('单次补充要求') as HTMLInputElement).value).toBe(''));
  expect(command.mock.calls.at(-1)?.[0]).toMatchObject({type: 'Question.Confirm',
    payload: {candidateId: 'a', editedText: '如何评测？', oneShotInstruction: '用英文'}});
  update({...candidate, status: 'confirmed'});
  update({...candidate, candidateId: 'b'}); click('忽略');
  expect(command.mock.calls.at(-1)?.[0]).toMatchObject({type: 'Question.Dismiss', payload: {candidateId: 'b'}});
  await ready('确认生成');
  update({...candidate, candidateId: 'b', status: 'dismissed'});
  update({...candidate, candidateId: 'c'}); click('确认生成');
  expect(command.mock.calls.at(-1)?.[0].payload).toEqual({candidateId: 'c'});
  await ready('确认生成');
  change('手动提问', '下一题'); click('发送');
  await waitFor(() => expect(command.mock.calls.at(-1)?.[0].payload).toEqual({text: '下一题', contentFormat: 'mixed'}));
});

it.each(['compact', 'collapse'] as const)('TRN-01 译文只附在系统声，切到 %s 暂停后丢弃迟到帧', async layout => {
  const live = snapshot();
  live.segments = [segment('介绍你的项目')];
  const {command, emit, control} = fixture(live);
  await screen.findByText('介绍你的项目');
  change('实时翻译', 'en-US');
  expect(command.mock.calls[0][0]).toMatchObject({type: 'Translation.SetEnabled',
    payload: {enabled: true, targetLanguage: 'en-US'}});
  const translation = {...live.translation, targetLanguage: 'en-US' as const};
  emit({kind: 'interview', event: {...header, committedSeq: 2, type: 'Translation.StateChanged',
    payload: {...translation, enabled: true}}});
  const payload = {sessionId: 'live', segmentId: 'seg', translatedText: 'Your project', targetLanguage: 'en-US'};
  emit({kind: 'interview', event: {...header, committedSeq: 3, type: 'Transcript.Translated', payload}});
  expect(screen.getByText('Your project').closest('.bubble')).toBeTruthy();
  await act(() => control(layout));
  expect(screen.queryByLabelText('实时翻译')).toBeNull();
  expect(command.mock.calls[1][0]).toMatchObject({type: 'Translation.SetEnabled', payload: {enabled: false}});
  emit({kind: 'interview', event: {...header, committedSeq: 4, type: 'Translation.StateChanged', payload: translation}});
  emit({kind: 'interview', event: {...header, committedSeq: 5, type: 'Transcript.Translated',
    payload: {...payload, translatedText: '迟到译文'}}});
  expect(screen.queryByText('迟到译文')).toBeNull();
});

it('设置页凭据只回填掩码，四层预览的单次要求不持久化', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.saveLlmConfig).mockImplementation(async ({preset, model, baseUrl}) =>
    ({preset, model, baseUrl, configured: true, maskedKey: '••••••••only'}));
  vi.mocked(api.savePrompts).mockImplementation(async input => input);
  fireEvent.click(await screen.findByText('设置'));
  await ready('保存回答服务');
  change('回答生成 API Key', 'fake-only');
  change('生成服务预设', 'qwen');
  expect((screen.getByLabelText('回答生成 API Key') as HTMLInputElement).value).toBe('');
  change('回答生成 API Key', 'new-only');
  click('保存回答服务');
  await screen.findByText('回答服务已保存');
  expect(api.saveLlmConfig).toHaveBeenCalledWith(expect.objectContaining({model: 'qwen-plus', apiKey: 'new-only'}));
  expect((screen.getByLabelText('回答生成 API Key') as HTMLInputElement).value).toBe('••••••••only');
  change('全局偏好', '简练'); change('预览单次要求', '英文');
  await waitFor(() => expect(api.previewPrompts).toHaveBeenCalledWith(expect.objectContaining({oneShotInstruction: '英文'})));
  click('保存提示词偏好');
  await screen.findByText('提示词偏好已保存');
  expect(vi.mocked(api.savePrompts).mock.calls[0][0]).not.toHaveProperty('oneShotInstruction');
});

it('两个模型槽只显示各自掩码，留空复用、编辑换密钥、切换地址清空且拒绝粘贴掩码', async () => {
  fixture();
  const api = window.shida;
  const llm = {...await api.llmStatus(), configured: true, maskedKey: '••••••••llm1'};
  const cloud = {...await api.embeddingStatus(), mode: 'cloud' as const, cloudConfigured: true,
    cloudEndpoint: 'https://embed.invalid', cloudModel: 'vector', maskedKey: '••••••••vec2'};
  vi.mocked(api.llmStatus).mockResolvedValue(llm);
  vi.mocked(api.embeddingStatus).mockResolvedValue(cloud);
  vi.mocked(api.saveLlmConfig).mockResolvedValue(llm);
  vi.mocked(api.saveEmbeddingConfig).mockResolvedValue(cloud);
  fireEvent.click(await screen.findByText('设置'));
  const chat = await screen.findByDisplayValue<HTMLInputElement>(llm.maskedKey);
  const vector = await screen.findByDisplayValue<HTMLInputElement>(cloud.maskedKey);
  expect(chat.type).toBe('text');
  fireEvent.focus(vector);
  expect(vector.type).toBe('password');
  expect(vector.value).toBe('');
  fireEvent.blur(vector);
  expect(vector.value).toBe(cloud.maskedKey);
  change('主模型 ID', 'model2'); click('保存回答服务');
  change('向量模型 ID', 'embed2'); click('保存向量配置');
  await screen.findByText('向量配置已保存');
  expect(vi.mocked(api.saveLlmConfig).mock.calls[0][0].apiKey).toBeUndefined();
  expect(vi.mocked(api.saveEmbeddingConfig).mock.calls[0][0]).toMatchObject({model: 'embed2', apiKey: undefined});
  fireEvent.focus(chat);
  change('回答生成 API Key', 'xx•yy'); click('保存回答服务');
  await ready('保存回答服务');
  expect(api.saveLlmConfig).toHaveBeenCalledTimes(1);
  fireEvent.focus(chat);
  change('回答生成 API Key', 'new-test-key'); click('保存回答服务');
  await ready('保存回答服务');
  expect(vi.mocked(api.saveLlmConfig).mock.calls.at(-1)?.[0].apiKey).toBe('new-test-key');
  change('生成 Base URL', 'https://other.invalid');
  change('向量 Base URL', 'https://new.invalid');
  for (const name of ['回答生成 API Key', '云端向量 API Key']) {
    expect(screen.getByLabelText<HTMLInputElement>(name).value).toBe('');
  }
});

it('本地模型下载显示进度，可取消、跳转并在轮询完成后刷新就绪状态', async () => {
  fixture();
  const api = window.shida;
  const downloading = {state: 'downloading' as const, currentFile: 'model.onnx',
    downloadedBytes: 1048576, totalBytes: 4194304, message: ''};
  vi.mocked(api.startModelDownload).mockResolvedValue(downloading);
  vi.mocked(api.cancelModelDownload).mockResolvedValue({...downloading, state: 'cancelled', message: '下载已取消'});
  vi.mocked(api.openBgeModelPage).mockResolvedValue(undefined);
  fireEvent.click(await screen.findByText('设置'));
  await ready('一键下载本地向量模型');
  vi.mocked(api.modelDownloadStatus).mockResolvedValue(downloading);
  click('打开 BGE 模型官方页 ↗');
  expect(api.openBgeModelPage).toHaveBeenCalledExactlyOnceWith();
  click('一键下载本地向量模型');
  expect(api.startModelDownload).toHaveBeenCalledOnce();
  await screen.findByText('model.onnx');
  expect(screen.getByRole<HTMLProgressElement>('progressbar').position).toBe(.25);
  expect(screen.getByText('1.0 MB / 4.0 MB')).toBeTruthy();
  click('取消下载');
  await screen.findByText('下载已取消');
  vi.mocked(api.modelDownloadStatus).mockResolvedValue({...downloading, state: 'completed'});
  vi.mocked(api.embeddingStatus).mockResolvedValue({...await api.embeddingStatus(), localModelReady: true});
  click('一键下载本地向量模型');
  await screen.findByText('重新校验本地模型', {}, {timeout: 2500});
  expect(screen.getByText(/· 模型就绪/)).toBeTruthy();
});

it('知识库快捷下载就绪后允许重建，绝不自行发起下载或建库', async () => {
  fixture();
  const api = window.shida;
  const local = await api.embeddingStatus();
  vi.mocked(api.startModelDownload).mockResolvedValue({...await api.modelDownloadStatus(), state: 'completed'});
  fireEvent.click(await screen.findByText('知识库'));
  await ready('一键下载本地向量模型');
  expect(api.startModelDownload).not.toHaveBeenCalled();
  expect(button('重建向量索引').matches(':disabled')).toBe(true);
  vi.mocked(api.embeddingStatus).mockResolvedValue({...local, localModelReady: true});
  click('一键下载本地向量模型');
  await ready('重建向量索引');
  expect(api.rebuildIndex).not.toHaveBeenCalled();
});

it.each([true, false])('自由练习只计入未撤销资料，预检与开场共用选择 %s', async enabled => {
  const {command} = fixture();
  vi.mocked(window.shida.listDocuments).mockResolvedValue([doc, {...doc, versionId: 'old', parseStatus: 'revoked'}]);
  vi.mocked(window.shida.listPackages).mockResolvedValue([pack]);
  fireEvent.click(await screen.findByText('去面试准备'));
  const box = await screen.findByLabelText<HTMLInputElement>(/自由练习允许检索当前知识库资料（共 1 份）/);
  expect(box.checked).toBe(true);
  if (!enabled) fireEvent.click(box);
  expect(screen.getByText(enabled ? /生效资料 1 份/ : /本次自由练习不检索知识库资料/)).toBeTruthy();
  change('岗位面试包', 'p');
  expect(screen.getByText(/当前岗位包尚未勾选/)).toBeTruthy();
  change('岗位面试包', '');
  await ready('运行预检'); click('运行预检');
  await screen.findByText('阻断项：无');
  click('开始面试');
  await screen.findByText('AI 回答');
  expect(command.mock.calls.map(([cmd]) => cmd.type)).toEqual(['Session.Preflight', 'Session.Start']);
  for (const [cmd] of command.mock.calls) expect(cmd.payload).toMatchObject({useAllDocuments: enabled});
});

it('面试包放弃修改、AI 外发和删除均需要页面内确认', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.listPackages).mockResolvedValue([pack, {...pack, packageId: 'other', name: '第二岗位'}]);
  vi.mocked(api.llmStatus).mockResolvedValue({...await api.llmStatus(), configured: true});
  vi.mocked(api.analyzePackage).mockResolvedValue(pack);
  fireEvent.click(await screen.findByText('面试包'));
  await ready('AI 深度拆解');
  change('包名称', '未保存');
  click('新建岗位包');
  expect(screen.getByRole('dialog').textContent).toContain('放弃当前未保存');
  click('取消');
  expect(api.createPackage).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('未保存')).toBeTruthy();
  change('岗位包列表', 'other'); click('确认放弃');
  expect(screen.getByLabelText<HTMLInputElement>('包名称').value).toBe('第二岗位');
  change('岗位包列表', 'p'); click('AI 深度拆解');
  expect(screen.getByRole('dialog').textContent).toContain('https://api.deepseek.com');
  expect(api.analyzePackage).not.toHaveBeenCalled();
  click('确认外发并分析');
  await screen.findByText('岗位分析已更新');
  expect(api.analyzePackage).toHaveBeenCalledWith({packageId: 'p', useLlm: true});
  click('删除岗位包');
  expect(api.deletePackage).not.toHaveBeenCalled();
  click('确认删除');
  await ready('新建岗位包');
  expect(api.deletePackage).toHaveBeenCalledWith('p');
});

it('穿透工具栏改用热区内的循环按钮，按事件更新模式提示', async () => {
  const {command, emit} = fixture(snapshot());
  await screen.findByText(/全自动监听中/);
  click('鼠标穿透');
  expect(within(screen.getByLabelText('窗口工具栏')).queryByRole('combobox')).toBeNull();
  click('问答触发模式：全自动');
  expect(command.mock.calls.at(-1)?.[0]).toMatchObject({type: 'Session.SetMode', payload: {triggerMode: 'semi'}});
  emit({kind: 'interview', event: {...header, committedSeq: 2, type: 'Session.ModeChanged',
    payload: {triggerMode: 'semi'}}});
  await screen.findByText(/半自动监听中/);
  await ready('翻译：关');
  click('翻译：关');
  expect(command.mock.calls.at(-1)?.[0]).toMatchObject({type: 'Translation.SetEnabled',
    payload: {enabled: true, targetLanguage: 'zh-CN'}});
});
