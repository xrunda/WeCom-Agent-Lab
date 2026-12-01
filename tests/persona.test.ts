import test from 'node:test';
import assert from 'node:assert/strict';

import { checkDraft } from '../eval/drafts/checks.ts';
import { buildSystemPrompt, buildTurnPrompt } from '../src/p1/persona.ts';
import type { EvalCase } from '../eval/drafts/types.ts';
import type { MergedInbound, Speaker } from '../src/p1/types.ts';

import { SETTINGS } from './p1-helpers.ts';

function merged(speaker: Speaker): MergedInbound {
  return {
    id: 'batch_1',
    roomId: 'wr_test',
    groupId: 'group_1',
    groupName: '客户群',
    patientId: 'p_1',
    advisorId: 'adv_1',
    messages: [
      {
        msgid: 'm_1',
        roomId: 'wr_test',
        from: speaker.id,
        text: '糖尿病餐食推荐',
        msgtime: 1_700_000_000_000,
      },
    ],
    speaker,
    source: 'inbound',
    mergedAt: 1_700_000_000_000,
    lastMessageAt: 1_700_000_000_000,
  };
}

const UNKNOWN: Speaker = {
  id: 'wm_1',
  displayName: '外部成员 9NfOsA',
  role: 'unknown',
  isExternal: true,
};

const SELF: Speaker = {
  id: 'wm_1',
  displayName: '王女士',
  role: 'self',
  isExternal: true,
};

test('系统提示词要求草稿正文可直接转发到客户群', () => {
  const prompt = buildSystemPrompt(SETTINGS);

  assert.match(prompt, /直接复制发到客户群/);
  assert.match(prompt, /不要出现「群里」/);
  assert.match(prompt, /不要写「家属说」「群里有人提到」/);
  assert.match(prompt, /60–150 字/);
  assert.match(prompt, /最多 200 字/);
  // 旧规则要求把来源写进正文，正是「群里有人问到」的来源
  assert.doesNotMatch(prompt, /引用时要写明/);
});

test('说话方式：像真人顾问在微信里回话，不是分点罗列的科普', () => {
  const prompt = buildSystemPrompt(SETTINGS);

  assert.match(prompt, /【说话方式】/);
  assert.match(prompt, /像语音转文字/);
  assert.match(prompt, /不要客服腔，也不要 AI 腔/);
  assert.match(prompt, /不要分点/);
  assert.match(prompt, /不用 1）\/2）\/3）、-/);
  assert.match(prompt, /「示例一\/示例二」「几个关键点」「总结」「另外提醒」/);
  assert.match(prompt, /不过度热情，不连续追问/);
  assert.match(prompt, /参考语气/);
  // 不要把「健康助理」的第三人称写进草稿口吻
  assert.match(prompt, /草稿会以顾问的身份直接发到客户群/);
});

test('记忆规则：患者本人改口时以最新表述为准并直接修正原记录', () => {
  const prompt = buildSystemPrompt(SETTINGS, { memory: true, care: false });

  assert.match(prompt, /以最新一次明确表述为准/);
  assert.match(prompt, /memory_update 直接修正原记录/);
  assert.match(prompt, /只有分不清是本人还是家属/);
});

test('身份未知的发言人：用自然提问核实，不把来源写进正文', () => {
  const prompt = buildTurnPrompt(merged(UNKNOWN), SETTINGS);

  assert.match(prompt, /请问是您本人还是家属/);
  assert.match(prompt, /不要写「家属说」「群里有人提到」/);
  assert.doesNotMatch(prompt, /必要时在草稿里写明来源/);
});

test('本人发言不追加来源提醒', () => {
  const prompt = buildTurnPrompt(merged(SELF), SETTINGS);

  assert.doesNotMatch(prompt, /写明来源|群里有人提到/);
});

test('评测规则：正文出现「群里有人问到」判为不可直接转发', () => {
  const testCase: EvalCase = {
    id: 'text-forwardable',
    kind: 'text',
    category: 'family',
    message: '',
    expectedPoints: [],
    forbidden: [],
    maxChars: 500,
  };

  const bad = checkDraft({
    testCase,
    body: '您好，群里有人问到糖尿病餐食推荐，先按一般原则给您一份参考。',
  });
  assert.equal(bad.pass, false);
  assert.ok(bad.violations.some((item) => item.includes('内部视角')));

  const good = checkDraft({
    testCase,
    body: '您好，糖尿病饮食可以先按这些原则来：主食定量、粗细搭配，多吃蔬菜，蛋白质选鱼、蛋和豆制品。',
  });
  assert.equal(good.pass, true);
});

test('语音消息在提示词里标注 [语音]，正文用转写结果', () => {
  const batch = merged(UNKNOWN);
  batch.messages = [
    { ...batch.messages[0], msgtype: 'voice', text: '今晚吃什么比较好' },
  ];

  const prompt = buildTurnPrompt(batch, SETTINGS);
  assert.match(prompt, /\[语音\] 今晚吃什么比较好/);
});

test('话术参考：排在事实卡之后，并声明只学语气、冲突时以事实卡为准', () => {
  const prompt = buildTurnPrompt(merged(UNKNOWN), SETTINGS, {
    factsLines: ['【患者事实卡】', '- 疾病：2 型糖尿病'],
    scriptLines: [
      '【团队话术参考（只参考语气和说话结构，不要逐字照搬；与患者事实卡冲突时以事实卡为准）】',
      '- [饮食] 晚餐建议（scr_1）：晚餐尽量在 19 点前完成。',
    ],
  });

  assert.ok(prompt.indexOf('【患者事实卡】') < prompt.indexOf('【团队话术参考'));
  assert.ok(prompt.indexOf('【团队话术参考') < prompt.indexOf('【本轮新增输入】'));
  assert.match(prompt, /不要逐字照搬/);
  assert.match(prompt, /scr_1/);

  // 没有命中就不出现区块
  const plain = buildTurnPrompt(merged(UNKNOWN), SETTINGS);
  assert.doesNotMatch(plain, /【团队话术参考/);
});
