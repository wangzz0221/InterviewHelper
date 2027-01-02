/** 图文仅保留在当前包的导入区，提取后直接对应填入草稿，并支持单步撤销。 */
import {useEffect, useRef, useState} from 'react';
import type {InterviewPackage} from '@shida/contracts';
import {isCommonGlossaryTerm} from '../glossaryPresets';
import type {EditorProps} from './PackageEditor';

interface Shot {
  dataBase64: string;
  thumbnail: HTMLCanvasElement;
}

interface UndoState {
  prev: Partial<InterviewPackage>;
  summary: string;
}

/** 异步任务可能仍持有旧数组，主动解除对编码串与画布像素的引用。 */
function release(shots: Shot[]) {
  for (const shot of shots) {
    shot.dataBase64 = '';
    shot.thumbnail.width = 0;
  }
}

const THUMB_W = 48;
const THUMB_H = 36;

/** 直接绘制统一小尺寸缩略图（居中裁剪铺满），避免放宽页面图片来源策略或生成持久文件。 */
async function compress(file: File): Promise<Shot> {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const thumbnail = document.createElement('canvas');
    thumbnail.width = THUMB_W;
    thumbnail.height = THUMB_H;
    const cover = Math.max(THUMB_W / canvas.width, THUMB_H / canvas.height);
    const sw = THUMB_W / cover;
    const sh = THUMB_H / cover;
    const sx = (canvas.width - sw) / 2;
    const sy = (canvas.height - sh) / 2;
    thumbnail.getContext('2d')!.drawImage(canvas, sx, sy, sw, sh, 0, 0, THUMB_W, THUMB_H);
    return {thumbnail, dataBase64: canvas.toDataURL('image/jpeg', 0.88).split(',')[1]};
  } finally {
    bitmap.close();
  }
}

const fieldMappings = [
  ['name', 'suggestedName'],
  ['company', 'company'],
  ['role', 'role'],
  ['level', 'level'],
  ['jdSummary', 'jdSummary'],
  ['rawJd', 'cleanJd'],
  ['codeLanguage', 'codeLanguage'],
] as const;

export function PackageImport({pkg, patch}: EditorProps) {
  const [text, setText] = useState('');
  const [shots, setShots] = useState<Shot[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [undoState, setUndoState] = useState<UndoState>();
  const generation = useRef(0);
  const held = useRef<Shot[]>([]);
  const visual = shots.length > 0;
  const kind = visual ? '视觉模型' : '回答模型';
  const lookup = () => visual ? window.shida.visionStatus() : window.shida.llmStatus();

  useEffect(() => () => {
    generation.current++;
    release(held.current);
  }, []);

  function updateShots(next: Shot[]) {
    release(held.current.filter(item => !next.includes(item)));
    held.current = next;
    setShots(next);
  }

  function reset() {
    generation.current++;
    updateShots([]);
    setText('');
    setBusy(false);
    setError('');
    setUndoState(undefined);
  }

  function undo() {
    if (!undoState) return;
    patch(undoState.prev);
    setUndoState(undefined);
  }

  async function add(files: File[]) {
    if (busy || !files.length) return;
    if (shots.length + files.length > 4) return setError('最多添加 4 张截图');
    if (files.some(file => !/^image\/(png|jpeg|webp)$/.test(file.type))) {
      return setError('仅支持 PNG、JPEG、WebP');
    }
    const id = ++generation.current;
    setBusy(true);
    setError('');
    try {
      const batch = [...shots];
      for (const file of files) {
        batch.push(await compress(file));
        if (id !== generation.current) return;
      }
      if (batch.reduce((sum, shot) => sum + shot.dataBase64.length, 0) > 12 << 20) {
        return setError('截图总量超过 12 MiB');
      }
      updateShots(batch);
    } catch {
      if (id === generation.current) setError('无法读取截图，请检查图片格式');
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  async function extract() {
    const id = ++generation.current;
    setBusy(true);
    setError('');
    setUndoState(undefined);
    try {
      const current = await lookup();
      if (id !== generation.current) return;
      if (!current.configured) {
        return setError('请先在设置中配置' + kind);
      }
      const result = await window.shida.extractPackage({
        text,
        images: shots.map(({dataBase64}) => ({mimeType: 'image/jpeg', dataBase64})),
      });
      if (id !== generation.current) return;

      // 提取结果直接写入未保存的内存草稿，并记录原值以便单步撤销。
      const changes: Partial<InterviewPackage> = {};
      const prev: Partial<InterviewPackage> = {};
      let fieldCount = 0;
      for (const [key, source] of fieldMappings) {
        const value = result[source]?.trim() ?? '';
        if (!value) continue;
        prev[key] = pkg[key];
        changes[key] = key === 'rawJd' && pkg.rawJd.trim() ?
          pkg.rawJd + '\n\n' + value : value;
        fieldCount++;
      }

      const glossary = pkg.glossary ?? [];
      const known = new Set(glossary.map(item => item.term.toLowerCase()));
      const added: NonNullable<InterviewPackage['glossary']> = [];
      for (const item of result.suggestedTerms) {
        const term = item.term.trim();
        const key = term.toLowerCase();
        if (!term || isCommonGlossaryTerm(term) || known.has(key)) continue;
        if (glossary.length + added.length >= 120) break;
        known.add(key);
        added.push(item.note ? {term, note: item.note} : {term});
      }
      if (added.length) {
        prev.glossary = glossary;
        changes.glossary = [...glossary, ...added];
      }

      if (!fieldCount && !added.length) {
        return setError('未提取到新的岗位信息，请补充文字或截图');
      }

      const parts = [
        fieldCount ? `已自动填入 ${fieldCount} 项岗位信息` : '',
        added.length ? `新增 ${added.length} 个专业术语` : '',
      ].filter(Boolean);
      patch(changes);
      // 填入草稿后立即清空输入与截图，释放编码串和画布内存。
      updateShots([]);
      setText('');
      setUndoState({prev, summary: `${parts.join('，')}（未保存）`});
    } catch {
      if (id === generation.current) setError('岗位提取失败，请检查模型配置或输入后重试');
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  return <section className="inset pack-import" aria-label="快速导入" tabIndex={0}
      onDragOver={e => e.preventDefault()}
      onDrop={e => { e.preventDefault(); void add(Array.from(e.dataTransfer.files)); }}
      onPaste={e => {
        if (!e.clipboardData.files?.length) return;
        e.preventDefault();
        void add(Array.from(e.clipboardData.files));
      }}>
    <strong>快速导入</strong>
    <textarea aria-label="岗位文字" rows={2} maxLength={32768}
        placeholder="粘贴岗位文字，或拖入 / Ctrl+V 粘贴截图"
        disabled={busy} value={text} onChange={e => setText(e.target.value)}/>
    {shots.length > 0 && <div className="row pack-import-shots">
      {shots.map((shot, index) => <button type="button" key={index} disabled={busy}
          aria-label={'移除截图 ' + (index + 1)}
          onClick={() => updateShots(shots.filter(item => item !== shot))}>
        <canvas width={THUMB_W} height={THUMB_H} ref={node => {
          node?.getContext('2d')?.drawImage(shot.thumbnail, 0, 0);
        }}/> ×</button>)}
    </div>}
    <div className="row pack-import-actions">
      <label className={'pack-upload-btn' + (busy ? ' is-disabled' : '')}>
        上传截图{shots.length > 0 ? ` (${shots.length}/4)` : ''}
        <input type="file" multiple accept="image/png,image/jpeg,image/webp" disabled={busy}
            onChange={e => {
              void add(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}/>
      </label>
      {(busy || visual || text || error) && <button type="button" onClick={reset}>清空</button>}
      <span className="spacer"/>
      <button type="button" className="primary" disabled={busy || (!visual && !text.trim())}
          onClick={extract}>{busy ? '正在提取…' : 'AI 一键提取'}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {undoState && <div className="pack-import-feedback">
      <small>{undoState.summary}</small>
      <button type="button" onClick={undo}>撤销本次填入</button>
    </div>}
  </section>;
}
