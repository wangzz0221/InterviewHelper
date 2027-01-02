/** 两种格式共用白名单，避免快照新增内部字段时被自动导出。 */
import {writeFile} from 'node:fs/promises';
import {join, parse, win32} from 'node:path';
import type {Citation, Snapshot} from '@shida/contracts';

/** 对正文中常见的凭据和本机敏感路径做遮蔽，避免吞掉同行后续正文或接口路径。 */
function clean(value: string): string {
  return value
      .replace(/(?:file:\/\/\/|(?<![a-z])[a-z]:[\\/]|\\\\|(?<![\w:/<])\/(?:Users|home|root|var|etc|tmp|private|opt|mnt)\/)[^\s"'<>，。`]*/gi, '[路径已隐藏]')
      .replace(/(?:api[ _-]?key|密钥)["']?\s*[:=：]\s*["']?(?:Bearer\s+)?[^\s"',}]+|Bearer\s+[^\s"',}]+|\b(?:sk-|AIza)[\w-]+/gi, '[密钥已隐藏]');
}

function citationSummary(c: Citation) {
  return c.revoked ? {revoked: true, snippet: '[已撤销资料]'} : {
    citationIndex: c.citationIndex, documentTitle: clean(c.documentTitle),
    snippet: clean(c.snippet), conflictNote: c.conflictNote && clean(c.conflictNote),
  };
}

function project(s: Snapshot) {
  const numbers = new Map(s.questions.map((q, i) => [q.questionId, i + 1]));
  const timeline = s.segments.filter(line => line.isFinal)
      .sort((a, b) => a.startMs - b.startMs).map(line => ({
        startMs: line.startMs, endMs: line.endMs, source: line.source, text: clean(line.text),
        translation: clean(s.translations[line.segmentId] ?? ''),
      }));
  const elapsed = Date.parse(s.endedAt ?? '') - Date.parse(s.startedAt);
  const session = {
    sessionId: clean(s.sessionId), scenario: clean(s.scenario), packageName: clean(s.packageName ?? ''),
    startedAt: clean(s.startedAt), endedAt: s.endedAt ? clean(s.endedAt) : null,
    durationSeconds: Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed / 1000)) : null,
    status: s.status, questionCount: s.questions.length, segmentCount: timeline.length,
  };
  const questions = s.questions.map((q, index) => ({
    number: index + 1, kind: q.kind, triggerSource: q.triggerSource,
    parentNumber: q.parentQuestionId && numbers.get(q.parentQuestionId),
    versions: q.versions.map(v => ({
      questionRevision: v.questionRevision, text: clean(v.text),
      extractedStem: v.extractedStem && clean(v.extractedStem),
      answers: v.answers.map(a => ({
        attempt: a.attempt, status: a.status, codeLanguage: a.codeLanguage && clean(a.codeLanguage),
        oneShotInstruction: clean(a.promptSnapshot?.oneShotInstruction ?? ''),
        sourceText: clean(a.sourceText), citations: a.citations.map(citationSummary),
      })),
    })),
  }));
  const candidates = s.candidates.filter(c => c.status !== 'confirmed').map(c => ({
    text: clean(c.text), kind: c.kind, status: c.status,
    parentNumber: c.parentQuestionId && numbers.get(c.parentQuestionId),
  }));
  return {schemaVersion: 'shida-export-v1', session, timeline, questions, candidates};
}

/** 通过题号和父题号表达树，保留原始题序。 */
export function formatSessionJson(snapshot: Snapshot): string {
  return JSON.stringify(project(snapshot), null, 2);
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** YAML 双引号标量兼容 JSON 转义，额外处理 YAML 特有的换行和控制字符。 */
function scalar(value: string|number|null): string {
  return JSON.stringify(value).replace(/[\x7f-\x9f\u2028\u2029]/g,
      c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** 只按片段标识匹配译文，缺失结束时间时不推测时长。 */
export function formatSessionMarkdown(snapshot: Snapshot): string {
  const {session, timeline, questions, candidates} = project(snapshot);
  const lines = ['---', 'export_schema: shida-interview-export/v1'];
  for (const [key, value] of Object.entries(session)) {
    lines.push(key.replace(/[A-Z]/g, c => '_' + c.toLowerCase()) + ': ' + scalar(value));
  }
  lines.push('---', '', '## 场次概览', '',
      [session.scenario, session.packageName, session.startedAt, session.status,
        session.questionCount + ' 题', session.segmentCount + ' 条字幕'].filter(Boolean).join(' · '),
      '', '## 双轨对话时间线', '');
  for (const line of timeline) {
    const seconds = Math.floor(line.startMs / 1000);
    const time = pad(Math.floor(seconds / 60)) + ':' + pad(seconds % 60);
    lines.push('[' + time + '] ' + (line.source === 'system' ? '面试官' : '本人') + '：' + line.text);
    if (line.translation) lines.push('> 译文：' + line.translation);
    lines.push('');
  }
  lines.push('## 问答与追问记录', '');
  for (const q of questions) {
    lines.push('### 第 ' + q.number + ' 题' + (q.parentNumber ? '（父题：第 ' + q.parentNumber + ' 题）' : ''),
        '', '题型：' + (q.kind ?? '未知') + ' · 触发来源：' + (q.triggerSource ?? '未知'), '');
    for (const v of q.versions) {
      lines.push('#### 修订 ' + v.questionRevision, '', v.text, '');
      if (v.extractedStem) lines.push('提取题干：' + v.extractedStem, '');
      for (const a of v.answers) {
        lines.push('##### AI 回答 ' + a.attempt + ' · ' + a.status +
            (a.codeLanguage ? ' · ' + a.codeLanguage : ''), '');
        if (a.oneShotInstruction) lines.push('单次补充要求：' + a.oneShotInstruction, '');
        lines.push(a.sourceText, '');
        for (const c of a.citations) {
          lines.push(c.revoked ? '- ' + c.snippet :
            '- 参考 [' + c.citationIndex + '] ' + c.documentTitle + '：' + c.snippet);
          if (c.conflictNote) lines.push('  - 冲突提示：' + c.conflictNote);
        }
        lines.push('');
      }
    }
  }
  if (candidates.length) {
    lines.push('## 未展开的候选问题', '');
    for (const c of candidates) lines.push('- ' + c.kind + ' · ' + c.status + '：' + c.text);
  }
  return lines.join('\n') + '\n';
}

function component(value: string, limit: number): string {
  const name = Array.from(clean(value).replace(/[\\/:*?"<>|\x00-\x1f\x7f-\x9f]/g, '_').trim())
      .slice(0, limit).join('').replace(/[. ]+$/, '') || '未知';
  return /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name) ?
    '_' + name : name;
}

/** 使用本地开始时间，场景与短标识分别清洗，避免截断扩展名。 */
export function safeExportFileName(s: Snapshot, format: 'md'|'json'): string {
  const d = new Date(s.startedAt);
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes());
  return [stamp, component(s.scenario, 48), component(s.sessionId, 8)].join('-') + '.' + format;
}

/** 仅在名称已占用时重试，避免先检查再创建产生并发覆盖。 */
export async function writeUniqueFile(dir: string, fileName: string, content: string): Promise<string> {
  if (win32.basename(fileName) !== fileName || fileName.includes(':') || /^\.*$/.test(fileName)) {
    throw new Error('文件名无效');
  }
  const {name, ext} = parse(fileName);
  for (let i = 1; ; i++) {
    const path = join(dir, name + (i === 1 ? '' : '-' + i) + ext);
    try {
      await writeFile(path, content, {flag: 'wx'});
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}
