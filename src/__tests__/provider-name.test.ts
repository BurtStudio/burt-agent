import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
const source = readFileSync(new URL('../../web/public/js/providers.js', import.meta.url), 'utf8');
const fn = /export function providerName[\s\S]*?\n}\n/.exec(source)![0].replace(/^export /, '');
const load = (lang: 'zh' | 'en' | 'ja') => runInNewContext(`${fn}\nproviderName;`, { tr: (zh: string, en: string) => lang === 'zh' ? zh : en });
it('shows the shipped DashScope preset as Qwen in English and Japanese', () => {
  for (const lang of ['en', 'ja'] as const) {
    expect(load(lang)({ id: 'dashscope', name: '通义千问' })).toBe('Qwen');
    expect(load(lang)({ providerId: 'dashscope', providerName: '通义千问' })).toBe('Qwen');
  }
  expect(load('zh')({ id: 'dashscope', name: '通义千问' })).toBe('通义千问');
});
it('keeps renamed providers and other presets unchanged', () => {
  expect(load('en')({ id: 'dashscope', name: 'My Qwen proxy' })).toBe('My Qwen proxy');
  expect(load('en')({ id: 'deepseek', name: 'DeepSeek' })).toBe('DeepSeek');
});
