/**
 * 口述转写里的体征提取：只认带关键词的数值，数字用确定性规则，不交给模型猜。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { extractTranscriptFacts } from '../src/p1/transcript-facts.ts';

test('血糖：识别数值与情境（餐后 / 空腹 / 睡前）', () => {
  assert.deepEqual(extractTranscriptFacts('这是我中午的牛肉面，然后餐后血糖8.8。'), [
    { metric: 'glucose', value: 8.8, context: '餐后' },
  ]);
  assert.deepEqual(extractTranscriptFacts('早上空腹血糖 5.6'), [
    { metric: 'glucose', value: 5.6, context: '空腹' },
  ]);
  assert.deepEqual(extractTranscriptFacts('睡前测了下血糖 6.1'), [
    { metric: 'glucose', value: 6.1, context: '睡前' },
  ]);
});

test('血压：必须成对、且落在合理范围', () => {
  assert.deepEqual(extractTranscriptFacts('今天血压 111/77，挺好的'), [
    { metric: 'bp', value: 111, secondaryValue: 77 },
  ]);
  assert.deepEqual(extractTranscriptFacts('饭后血压150／95'), [
    { metric: 'bp', value: 150, secondaryValue: 95, context: '餐后' },
  ]);
  assert.deepEqual(extractTranscriptFacts('血压 300/120'), []);
  assert.deepEqual(extractTranscriptFacts('血压 80/90'), []);
});

test('没有体征关键词或数值越界时不乱提取', () => {
  assert.deepEqual(extractTranscriptFacts('今天吃了二两米饭和一份青菜'), []);
  assert.deepEqual(extractTranscriptFacts('血糖 35'), []);
  assert.deepEqual(extractTranscriptFacts(''), []);
  // 一句话里同时有血糖和血压，两个都要
  const both = extractTranscriptFacts('餐后血糖8.8，血压111/77');
  assert.equal(both.length, 2);
  assert.deepEqual(both[0], { metric: 'glucose', value: 8.8, context: '餐后' });
  assert.deepEqual(both[1], { metric: 'bp', value: 111, secondaryValue: 77, context: '餐后' });
});
