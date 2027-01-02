/** 图文只保留在当前包的导入区，提取与修改草稿分开确认。 */
import {useEffect, useRef, useState} from 'react';
import type {LlmProviderStatus} from '@shida/contracts';
import type {ExtractedPackageDraft} from '../bridge';
import type {EditorProps} from './PackageEditor';

interface Shot {
  dataBase64: string;
  thumbnail: HTMLCanvasElement;
}

/** 异步任务可能仍持有旧数组，主动解除对编码串与画布像素的引用。 */
function release(shots: Shot[]) {
  for (const shot of shots) {
    shot.dataBase64 = '';
    shot.thumbnail.width = 0;
  }
}

/** 直接绘制缩略图，避免放宽页面的图片来源策略或生成持久文件。 */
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
    thumbnail.width = 72;
    thumbnail.height = 54;
    const ratio = Math.min(72 / canvas.width, 54 / canvas.height);
    thumbnail.getContext('2d')!.drawImage(canvas, 0, 0, canvas.width * ratio, canvas.height * ratio);
    return {thumbnail, dataBase64: canvas.toDataURL('image/jpeg', 0.88).split(',')[1]};
  } finally {
    bitmap.close();
  }
}

const fields = [
  ['name', 'suggestedName', '建议包名'], ['company', 'company', '公司'],
  ['role', 'role', '岗位'], ['level', 'level', '级别'],
  ['jdSummary', 'jdSummary', '精简岗位画像'], ['rawJd', 'cleanJd', '完整 JD'],
  ['codeLanguage', 'codeLanguage', '默认代码语言'],
] as const;

function Preview({pkg, patch, draft, reset}: EditorProps & {
  draft: ExtractedPackageDraft; reset: () => void;
}) {
  const [selected, setSelected] = useState(new Set<string>());
  const [replace, setReplace] = useState(false);
  const glossary = pkg.glossary ?? [];
  const known = new Set(glossary.map(item => item.term.toLowerCase()));
  const terms = draft.suggestedTerms.filter(({term}) => {
    const key = term.toLowerCase();
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  const additions = terms.filter(item => selected.has('term:' + item.term));
  const overflow = additions.length + glossary.length > 120;
  function check(key: string, label: string) {
    return <label className="row"><input type="checkbox" checked={selected.has(key)}
        onChange={e => {
          const next = new Set(selected);
          if (e.target.checked) next.add(key);
          else next.delete(key);
          setSelected(next);
        }}/>{label}</label>;
  }
  function apply() {
    const changes: Partial<EditorProps['pkg']> = {};
    for (const [key, source] of fields) {
      if (!selected.has(key)) continue;
      changes[key] = key === 'rawJd' && !replace && pkg.rawJd ?
        pkg.rawJd + '\n\n' + draft.cleanJd : draft[source];
    }
    if (additions.length) changes.glossary = [...glossary, ...additions];
    patch(changes);
    reset();
  }
  return <div className="inset">
    <strong>差异预览 · 仅勾选项写入草稿</strong>
    {fields.map(([key, source, label]) => draft[source] && <div key={key}>
      {check(key, label)}
      <div className="fields">
        <label>当前<textarea readOnly value={pkg[key] ?? ''}/></label>
        <label>建议<textarea readOnly value={draft[source]}/></label>
      </div>
      {key === 'rawJd' && <div className="row">{['追加', '替换'].map((name, i) =>
        <label key={name}><input type="radio" name="jdMode" checked={replace === !!i}
            onChange={() => setReplace(!!i)}/>{name}</label>)}</div>}
    </div>)}
    <div className="row" style={{flexWrap: 'wrap'}}>
      {terms.map(({term, note}) => <span className="inset" key={term} style={{borderRadius: 20}}>
        {check('term:' + term, term)}{note && <small>{note}</small>}</span>)}
    </div>
    {overflow && <small>术语总数不能超过 120 条，请减少选择</small>}
    <button className="primary" disabled={!selected.size || overflow} onClick={apply}>应用所选</button>
  </div>;
}

function destination(status?: LlmProviderStatus): string {
  if (!status?.configured || !status.model) return '';
  try {
    return new URL(status.baseUrl).host + ' · ' + status.model;
  } catch {
    return '';
  }
}

export function PackageImport({pkg, patch}: EditorProps) {
  const [text, setText] = useState('');
  const [shots, setShots] = useState<Shot[]>([]);
  const [draft, setDraft] = useState<ExtractedPackageDraft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [target, setTarget] = useState<LlmProviderStatus>();
  const generation = useRef(0);
  const visual = shots.length > 0;
  const kind = visual ? '视觉模型' : '回答模型';
  const lookup = () => visual ? window.shida.visionStatus() : window.shida.llmStatus();
  useEffect(() => {
    let active = true;
    setTarget(undefined);
    void lookup().then(value => { if (active) setTarget(value); }).catch(() => {});
    return () => { active = false; };
  }, [visual]);
  const held = useRef<Shot[]>([]);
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
    setDraft(undefined);
    setBusy(false);
    setError('');
  }

  async function add(files: File[]) {
    if (busy || draft || !files.length) return;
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
    try {
      const current = await lookup();
      if (id !== generation.current) return;
      if (!current.configured || current.baseUrl !== target?.baseUrl || current.model !== target.model) {
        setTarget(current);
        return setError('模型设置已变化，请核对后重新提取');
      }
      const result = await window.shida.extractPackage({text,
        images: shots.map(({dataBase64}) => ({mimeType: 'image/jpeg', dataBase64}))});
      if (id !== generation.current) return;
      if (fields.some(([, source]) => result[source]) || result.suggestedTerms.length) setDraft(result);
      else setError('未提取到岗位信息，请补充文字或截图');
    } catch {
      if (id === generation.current) setError('岗位提取失败，请检查模型配置或输入后重试');
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  const locked = busy || !!draft;
  const label = destination(target);
  return <section className="inset" aria-label="快速导入" tabIndex={0}
      onDragOver={e => e.preventDefault()}
      onDrop={e => { e.preventDefault(); void add(Array.from(e.dataTransfer.files)); }}
      onPaste={e => {
        if (!e.clipboardData.files?.length) return;
        e.preventDefault();
        void add(Array.from(e.clipboardData.files));
      }}>
    <strong>快速导入 · {shots.length}/4</strong>
    <label>上传截图，也可拖入或 Ctrl+V 粘贴
      <input type="file" multiple accept="image/png,image/jpeg,image/webp" disabled={locked}
          onChange={e => {
            void add(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}/>
    </label>
    <div className="row" style={{flexWrap: 'wrap'}}>
      {shots.map((shot, index) => <button key={index} disabled={locked}
          aria-label={'移除截图 ' + (index + 1)}
          onClick={() => updateShots(shots.filter(item => item !== shot))}>
        <canvas width={72} height={54} ref={node => {
          node?.getContext('2d')?.drawImage(shot.thumbnail, 0, 0);
        }}/> ×</button>)}
    </div>
    <textarea aria-label="岗位文字" rows={2} maxLength={32768} placeholder="粘贴岗位文字或截图"
        disabled={locked} value={text} onChange={e => setText(e.target.value)}/>
    <div className="row" style={{flexWrap: 'wrap'}}>
      <button disabled={locked || !label || (!visual && !text.trim())}
          onClick={extract}>AI 一键提取</button>
      <small>{label ? '发送至' + kind + ' · ' + label : '请先在设置中配置' + kind}</small>
      {(busy || visual || text || error) && <button onClick={reset}>取消导入</button>}
    </div>
    {busy && <small>正在处理…</small>}
    {error && <p role="alert">{error}</p>}
    {draft && <Preview {...{pkg, patch, draft, reset}}/>}
  </section>;
}
