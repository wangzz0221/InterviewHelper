/** 只生成文本切片和固定的颜色类别，不生成 HTML，也不动态装载语言模块。 */
export interface CodeToken {
  kind: 'plain'|'keyword'|'string'|'comment'|'number'|'tag';
  text: string;
}

const aliases = new Map([
  ['py', 'python'], ['js', 'javascript'], ['ts', 'typescript'],
  ['sh', 'bash'], ['shell', 'bash'], ['c++', 'cpp'], ['golang', 'go'],
]);
const common = 'if else for while return break continue try catch throw new class static';
const script = common + ' const let var function async await import export from default typeof null true false';
const keywords = new Map(Object.entries({
  python: 'def class if elif else for in is not and or while return break continue try except finally raise True False None from import as with lambda yield async await pass self',
  javascript: script,
  typescript: script + ' type interface enum extends implements readonly string number boolean void',
  html: '',
  css: 'color display margin padding background border width height font size flex grid position',
  json: 'true false null',
  sql: 'select from where as and or join left right inner on group by order having limit asc desc distinct insert into values update set delete create table drop null count sum',
  bash: 'if then else elif fi for in do done while case esac function echo export cd local exit return',
  java: common + ' public private protected package import extends implements final void int double String boolean true false null',
  cpp: common + ' include namespace using std template typename public private const auto void int float double bool char true false nullptr',
  go: 'package import func type struct interface map chan range var const if else for return break continue defer go select case switch nil true false',
}).map(([name, words]) => [name, new Set(words.split(' '))] as const));

/** 轻量词法着色，不尝试编译源码。超长块直接保留文本，避免创建过多节点。 */
export function highlight(code: string, language: string): CodeToken[] {
  const name = aliases.get(language) ?? language;
  const words = keywords.get(name);
  if (!words || code.length > 50000) return [{kind: 'plain', text: code}];

  const lineComment = name === 'python' || name === 'bash' ? /#[^\n]*/ :
      name === 'sql' ? /--[^\n]*/ : /\/\/[^\n]*/;
  const comment = name === 'html' ? /<!--[\s\S]*?-->/ :
      new RegExp(lineComment.source + '|' + /\/\*[\s\S]*?\*\//.source);
  const parts = [
    comment, /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/,
    name === 'html' ? /<\/?[a-zA-Z][\w:-]*/ : /(?!)/,
    /\b\d+(?:\.\d+)?\b/, /[a-zA-Z_$][\w$]*/,
  ];
  // 正则仅来自本地固定规则；未匹配的区间（含制表符、中文和换行）逐字保留。
  const pattern = new RegExp(parts.map(part => '(' + part.source + ')').join('|'), 'g');
  const tokens: CodeToken[] = [];
  let offset = 0;
  for (const match of code.matchAll(pattern)) {
    const text = match[0];
    const kind = match[1] ? 'comment' : match[2] ? 'string' : match[3] ? 'tag' :
        match[4] ? 'number' : words.has(name === 'sql' ? text.toLowerCase() : text) ?
        'keyword' : 'plain';
    if (kind === 'plain') continue;
    if (match.index > offset) {
      tokens.push({kind: 'plain', text: code.slice(offset, match.index)});
    }
    tokens.push({kind, text});
    offset = match.index + text.length;
  }
  if (offset < code.length) tokens.push({kind: 'plain', text: code.slice(offset)});
  return tokens;
}
