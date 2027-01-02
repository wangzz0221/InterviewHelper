/** 验证批量输入、字符边界及非强制拼写建议。 */
import {expect, it} from 'vitest';
import {parseGlossaryInput, suggestTermSpelling} from '../src/glossaryPresets';

it('保留首个拼写和多词短语', () => {
  expect(parseGlossaryInput(' GRPO，grpo、KV Cache;PPO；DPO,\nSFT')).toEqual(
      ['GRPO', 'KV Cache', 'PPO', 'DPO', 'SFT']);
  expect(parseGlossaryInput('字'.repeat(65))).toEqual(['字'.repeat(64)]);
});

it.each([['tracjactory', 'trajectory'], ['harnes', 'harness'], ['kubernets', 'Kubernetes'],
  ['pytroch', 'PyTorch'], ['Rerankr', 'Reranker'], ['GRPO', null]])('提示 %s', (term, hint) => {
  expect(suggestTermSpelling(term!)).toBe(hint);
});
