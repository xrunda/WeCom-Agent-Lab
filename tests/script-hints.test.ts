import test from 'node:test';
import assert from 'node:assert/strict';

import {
  renderScriptHints,
  selectScriptHints,
  SCRIPT_HINT_CHARS,
  SCRIPT_HINT_MAX,
  type ScriptHintRecord,
} from '../src/p1/script-hints.ts';
import { observeServiceGroup, setupRuntime } from './p1-helpers.ts';

const SCRIPTS: ScriptHintRecord[] = [
  {
    id: 'scr_dinner',
    category: '饮食',
    title: '晚餐建议',
    content: '晚餐尽量在 19 点前完成，主食选杂粮，搭配一份蛋白质和两份蔬菜。',
    tags: ['饮食', '晚餐'],
  },
  {
    id: 'scr_snack',
    category: '饮食',
    title: '加餐建议',
    content: '两餐之间可以加一小盒无糖酸奶或几块豆腐干，避免用饼干、糕点当加餐。',
    tags: ['加餐'],
  },
  {
    id: 'scr_anxiety',
    category: '情绪',
    title: '焦虑回应',
    content: '听起来这段时间确实不容易。我们先从一件小事开始，不用一次做到所有。',
    tags: ['情绪'],
  },
  {
    id: 'scr_revisit',
    category: '复诊',
    title: '复诊提醒',
    content: '明天有复诊安排，记得带上最近的检查结果，路上注意安全。',
    tags: ['复诊'],
  },
];

test('话术：客户说的是「吃什么」也能对上饮食分类', () => {
  const picked = selectScriptHints(SCRIPTS, '中午吃什么好呀');
  assert.deepEqual(
    picked.map((item) => item.id),
    ['scr_snack', 'scr_dinner'],
    '命中饮食分类的两条，按标题拼音排序',
  );
});

test('话术：分类名直接出现时优先，标签命中也算', () => {
  const byCategory = selectScriptHints(SCRIPTS, '帮我看看情绪这块');
  assert.equal(byCategory[0]?.id, 'scr_anxiety');

  const byTag = selectScriptHints(SCRIPTS, '明天要去做复诊相关的事');
  assert.ok(byTag.some((item) => item.id === 'scr_revisit'));
});

test('话术：完全无关时不注入，宁可不给', () => {
  assert.deepEqual(selectScriptHints(SCRIPTS, '我儿子的户口怎么迁'), []);
  assert.deepEqual(selectScriptHints(SCRIPTS, '   '), []);
});

test('话术：单轮最多带 SCRIPT_HINT_MAX 条', () => {
  const many = Array.from({ length: 8 }, (_, index) => ({
    id: `scr_${index}`,
    category: '饮食',
    title: `饮食话术 ${index}`,
    content: '少吃多餐。',
    tags: [],
  }));
  assert.equal(selectScriptHints(many, '晚上吃什么').length, SCRIPT_HINT_MAX);
});

test('话术：渲染带条目 id，方便模型回填 citedScriptIds', () => {
  const lines = renderScriptHints(selectScriptHints(SCRIPTS, '晚上吃什么'));
  assert.match(lines[0]!, /【团队话术参考/);
  assert.match(lines[0]!, /不要逐字照搬/);
  assert.match(lines[1]!, /\[饮食\] 加餐建议（scr_snack）：/);
  assert.match(lines[2]!, /\[饮食\] 晚餐建议（scr_dinner）：/);
});

test('话术：超长正文截断，不算进提示词的字数预算', () => {
  const long: ScriptHintRecord = {
    id: 'scr_long',
    category: '饮食',
    title: '超长话术',
    content: '吃'.repeat(SCRIPT_HINT_CHARS + 200),
    tags: [],
  };
  const lines = renderScriptHints([long]);
  const body = lines[1]!;
  assert.ok(body.endsWith('…'));
  assert.ok(body.length < SCRIPT_HINT_CHARS + 40);
});

test('话术：空列表渲染为空，提示词里不出现空区块', () => {
  assert.deepEqual(renderScriptHints([]), []);
});

test('话术：命中后发出 script.injected，只带 id', async () => {
  const h = setupRuntime({ scripts: () => ({ listEnabled: () => SCRIPTS }) });
  observeServiceGroup(h, { status: 'serving', advisorId: 'adv_1' });
  h.sessions.onPrompt = async () => undefined;

  h.runtime.routeInbound({
    msgid: 'm_dinner',
    roomId: 'wr_g1',
    from: 'wm_patient',
    text: '晚上吃什么好',
    msgtime: 1_700_000_000_000,
  });
  h.clock.advance(30_000);
  await h.runtime.flushDue();

  const injected = h.events.filter((event) => event.type === 'script.injected');
  assert.equal(injected.length, 1);
  assert.deepEqual((injected[0]?.data as { scriptIds: string[] }).scriptIds, [
    'scr_snack',
    'scr_dinner',
  ]);
});

test('话术：没有命中时不发 script.injected', async () => {
  const h = setupRuntime({ scripts: () => ({ listEnabled: () => SCRIPTS }) });
  observeServiceGroup(h, { status: 'serving', advisorId: 'adv_1' });
  h.sessions.onPrompt = async () => undefined;

  h.runtime.routeInbound({
    msgid: 'm_other',
    roomId: 'wr_g1',
    from: 'wm_patient',
    text: '我儿子的户口怎么迁',
    msgtime: 1_700_000_000_000,
  });
  h.clock.advance(30_000);
  await h.runtime.flushDue();

  assert.equal(h.events.filter((event) => event.type === 'script.injected').length, 0);
});
