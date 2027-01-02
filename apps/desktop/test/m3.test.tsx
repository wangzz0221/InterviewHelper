// @vitest-environment jsdom
/** 覆盖桌面真实页面与事件投影；只替换 Electron 桥，所有外发操作均由测试捕获。 */
import {act, cleanup, fireEvent, screen, waitFor, within} from '@testing-library/react';
import type {Citation, DocumentSummary, InterviewPackage, QuestionCandidate} from '@shida/contracts';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {header, segment} from './audioFixtures';
import {button, click, fixture, question, selectOption, snapshot} from './uiFixture';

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
  const element = screen.getByLabelText(label);
  if (element.tagName === 'BUTTON' && element.getAttribute('role') === 'combobox') {
    selectOption(element, value);
    return;
  }
  fireEvent.change(element, {target: {value}});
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
    localOnlyDocuments: [local], reusedChunks: 2, estimatedChars: 321, estimatedChunks: 1, warning: '可能产生费用'});
  vi.mocked(api.rebuildIndex).mockResolvedValue({generationId: 'g'});
  vi.mocked(api.searchLibrary).mockResolvedValue([citation]);
  fireEvent.click(await screen.findByText('知识库'));
  await ready('选择文件导入');
  change('导入后同时绑定到岗位包', 'p');
  click('粘贴文字');
  change('资料类型', 'project'); change('粘贴文本', '本地摘录');
  click('粘贴文本入库');
  await screen.findByRole('heading', {name: '项目手册'});
  expect(api.importTextDocument).toHaveBeenCalledWith({bindPackageId: 'p', docKind: 'project', text: '本地摘录', title: ''});
  click('导入资料'); click('导入文件'); click('选择文件导入');
  await screen.findByRole('heading', {name: '本地笔记'});
  expect(api.pickAndImportDocument).toHaveBeenCalledWith({bindPackageId: 'p', docKind: 'project', title: ''});
  click('检索试搜');
  change('查询词', '召回率'); click('试搜');
  await screen.findByText('召回率提升 9%');
  expect(api.searchLibrary).toHaveBeenCalledWith({query: '召回率', documentVersionIds: ['v', 'v2']});
  click('向量索引'); click('更新索引');
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/已授权外发：项目手册/)).toBeTruthy();
  expect(dialog.getByText(/仅限本地.*本地笔记/)).toBeTruthy();
  expect(dialog.getByText(/321 字/)).toBeTruthy();
  expect(dialog.getByText(/增量更新.*可复用 2 块/)).toBeTruthy();
  expect(api.previewIndexRebuild).toHaveBeenCalledWith({force: false});
  const counts = {generationId: 'g', force: false, totalChunks: 3, reusedChunks: 2};
  vi.mocked(api.indexProgress)
      .mockResolvedValueOnce({...counts, status: 'building', processedChunks: 2, computedChunks: 0})
      .mockResolvedValue({...counts, status: 'ready', processedChunks: 3, computedChunks: 1});
  expect(api.rebuildIndex).not.toHaveBeenCalled();
  click('确认外发并重建');
  expect(api.rebuildIndex).toHaveBeenCalledWith({previewId: 'ticket', force: false});
  await screen.findByText(/正在建库.*已处理 2 \/ 3 块.*复用 2 块.*新算 0 块/);
  await screen.findByText(/索引更新完成.*已处理 3 \/ 3 块.*新算 1 块/, {}, {timeout: 3000});
  await ready('强制全量重建');
  vi.mocked(api.previewIndexRebuild).mockResolvedValue({previewId: 'full', mode: 'cloud',
    provider: 'https://embed.invalid', model: 'e', authorizedDocuments: [doc], force: true,
    localOnlyDocuments: [local], reusedChunks: 0, estimatedChars: 900, estimatedChunks: 3, warning: '可能产生费用'});
  click('强制全量重建');
  const full = within(await screen.findByRole('dialog'));
  expect(full.getByText(/强制全量重建.*可复用 0 块/)).toBeTruthy();
  expect(full.getByText(/预计新算 900 字.*3 条向量输入/)).toBeTruthy();
  expect(api.previewIndexRebuild).toHaveBeenLastCalledWith({force: true});
  expect(api.rebuildIndex).toHaveBeenCalledTimes(1);
  vi.mocked(api.rebuildIndex).mockResolvedValue({generationId: 'g2'});
  vi.mocked(api.indexProgress).mockResolvedValue({...counts, generationId: 'g2', force: true,
    status: 'failed', reusedChunks: 0, processedChunks: 0, computedChunks: 0});
  click('确认外发并重建');
  expect(api.rebuildIndex).toHaveBeenLastCalledWith({previewId: 'full', force: true});
  await screen.findByText(/索引更新失败/);
  await ready('更新索引');
  vi.mocked(api.listDocuments).mockResolvedValue([{...doc, parseStatus: 'revoked'}, local]);
  click('我的资料');
  fireEvent.click(within(screen.getByRole('group', {name: '资料列表'})).getByText('项目手册'));
  fireEvent.click(screen.getAllByText('撤销停用')[0]);
  await screen.findByText(/已撤销，不再参与检索/);
  expect(api.revokeDocument).toHaveBeenCalledWith('d');
  expect(screen.queryByText('召回率提升 9%')).toBeNull();
  fireEvent.click(screen.getAllByText('删除资料')[0]);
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
  vi.mocked(api.llmStatus).mockResolvedValue({...await api.llmStatus(), configured: true});
  vi.mocked(api.analyzePackage).mockResolvedValue({...analyzed, analysisSource: 'ai'});
  fireEvent.click(await screen.findByRole('button', {name: '面试包'}));
  await ready('新建岗位包'); click('新建岗位包');
  expect(api.createPackage).not.toHaveBeenCalled();
  change('领域术语', 'GRPO、grpo');
  click('添加术语');
  fireEvent.click(screen.getByText(/高级：手动固定错词替换/));
  click('添加热词');
  fireEvent.click(screen.getByText(/编辑完整原始 JD/));
  change('原始 JD', '熟悉 RAG');
  click('资料与偏好');
  change('默认触发模式', 'semi');
  fireEvent.click(screen.getByLabelText(/项目资料 · 项目手册/));
  fireEvent.click(screen.getByText(/补充项目卡/));
  click('添加项目卡');
  change('项目名', '检索评测');
  fireEvent.click(screen.getByText('团队分工与补充记录'));
  change('团队目标 / 项目整体工作', '上线');
  change('本人职责 / 我实际做过', '指标计算');
  click('考点拆解与模拟练');
  click('AI 深度拆解岗位考点 & 生成模拟题');
  await screen.findByText('仅知识非履历');
  expect(api.updatePackage).not.toHaveBeenCalled();
  expect(api.createPackage).toHaveBeenCalledWith(expect.objectContaining({
    glossary: [{term: 'GRPO'}], hotwords: [],
    rawJd: '熟悉 RAG', defaultTriggerMode: 'semi',
    documentVersionIds: ['v'], projectCards: [expect.objectContaining({teamWork: '上线', myRole: '指标计算'})],
  }));
  expect(api.analyzePackage).toHaveBeenCalledWith({packageId: 'p', useLlm: true});
  vi.mocked(api.listPackages).mockResolvedValue([analyzed]);
  click('以此包去面试准备');
  await ready('运行预检');
  expect((screen.getByLabelText('问答触发模式') as HTMLButtonElement).value).toBe('semi');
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
  expect(screen.queryByText(/指标冲突：单位不一致/)).toBeNull();
  expect(screen.queryByText(/召回率提升|项目手册/)).toBeNull();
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
  expect(screen.queryByLabelText('单次补充要求')).toBeNull();
  expect(screen.queryByText(/单次补充要求/)).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>('手动提问').placeholder).not.toContain('练习');
  click('确认生成');
  await ready('确认生成');
  expect(command.mock.calls.at(-1)?.[0]).toMatchObject({type: 'Question.Confirm',
    payload: {candidateId: 'a', editedText: '如何评测？'}});
  expect(command.mock.calls.at(-1)?.[0].payload).not.toHaveProperty('oneShotInstruction');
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
  await waitFor(() => expect(screen.getByLabelText('实时翻译').matches(':disabled')).toBe(false));
  change('实时翻译', 'en-US');
  expect(command.mock.calls[0][0]).toMatchObject({type: 'Translation.SetEnabled',
    payload: {enabled: true, targetLanguage: 'en-US'}});
  const translation = {...live.translation, targetLanguage: 'en-US' as const};
  emit({kind: 'interview', event: {...header, committedSeq: 2, type: 'Translation.StateChanged',
    payload: {...translation, enabled: true}}});
  const payload = {sessionId: 'live', segmentId: 'seg', translatedText: 'Your project', targetLanguage: 'en-US'};
  emit({kind: 'interview', event: {...header, committedSeq: 3, type: 'Transcript.Translated', payload}});
  expect(screen.getByText('Your project').closest('.bubble')).toBeTruthy();
  emit({kind: 'audio', event: {...header, committedSeq: 4, type: 'Transcript.Corrected',
    payload: segment('更正后的项目', {revision: 2})}});
  expect(screen.queryByText('Your project')).toBeNull();
  await act(() => control(layout));
  expect(screen.queryByLabelText('实时翻译')).toBeNull();
  expect(command.mock.calls[1][0]).toMatchObject({type: 'Translation.SetEnabled', payload: {enabled: false}});
  emit({kind: 'interview', event: {...header, committedSeq: 5, type: 'Translation.StateChanged', payload: translation}});
  emit({kind: 'interview', event: {...header, committedSeq: 6, type: 'Transcript.Translated',
    payload: {...payload, translatedText: '迟到译文'}}});
  expect(screen.queryByText('迟到译文')).toBeNull();
});

it('设置页凭据只回填掩码，回答偏好仅保留单框并关闭隐藏短答开关，全页无原生 select', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.saveLlmConfig).mockImplementation(async ({preset, model, baseUrl}) =>
    ({preset, model, baseUrl, configured: true, maskedKey: '••••••••only'}));
  vi.mocked(api.savePrompts).mockImplementation(async input => input);
  fireEvent.click(await screen.findByText('设置'));
  const chat = within(await screen.findByRole('article', {name: '模型调用'}));
  await waitFor(() => expect(chat.getByText('保存').matches(':disabled')).toBe(false));
  expect(document.querySelectorAll('select')).toHaveLength(0);
  fireEvent.change(chat.getByLabelText('API Key'), {target: {value: 'fake-only'}});
  selectOption(chat.getByLabelText('服务商'), 'qwen');
  expect(chat.getByLabelText<HTMLInputElement>('API Key').value).toBe('');
  fireEvent.change(chat.getByLabelText('API Key'), {target: {value: 'new-only'}});
  fireEvent.click(chat.getByText('保存'));
  await screen.findByText('模型配置已保存');
  expect(api.saveLlmConfig).toHaveBeenCalledWith(expect.objectContaining({model: 'qwen-flash', apiKey: 'new-only'}));
  expect(chat.getByLabelText<HTMLInputElement>('API Key').value).toBe('••••••••only');
  expect(screen.queryByText('窗口外观')).toBeNull();
  expect(screen.queryByText('回答偏好')).toBeNull();
  fireEvent.click(screen.getByText('面试准备'));
  await screen.findByLabelText('全局偏好');
  expect(screen.queryByLabelText('场景')).toBeNull();
  const prefCard = within(screen.getByRole('article', {name: '回答偏好'}));
  expect(prefCard.queryAllByRole('textbox')).toHaveLength(1);
  expect(screen.queryByText(/先给口语化短答结论/)).toBeNull();
  expect(screen.queryByText(/回答语言/)).toBeNull();
  expect(screen.queryByText(/场景模板|岗位模拟/)).toBeNull();
  change('全局偏好', '口语自然，不超过 150 字');
  fireEvent.click(prefCard.getByText('保存'));
  await screen.findByText('回答偏好已保存');
  expect(api.savePrompts).toHaveBeenCalledWith({
    globalPref: '口语自然，不超过 150 字',
    scenarioTemplate: '',
    outputLanguage: 'zh-CN',
    shortSummaryFirst: false,
  });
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
  const llmCard = within(chat.closest('article')!);
  const vectorCard = within(vector.closest('article')!);
  fireEvent.change(llmCard.getByLabelText('问答模型'), {target: {value: 'model2'}});
  fireEvent.click(llmCard.getByText('保存'));
  fireEvent.change(vectorCard.getByLabelText('模型'), {target: {value: 'embed2'}});
  fireEvent.click(vectorCard.getByText('保存'));
  await screen.findByText('向量配置已保存');
  expect(vi.mocked(api.saveLlmConfig).mock.calls[0][0].apiKey).toBeUndefined();
  expect(vi.mocked(api.saveEmbeddingConfig).mock.calls[0][0]).toMatchObject({model: 'embed2', apiKey: undefined});
  fireEvent.focus(chat);
  fireEvent.change(chat, {target: {value: 'xx•yy'}});
  fireEvent.click(llmCard.getByText('保存'));
  await waitFor(() => expect(llmCard.getByText('保存').matches(':disabled')).toBe(false));
  expect(api.saveLlmConfig).toHaveBeenCalledTimes(1);
  fireEvent.focus(chat);
  fireEvent.change(chat, {target: {value: 'new-test-key'}});
  fireEvent.click(llmCard.getByText('保存'));
  await waitFor(() => expect(llmCard.getByText('保存').matches(':disabled')).toBe(false));
  expect(vi.mocked(api.saveLlmConfig).mock.calls.at(-1)?.[0].apiKey).toBe('new-test-key');
  fireEvent.change(llmCard.getByLabelText('接口地址'), {target: {value: 'https://other.invalid'}});
  fireEvent.change(vectorCard.getByLabelText('接口地址'), {target: {value: 'https://new.invalid'}});
  for (const card of [llmCard, vectorCard]) {
    expect(card.getByLabelText<HTMLInputElement>('API Key').value).toBe('');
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
  const tools = button('一键下载本地向量模型').closest('.vector-tools');
  expect(tools?.querySelectorAll('button')).toHaveLength(3);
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
  await ready('向量索引'); click('向量索引');
  await ready('一键下载本地向量模型');
  expect(api.startModelDownload).not.toHaveBeenCalled();
  expect(button('更新索引').matches(':disabled')).toBe(true);
  vi.mocked(api.embeddingStatus).mockResolvedValue({...local, localModelReady: true});
  click('一键下载本地向量模型');
  await ready('更新索引');
  expect(api.rebuildIndex).not.toHaveBeenCalled();
});

it.each([true, false])('自由练习只计入未撤销资料，预检与开场共用选择 %s', async enabled => {
  const {command} = fixture();
  vi.mocked(window.shida.listDocuments).mockResolvedValue([doc, {...doc, versionId: 'old', parseStatus: 'revoked'}]);
  vi.mocked(window.shida.listPackages).mockResolvedValue([pack]);
  fireEvent.click(await screen.findByText('去面试准备'));
  const box = await screen.findByLabelText<HTMLInputElement>(/自由练习允许检索当前知识库资料（共 1 份）/);
  expect(box.checked).toBe(false);
  if (enabled) fireEvent.click(box);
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

it('面试包的放弃和删除保留确认，AI 外发单次点击且不使用本地回退', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.listPackages).mockResolvedValue([{...pack, rawJd: '熟悉 RAG'},
    {...pack, packageId: 'other', name: '第二岗位'}]);
  vi.mocked(api.llmStatus).mockResolvedValue({...await api.llmStatus(), configured: true});
  vi.mocked(api.analyzePackage).mockResolvedValue({...pack, rawJd: '熟悉 RAG', analysisSource: 'ai'});
  fireEvent.click(await screen.findByRole('button', {name: '面试包'}));
  await screen.findByLabelText('包名称');
  change('包名称', '未保存');
  click('新建岗位包');
  const modal = screen.getByRole<HTMLDialogElement>('dialog', {name: '确认放弃'});
  expect(modal.tagName).toBe('DIALOG');
  expect(modal.classList.contains('modal-dialog')).toBe(true);
  expect(modal.open).toBe(true);
  expect(modal.textContent).toContain('放弃当前未保存');
  click('取消');
  expect(api.createPackage).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('未保存')).toBeTruthy();
  fireEvent.click(screen.getByText('第二岗位')); click('确认放弃');
  expect(screen.getByLabelText<HTMLInputElement>('包名称').value).toBe('第二岗位');
  fireEvent.click(screen.getByText('通用面试'));
  click('考点拆解与模拟练'); await ready('AI 深度拆解岗位考点 & 生成模拟题');
  expect(screen.getByText(/api.deepseek.com/)).toBeTruthy();
  expect(screen.queryByText('本地拆解匹配')).toBeNull();
  expect(api.analyzePackage).not.toHaveBeenCalled();
  click('AI 深度拆解岗位考点 & 生成模拟题');
  expect(screen.queryByRole('dialog')).toBeNull();
  await screen.findByText('AI 岗位分析已更新');
  expect(api.analyzePackage).toHaveBeenCalledWith({packageId: 'p', useLlm: true});
  vi.mocked(api.analyzePackage).mockResolvedValue({analysisSource: 'failed', analysisError: '回答服务限流'});
  click('AI 深度拆解岗位考点 & 生成模拟题');
  await screen.findByText(/回答服务限流。本次未更新分析/);
  expect(api.analyzePackage).toHaveBeenCalledTimes(2);
  click('删除岗位包');
  expect(api.deletePackage).not.toHaveBeenCalled();
  click('确认删除');
  await ready('新建岗位包');
  expect(api.deletePackage).toHaveBeenCalledWith('p');
});

it('一个自我介绍输入框兼容旧三稿，改名不丢稿，主动清空后不会回显短稿', async () => {
  fixture();
  const api = window.shida;
  const selfIntro = {sec30: '旧短稿', sec60: ' ', sec90: '旧长稿'};
  vi.mocked(api.listPackages).mockResolvedValue([{...pack, selfIntro}]);
  vi.mocked(api.updatePackage).mockImplementation(async value => ({
    ...value, versionId: 'v' + (value.revision + 1), revision: value.revision + 1,
  }));
  fireEvent.click(await screen.findByRole('button', {name: '面试包'}));
  fireEvent.click(await screen.findByRole('button', {name: '资料与偏好'}));
  fireEvent.click(screen.getByText(/本岗专属自我介绍覆盖/));
  expect(screen.getByText(/旧短稿/)).toBeTruthy();
  expect(screen.getByText(/本岗已覆盖/)).toBeTruthy();
  expect((await screen.findByLabelText<HTMLTextAreaElement>('自我介绍')).value).toBe('旧长稿');
  expect(screen.getAllByLabelText(/自我介绍/)).toHaveLength(1);
  click('岗位与术语'); change('公司', '示例公司'); click('保存面试包');
  await screen.findByText('面试包已保存');
  expect(api.updatePackage).toHaveBeenCalledWith(expect.objectContaining({selfIntro}));
  click('资料与偏好'); fireEvent.click(screen.getByText(/本岗专属自我介绍覆盖/));
  change('自我介绍', '我的单稿'); click('保存面试包');
  await screen.findByText('面试包已保存');
  expect(vi.mocked(api.updatePackage).mock.calls[1][0]).toMatchObject({
    versionId: 'v2', selfIntro: {sec30: '', sec60: '我的单稿', sec90: ''},
  });
  change('自我介绍', ''); click('保存面试包');
  await screen.findByText('面试包已保存');
  expect(screen.getByLabelText<HTMLTextAreaElement>('自我介绍').value).toBe('');
  expect(vi.mocked(api.updatePackage).mock.calls[2][0].selfIntro).toEqual(pack.selfIntro);
});

it('搜索、练习和侧栏导航共用一份草稿，取消离开不重置，确认后才切页', async () => {
  fixture();
  const api = window.shida;
  vi.mocked(api.listPackages).mockResolvedValue([{...pack, predictedQuestions: [{
    qaId: 'q', category: 'project', question: '如何评估？', intent: '指标',
    referenceAnswer: '示例', mastered: false,
  }]}, {...pack, name: '目标岗位', company: '示例科技', packageId: 'p2'}]);
  fireEvent.click(await screen.findByRole('button', {name: '面试包'}));
  await screen.findByLabelText('包名称');
  change('搜索面试包', '示例科技');
  expect(within(screen.getByRole('group', {name: '岗位包列表'})).queryByText('通用面试')).toBeNull();
  expect(screen.getByText('目标岗位')).toBeTruthy();
  click('资料与偏好'); fireEvent.click(screen.getByText(/本岗专属自我介绍覆盖/));
  change('自我介绍', '待保存内容');
  click('考点拆解与模拟练');
  fireEvent.click(screen.getByLabelText('已掌握'));
  click('知识库'); click('取消');
  expect(screen.getByText(/已掌握 1 \/ 1/)).toBeTruthy();
  click('资料与偏好');
  expect(screen.getByDisplayValue('待保存内容')).toBeTruthy();
  click('知识库'); click('确认放弃');
  await ready('选择文件导入');
  expect(api.updatePackage).not.toHaveBeenCalled();
});

it('知识库筛选只匹配本地标题与类型，切换资料不展示旧分块', async () => {
  fixture();
  const api = window.shida;
  const other = {...doc, documentId: 'other', versionId: 'v2', title: '中文简历', docKind: 'resume' as const};
  vi.mocked(api.listDocuments).mockResolvedValue([doc, other]);
  vi.mocked(api.getDocumentDetail).mockResolvedValue({...doc, chunks: [{
    chunkId: 'c1', versionId: 'v', ordinal: 0, titlePath: '指标', text: '项目独有摘录',
    charStart: 0, charEnd: 6,
  }]});
  fireEvent.click(await screen.findByText('知识库'));
  await ready('分块详情'); click('分块详情');
  await screen.findByText('项目独有摘录');
  change('筛选资料类型', 'resume');
  expect(screen.queryByText('项目独有摘录')).toBeNull();
  expect(screen.getByRole('heading', {name: '中文简历'})).toBeTruthy();
  change('搜索资料', '手册');
  expect(screen.getByText('没有匹配的资料')).toBeTruthy();
  click('清空筛选');
  expect(screen.getByRole('heading', {name: '项目手册'})).toBeTruthy();
  expect(api.searchLibrary).not.toHaveBeenCalled();
});

it('打开已有建库任务时可以直接取消，结束后恢复本地重建', async () => {
  fixture();
  const api = window.shida;
  const local = {...await api.embeddingStatus(), localModelReady: true};
  vi.mocked(api.embeddingStatus).mockResolvedValue(local);
  vi.mocked(api.listDocuments).mockResolvedValueOnce([{...doc, parseStatus: 'indexing'}])
      .mockResolvedValue([doc]);
  vi.mocked(api.cancelIndexRebuild).mockResolvedValue(local);
  fireEvent.click(await screen.findByText('知识库'));
  await ready('向量索引'); click('向量索引');
  expect(button('更新索引').matches(':disabled')).toBe(true);
  click('取消重建');
  await ready('更新索引');
  expect(api.cancelIndexRebuild).toHaveBeenCalledOnce();
  expect(screen.queryByText('取消重建')).toBeNull();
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

it('概览随资料选择实时更新，跨搜索保留已选知识，撤销项不计入', async () => {
  fixture();
  const api = window.shida;
  api.getGlobalSelfIntro = async () => ({selfIntro: '你好'});
  vi.mocked(api.listPackages).mockResolvedValue([{...pack, documentVersionIds: ['k', 'x']}]);
  vi.mocked(api.listDocuments).mockResolvedValue([doc,
    {...doc, versionId: 'k', docKind: 'knowledge', title: '知识', parseStatus: 'hybrid_ready'},
    {...doc, versionId: 'r', docKind: 'resume', title: '履历'},
    {...doc, versionId: 'x', parseStatus: 'revoked'}]);
  fireEvent.click(await screen.findByRole('button', {name: '面试包'}));
  await screen.findByText('全局自我介绍：已填 2 字');
  expect(screen.getByText('关联资料 1 份')).toBeTruthy();
  expect(screen.getByText('考点：未拆')).toBeTruthy();
  click('资料与偏好');
  expect(screen.getByText(/默认使用全局通用稿/).closest('details')?.open).toBe(false);
  expect(within(screen.getByRole('region', {name: '公共知识'})).getByText('混合就绪')).toBeTruthy();
  change('搜索资料标题', '项目');
  expect(screen.queryByText('履历')).toBeNull();
  expect(screen.getByText('仅全文')).toBeTruthy();
  click('一键勾选个人履历');
  expect(screen.getByText('关联资料 3 份')).toBeTruthy();
  change('搜索资料标题', '');
  for (const name of ['简历 · 履历', '项目资料 · 项目手册', '公共知识 · 知识']) {
    expect(screen.getByLabelText<HTMLInputElement>(name).checked).toBe(true);
  }
});

it('术语支持粘贴、回车、采纳建议、词包去重与高级折叠', async () => {
  fixture();
  vi.mocked(window.shida.listPackages).mockResolvedValue([pack]);
  fireEvent.click(await screen.findByRole('button', {name: '面试包'}));
  const input = await screen.findByLabelText('领域术语');
  expect(screen.getByText(/高级：手动固定错词替换/).closest('details')?.open).toBe(false);
  fireEvent.paste(input, {clipboardData: {getData: () => 'GRPO、grpo，pytroch'}});
  expect(screen.getByText('领域术语 2 个')).toBeTruthy();
  click('采纳 PyTorch');
  expect(button('移除术语 PyTorch')).toBeTruthy();
  change('领域术语', 'SQL');
  fireEvent.keyDown(input, {key: 'Enter'});
  click('+ RL / 后训练');
  expect(screen.getByText('领域术语 17 个')).toBeTruthy();
  expect(button('移除术语 SQL')).toBeTruthy();
});

it('考点内筛选模拟题，单个与整批回填去重后随掌握状态保存', async () => {
  fixture();
  const api = window.shida;
  const question = {qaId: 'a', question: '如何用 Redis？', intent: 'RAG', category: 'project' as const,
    referenceAnswer: '参考', mastered: false};
  vi.mocked(api.listPackages).mockResolvedValue([{...pack, glossary: [{term: 'rag'}],
    matrix: [{requirement: 'RAG', category: 'explicit', judgment: 'gap', actionAdvice: '实测',
      evidenceSummary: 'KV Cache and redis', followUps: ['如何用 Redis？', '验证 QPS']}],
    predictedQuestions: [question, {...question, qaId: 'b', question: '旧题', mastered: true}]}]);
  vi.mocked(api.updatePackage).mockImplementation(async value => value);
  fireEvent.click(await screen.findByRole('button', {name: '面试包'}));
  await screen.findByText('考点：已拆 1 条');
  click('考点拆解与模拟练');
  const card = within(screen.getByRole('article'));
  expect(card.getByRole('heading', {name: 'RAG'})).toBeTruthy();
  expect(card.getByText(/模拟题 · 如何用 Redis/)).toBeTruthy();
  expect(card.getByText(/模拟题 · 旧题/)).toBeTruthy();
  click('仅看未掌握');
  expect(card.queryByText(/旧题/)).toBeNull();
  click('+ Redis'); click('全部加入术语表');
  expect(screen.getByText('领域术语 4 个')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('已掌握'));
  click('保存面试包');
  await screen.findByText('面试包已保存');
  const saved = vi.mocked(api.updatePackage).mock.calls[0][0];
  expect(saved.glossary).toEqual([{term: 'rag'}, {term: 'Redis'}, {term: 'KV Cache'}, {term: 'QPS'}]);
  expect(saved.predictedQuestions.every(q => q.mastered)).toBe(true);
});
