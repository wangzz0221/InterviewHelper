/** 设置与知识库共用下载状态。仅显式点击才启动下载，离开页面不终止 Core 的任务。 */
import type {EmbeddingProviderStatus, ModelDownloadStatus} from '@shida/contracts';
import {useEffect, useRef, useState, type ReactNode} from 'react';

function mb(bytes: number): string {
  return (bytes / 1048576).toFixed(1) + ' MB';
}

/** 每次进入页面先查询已有任务，后续只在下载中轮询；取消时废弃尚未返回的旧进度。 */
export function ModelDownload({ready, refresh, children}: {
  children?: ReactNode;
  ready: boolean; refresh: (status: EmbeddingProviderStatus) => void;
}) {
  const api = window.shida;
  const [status, setStatus] = useState<ModelDownloadStatus>();
  const [busy, setBusy] = useState(false);
  const [error, report] = useState('');
  const revision = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>|undefined>(undefined);

  async function update(action: () => Promise<ModelDownloadStatus>, manual = false) {
    clearTimeout(timer.current);
    const id = ++revision.current;
    if (manual) setBusy(true);
    report('');
    try {
      const next = await action();
      if (id !== revision.current) return;
      setStatus(next);
      if (next.state === 'downloading') {
        timer.current = setTimeout(() => void update(api.modelDownloadStatus), 500);
      } else if (next.state === 'completed') {
        // 下载回执不等于模型已能推理，以热初始化后的服务状态为准。
        const current = await api.embeddingStatus();
        if (id === revision.current) refresh(current);
      }
    } catch {
      if (id === revision.current) report('操作未确认，请刷新下载状态。');
    } finally {
      if (id === revision.current) setBusy(false);
    }
  }

  useEffect(() => {
    void update(api.modelDownloadStatus);
    return () => { ++revision.current; clearTimeout(timer.current); };
  }, [api]);

  return <div className="model-download">
    <div className={children ? 'vector-tools' : 'row'}>
      {children}
      {status?.state === 'downloading' ?
        <button disabled={busy} onClick={() => void update(api.cancelModelDownload, true)}>取消下载</button> :
        <button disabled={busy} onClick={() => void update(api.startModelDownload, true)}>
          {ready ? '重新校验本地模型' : '一键下载本地向量模型'}</button>}
      <button onClick={() => void api.openBgeModelPage().catch(() => report('无法打开官方页。'))}>
        打开 BGE 模型官方页 ↗</button>
    </div>
    {status?.state === 'downloading' && <div className="row">
      <small>{status.currentFile}</small>
      <progress aria-label="本地模型下载进度" max={status.totalBytes || 1}
          value={status.totalBytes ? status.downloadedBytes : undefined}/>
      <small>{mb(status.downloadedBytes)} / {status.totalBytes ? mb(status.totalBytes) : '总量待确认'}</small>
    </div>}
    {status?.message && <small role={status.state === 'failed' ? 'alert' : 'status'}>{status.message}</small>}
    {error && <div role="alert">{error}
      <button onClick={() => void update(api.modelDownloadStatus, true)}>刷新下载状态</button></div>}
  </div>;
}
