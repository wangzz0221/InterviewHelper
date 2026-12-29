/** 工作台、试搜和准备页共用业务名称，避免将“配置了模型”误报成“已有向量命中”。 */
import type {Answer, Citation, DocKind, EmbeddingProviderStatus, TriggerMode} from '@shida/contracts';
import {useState} from 'react';
import {StealthSelect} from './StealthSelect';

export const kinds: Record<DocKind, string> = {
  resume: '简历', project: '项目资料', jd: '岗位描述', knowledge: '公共知识', qa: '参考问答',
};
export const modes = {auto: '全自动', semi: '半自动', manual: '完全手动'};
const channels = {fts: '全文', vector: '向量', hybrid: '混合'};

/** 顺序固定，保存值始终使用协议枚举。 */
export function ModeSelect({value, change, disabled, label = '问答触发模式'}: {
  value: TriggerMode; change: (value: TriggerMode) => void; disabled?: boolean; label?: string;
}) {
  return <StealthSelect aria-label={label} disabled={disabled} value={value}
      onChange={next => change(next as TriggerMode)}
      options={Object.entries(modes).map(([id, title]) => ({value: id, label: title}))}/>;
}

/** 生效模式取自活跃代，不根据用户尚未保存的配置推测。 */
export function retrieval(status?: EmbeddingProviderStatus): string {
  if (!status) return '检索状态待确认';
  if (status.activeRetrievalMode === 'local_hybrid') return '本地混合检索（ONNX BGE + FTS5）';
  if (status.activeRetrievalMode === 'cloud_hybrid') return '云端向量 + 本地全文';
  return status.mode === 'local' && !status.localModelReady ?
      '仅全文检索（未检测到本地向量模型）' : '仅全文检索（尚无可用向量索引）';
}

/** 摘录始终作为纯文本展示，冲突提示和撤销标记不能被资料中的标记语言遮盖。 */
export function Evidence({items}: {items: Citation[]}) {
  return <div className="evidence">{items.map((item, i) =>
    <article key={item.chunkId}>
      <strong>[{item.citationIndex || i + 1}] {item.revoked ? '已撤销资料' : item.documentTitle}</strong>
      {item.revoked ? <p className="danger">该资料已撤销</p> : <>
        <small> {kinds[item.docKind]} · {item.score === 0 ? '相邻原文' :
          channels[item.channel] + ' · 得分 ' + item.score.toFixed(3)}
          {item.titlePath && ' · ' + item.titlePath}{item.pageNumber && ' · 第 ' + item.pageNumber + ' 页'}</small>
        <p>{item.snippet}</p>
        {item.conflictNote && <p className="warning">指标冲突：{item.conflictNote}</p>}
      </>}
    </article>)}</div>;
}

/** 历史与实时共用错误及证据面板，回看时同样呈现服务端重新核验的撤销状态。 */
export function AnswerDetails({answer}: {answer: Answer}) {
  return <>
    {answer.errorMessage && <p className="warning" role="alert">{answer.errorMessage}</p>}
    {answer.citations.length > 0 && <details className="inset">
      <summary>引用依据（{answer.citations.length}）</summary>
      <Evidence items={answer.citations}/>
    </details>}
  </>;
}

/** 管理操作期间锁住相应表单，禁止重复提交；日志或底层异常不进入视图。 */
export function useOperation() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function run(action: () => Promise<string|void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      setMessage(await action() || '');
    } catch (error) {
      const code = String(error);
      setMessage(code.includes('MODEL_KEY_REQUIRED') ? '首次保存或更换地址时，必须重新输入此服务的 API Key。' :
        code.includes('STORAGE') ? '安全存储不可用或写入失败，未降级为明文。' :
        code.includes('FILE_INVALID') ? '请选择不超过 20 MB 的 MD、TXT、DOCX 或 PDF 文件。' :
        '操作未完成，请检查输入、本机服务或刷新后重试。');
    } finally {
      setBusy(false);
    }
  }
  return {busy, run, message, setMessage};
}
