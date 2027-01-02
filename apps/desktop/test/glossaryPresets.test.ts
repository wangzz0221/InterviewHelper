/** 验证批量输入、字符边界及非强制拼写建议。 */
import {expect, it} from 'vitest';
import {glossaryPresets, isCommonGlossaryTerm, parseGlossaryInput, suggestTermSpelling} from '../src/glossaryPresets';

it('保留首个拼写和多词短语', () => {
  expect(parseGlossaryInput(' GRPO，grpo、KV Cache;PPO；DPO,\nSFT')).toEqual(
      ['GRPO', 'KV Cache', 'PPO', 'DPO', 'SFT']);
  expect(parseGlossaryInput('字'.repeat(65))).toEqual(['字'.repeat(64)]);
});

it('精简常见通用词，仅保留易识别出错的专业术语', () => {
  const all = Object.values(glossaryPresets).flat();
  for (const common of ['Redis', 'MySQL', 'Kafka', 'Kubernetes', 'PyTorch', 'Agent']) {
    expect(all).not.toContain(common);
    expect(isCommonGlossaryTerm(common)).toBe(true);
  }
  for (const specialized of ['GRPO', 'trajectory', 'harness', 'vLLM', 'MVCC']) {
    expect(all).toContain(specialized);
    expect(isCommonGlossaryTerm(specialized)).toBe(false);
  }
  expect(isCommonGlossaryTerm('QPS')).toBe(false);
});

it.each([['tracjactory', 'trajectory'], ['harnes', 'harness'], ['kubernets', 'Kubernetes'],
  ['pytroch', 'PyTorch'], ['Rerankr', 'Reranker'], ['GRPO', null]])('提示 %s', (term, hint) => {
  expect(suggestTermSpelling(term!)).toBe(hint);
});
