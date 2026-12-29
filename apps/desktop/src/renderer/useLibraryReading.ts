/** 一份资料一次显式请求。轮询只读任务状态，离开时关闭还在等待的外发批次。 */
import {useEffect, useRef, useState} from 'react';
import type {DocumentSummary, LlmProviderStatus, ReadingView, StructureJob} from '@shida/contracts';

/** 粘贴内容独立于上传文件，新的粘贴记录统一标记为纯文本。 */
export function isMarkdown(doc: DocumentSummary): boolean {
  return /\.md$/i.test(doc.fileName);
}

export function useLibraryReading(refresh: () => Promise<DocumentSummary[]>, report: (msg: string) => void) {
  const [llm, model] = useState<LlmProviderStatus>();
  const [modelState, indicate] = useState<'loading'|'failed'|'ready'>('loading');
  const modelSerial = useRef(0);
  const [job, update] = useState<StructureJob>();
  const [reader, display] = useState<{doc: DocumentSummary; view: ReadingView}>();
  const [pending, setPending] = useState(false);
  const [progress, describe] = useState('');
  const ticket = useRef<{jobId: string; documentId: string} | undefined>(undefined);
  const serial = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const api = window.shida;

  function abandon() {
    serial.current++;
    clearTimeout(timer.current);
    if (ticket.current) {
      void api.structureAction({...ticket.current, action: 'cancel'}).catch(() => {});
      ticket.current = undefined;
    }
  }
  function close() {
    if (job?.status === 'preview' && !pending) report('已放弃预览，资料结构未变。');
    reset();
  }
  function reset() {
    abandon();
    display(undefined);
    update(undefined);
    setPending(false);
    describe('');
  }
  /** 读取状态只访问本机。撤销过期结果，不沿用上次失败前的服务地址。 */
  async function reloadModel() {
    const id = ++modelSerial.current;
    indicate('loading');
    model(undefined);
    try {
      const status = await api.llmStatus();
      if (id !== modelSerial.current) return;
      model(status);
      indicate('ready');
      return status;
    } catch {
      if (id === modelSerial.current) indicate('failed');
    }
  }
  useEffect(() => {
    void reloadModel();
    return () => { modelSerial.current++; abandon(); };
  }, [api]);

  async function open(doc: DocumentSummary) {
    const step = ++serial.current;
    setPending(true);
    describe('正在读取资料');
    report('');
    try {
      const value = await api.getDocumentDetail(doc.documentId);
      if (step !== serial.current) return;
      if (value.versionId === doc.versionId && value.parseStatus !== 'revoked' && value.reading) {
        display({doc: value, view: value.reading});
      } else report('暂无可读结构，请先使用本地解析。');
    } catch {
      if (step === serial.current) report('读取资料失败，请刷新后重试。');
    } finally {
      if (step === serial.current) setPending(false);
    }
  }

  async function track(doc: DocumentSummary, step: number, request: Promise<StructureJob>) {
    try {
      const next = await request;
      if (step !== serial.current) {
        if (next.status === 'working' || next.status === 'preview') void api.structureAction({jobId: next.jobId,
          documentId: doc.documentId, action: 'cancel'}).catch(() => {});
        return;
      }
      if (next.documentId !== doc.documentId || next.jobId !== ticket.current?.jobId) {
        throw new Error('整理票据失效');
      }
      update(next);
      if (next.status === 'working' || next.status === 'applying') {
        const key = ticket.current;
        timer.current = setTimeout(() => {
          if (step === serial.current) void track(doc, step, api.structureAction({...key, action: 'status'}));
        }, 450);
        return;
      }
      if (next.status === 'preview' && next.view) {
        display({doc, view: next.view});
        setPending(false);
        return;
      }
      ticket.current = undefined;
      if (next.status === 'done') {
        const docs = await refresh().catch(() => undefined);
        if (step !== serial.current) return;
        const saved = docs?.find(item => item.documentId === doc.documentId);
        const action = reader?.view.mode === 'ai' ? 'AI 解析已应用' : '本地解析已应用';
        const result = !saved ? '请刷新资料列表。' : saved.parseStatus === 'hybrid_ready' ?
          '全文和向量索引已更新。' : '全文索引已更新。';
        report('《' + doc.title + '》' + action + '，' + result);
      } else report(next.message || '整理已停止，原有资料仍可使用。');
      reset();
    } catch {
      if (step !== serial.current) return;
      reset();
      report('未能取得整理结果，请刷新资料并检查问答模型设置。');
    }
  }

  function start(doc: DocumentSummary, useAi: boolean) {
    if (ticket.current) return;
    if (!doc.charCount) {
      report('未提取到文字。扫描件请先做文字识别再导入。');
      return;
    }
    if (useAi && isMarkdown(doc)) {
      report('Markdown 已使用本地解析，未调用 AI。');
      return;
    }
    if (useAi && !llm?.configured) {
      report('暂未连接问答模型，已保留本地解析。请重试或到设置中配置。');
      void reloadModel();
      return;
    }
    const commandId = crypto.randomUUID();
    ticket.current = {documentId: doc.documentId, jobId: commandId};
    report('');
    describe(useAi ? 'AI 正在排版为 Markdown' : '正在本地解析');
    setPending(true);
    void track(doc, ++serial.current, api.organizeDocument({
      documentId: doc.documentId, versionId: doc.versionId, commandId,
      revision: doc.structureRevision ?? 0, useAi,
      ...(useAi ? {model: llm?.model, baseUrl: llm?.baseUrl} : {}),
    }));
  }

  function apply() {
    if (!reader || !ticket.current || pending) return;
    setPending(true);
    describe('正在应用整理结果并更新索引');
    void track(reader.doc, ++serial.current, api.structureAction({...ticket.current, action: 'apply'}));
  }
  async function cancel() {
    const current = ticket.current;
    const step = ++serial.current;
    clearTimeout(timer.current);
    if (!current) { reset(); return; }
    describe('正在取消处理');
    try {
      const result = await api.structureAction({...current, action: 'cancel'});
      if (step !== serial.current) return;
      ticket.current = undefined;
      if (result.status === 'done') {
        await refresh();
        report('处理已完成，资料结构已更新。');
      } else report(result.message || '已取消处理，原有资料仍可使用。');
    } catch {
      if (step === serial.current) report('暂时无法确认处理状态，请刷新资料。');
    }
    if (step === serial.current) reset();
  }
  return {llm, modelState, reloadModel, reader, start, open, close, pending, progress, cancel, job, apply};
}
