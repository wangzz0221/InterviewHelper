/** 本地术语词包与拼写提示。建议只供参考，绝不自动替换用户输入。 */
export const glossaryPresets: Record<string, string[]> = {
  'RL / 后训练': ['GRPO', 'PPO', 'DPO', 'OPD', 'RLHF', 'RLVR', 'SFT', 'LoRA',
    'Reward Model', 'Verifier', 'KL Penalty', 'Advantage', 'Rollout', 'PRM', 'ORM'],
  'Agent / RAG': ['RAG', 'Agent', 'trajectory', 'harness', 'memory', 'MCP', 'ReAct',
    'Tool Calling', 'Sandbox', 'Reranker', 'Hybrid Search', 'BM25'],
  '大模型推理与训练 Infra': ['vLLM', 'SGLang', 'PagedAttention', 'KV Cache', 'FlashAttention',
    'DeepSpeed', 'Megatron', 'FSDP', 'MoE', 'FP8', 'TTFT', 'TPOT', 'PyTorch'],
  '后端与高并发': ['Redis', 'Kafka', 'MySQL', 'MVCC', 'Raft', 'gRPC', 'Kubernetes',
    'Sharding', 'Idempotency'],
};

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
