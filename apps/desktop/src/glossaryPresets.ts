/** 本地术语词包、常见词过滤与拼写提示。建议只供参考，绝不自动替换用户输入。 */
export const glossaryPresets: Record<string, string[]> = {
  'RL / 后训练': ['GRPO', 'PPO', 'DPO', 'OPD', 'RLHF', 'RLVR', 'SFT', 'LoRA',
    'Reward Model', 'Verifier', 'KL Penalty', 'Advantage', 'Rollout', 'PRM', 'ORM'],
  'Agent / RAG': ['RAG', 'trajectory', 'harness', 'memory', 'MCP', 'ReAct',
    'Tool Calling', 'Sandbox', 'Reranker', 'Hybrid Search', 'BM25'],
  '大模型推理与训练 Infra': ['vLLM', 'SGLang', 'PagedAttention', 'KV Cache', 'FlashAttention',
    'DeepSpeed', 'Megatron', 'FSDP', 'MoE', 'FP8', 'TTFT', 'TPOT'],
  '后端与高并发': ['MVCC', 'Raft', 'gRPC', 'Sharding', 'Idempotency', 'LSM-Tree', 'CQRS', 'etcd'],
};

/** 常见且语音识别已具备高准确率的通用技术词（全小写）。不自动推荐进术语表，避免稀释热词预算。 */
export const COMMON_GLOSSARY_TERMS: ReadonlySet<string> = new Set([
  'api', 'sql', 'json', 'http', 'https', 'git', 'linux', 'docker', 'python', 'java', 'go',
  'c++', 'rust', 'redis', 'mysql', 'kafka', 'kubernetes', 'k8s', 'pytorch', 'llm', 'ai',
  'ml', 'nlp', 'cv', 'cpu', 'gpu', 'web', 'app', 'url', 'html', 'css', 'js', 'ts', 'ui',
  'ux', 'qa', 'jd', 'hr', 'agent', 'model', 'data', 'code', 'test', 'react', 'vue', 'node',
  'spring', 'nginx', 'aws', 'gcp', 'sdk', 'cli', 'ide', 'ci', 'cd', 'os', 'db', 'rpc',
  'tcp', 'udp', 'ip', 'dns', 'ssl', 'tls', 'jwt', 'oauth', 'rest', 'crud', 'saas', 'b2b',
  'b2c', 'okr', 'kpi', 'pm', 'rd', 'fe', 'be', 'sre', 'devops', 'backend', 'frontend',
  'fullstack', 'database', 'server', 'client', 'cloud', 'prompt', 'token', 'chat', 'bot',
  'search', 'query', 'index', 'cache', 'queue', 'async', 'sync', 'thread', 'process',
  'cluster', 'service', 'system', 'design', 'project', 'team', 'work', 'experience',
  'interview', 'resume',
]);

/** 判断术语是否属于无需占热词槽位的常见通用词。 */
export function isCommonGlossaryTerm(term: string): boolean {
  return COMMON_GLOSSARY_TERMS.has(term.trim().toLowerCase());
}

/** 按字符而非 UTF-16 单元截断，保留多词术语内部空格。 */
export function parseGlossaryInput(raw: string): string[] {
  const unique = new Map<string, string>();
  for (const part of raw.split(/[,，、;；\r\n\u0085\u2028\u2029]+/u)) {
    const term = [...part.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim()].slice(0, 64).join('').trim();
    const key = term.toLowerCase();
    if (term && !unique.has(key)) unique.set(key, term);
  }
  return [...unique.values()];
}

const dictionary = Object.values(glossaryPresets).flat();
const corrections = new Map([
  ['tracjactory', 'trajectory'], ['harnes', 'harness'],
  ['kubernets', 'Kubernetes'], ['pytroch', 'PyTorch'],
]);

/** 仅保留上一行编辑距离，短缩写不做模糊匹配以免误报。 */
function distance(a: string, b: string): number {
  let row = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) {
      next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + Number(a[i] !== b[j])));
    }
    row = next;
  }
  return row[b.length];
}

export function suggestTermSpelling(term: string): string | null {
  const key = term.trim().toLowerCase();
  if (key.length < 5 || dictionary.some(word => word.toLowerCase() === key)) return null;
  return corrections.get(key) ?? dictionary.find(word =>
    Math.abs(word.length - key.length) <= 1 && distance(key, word.toLowerCase()) === 1) ?? null;
}
