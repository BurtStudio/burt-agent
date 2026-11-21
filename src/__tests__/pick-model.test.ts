import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
const source = readFileSync(new URL('../../web/public/js/providers.js', import.meta.url), 'utf8');
const start = source.indexOf('// Qwen names carry a version'), end = source.indexOf('export function initProviders');
const pickModel = runInNewContext(source.slice(start, end).replace(/^export /gm, '') + '\npickModel;', {});
it('picks the newest Qwen model on the DashScope Coding Plan list instead of the first entry', () => {
  expect(pickModel(['MiniMax-M2.5', 'glm-5', 'kimi-k2.5', 'qwen3.5-plus', 'qwen3.6-plus', 'qwen3.7-plus'])).toBe('qwen3.7-plus');
});
it('prefers the max tier and still understands legacy Qwen names', () => {
  expect(pickModel(['qwen3.7-plus', 'qwen3-max', 'MiniMax-M2.5'])).toBe('qwen3-max');
  expect(pickModel(['qwen-turbo', 'qwen-plus', 'qwen-max'])).toBe('qwen-max');
  expect(pickModel(['qwen3-coder-plus', 'glm-5'])).toBe('qwen3-coder-plus');
});
it('keeps the existing preferences and falls back to the first model', () => {
  expect(pickModel(['gpt-4o', 'claude-sonnet-4-5'])).toBe('claude-sonnet-4-5');
  expect(pickModel(['deepseek-reasoner', 'deepseek-chat'])).toBe('deepseek-chat');
  expect(pickModel(['llama3.3', 'mistral'])).toBe('llama3.3');
  expect(pickModel(['glm-5', 'kimi-k2.5'])).toBe('glm-5');
  expect(pickModel([])).toBe(null);
});
