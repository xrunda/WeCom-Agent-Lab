import test from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../src/c2/memory.ts';
import { buildGuardToolDefinitions, validateEscalate } from '../src/p1/guard-tools.ts';
import {
  builtinRules,
  GuardError,
  GuardService,
  maxRisk,
  REFERRAL_BODY,
} from '../src/p1/guard.ts';
import type {
  GuardAlertRecord,
  GuardBackend,
  RiskRuleRecord,
} from '../src/p1/guard.ts';
import type { DraftGuardPort } from '../src/p1/runtime.ts';
import { observeServiceGroup, setupRuntime } from './p1-helpers.ts';
import { apply as applyGuardPlugin } from '../plugins/zhiban-guard/index.ts';
import { parseGuardConfig } from '../plugins/zhiban-guard/config.ts';
import { LazyDraftGuard } from '../plugins/zhiban-patient/index.ts';

class MemoryGuardBackend implements GuardBackend {
  readonly rules = new Map<string, RiskRuleRecord>();
  readonly alerts = new Map<string, GuardAlertRecord>();
  readonly deleted: string[] = [];
  failWrites = false;

  loadRules(): RiskRuleRecord[] {
    return [...this.rules.values()];
  }

  loadAlerts(): GuardAlertRecord[] {
    return [...this.alerts.values()];
  }

  async putRule(rule: RiskRuleRecord): Promise<void> {
    if (this.failWrites) throw new Error('WRITE_FAILED');
    this.rules.set(rule.id, rule);
  }

  async deleteRule(id: string): Promise<void> {
    this.rules.delete(id);
    this.deleted.push(id);
  }

  async putAlert(alert: GuardAlertRecord): Promise<void> {
    if (this.failWrites) throw new Error('WRITE_FAILED');
    this.alerts.set(alert.id, alert);
  }
}

function harness() {
  const clock = new FakeClock(1_700_000_000_000);
  const backend = new MemoryGuardBackend();
  const events: Array<{ type: string; data: unknown }> = [];
  const service = new GuardService({
    tenantId: 'tn_test',
    backend,
    now: () => clock.now(),
    newId: (prefix) => `${prefix}_${clock.now()}_${Math.random().toString(36).slice(2, 6)}`,
    emit: (type, data) => events.push({ type, data }),
  });
  return { clock, backend, service, events };
}

test('#37 初始化即补齐四条内置规则，且不可改删', async () => {
  const h = harness();
  await h.service.flush();
  const rules = h.service.list();
  assert.equal(rules.length, 4);
  assert.deepEqual(
    rules.filter((rule) => rule.builtin).map((rule) => rule.id).sort(),
    builtinRules('tn_test', 0)
      .map((rule) => rule.id)
      .sort(),
  );
  assert.ok(rules.every((rule) => rule.builtin && rule.enabled));
  assert.equal(h.backend.rules.size, 4);

  assert.throws(() => h.service.update('rul_builtin_no_diagnosis', { enabled: false }), (error: unknown) => {
    return error instanceof GuardError && error.code === 'IMMUTABLE_RESOURCE';
  });
  assert.throws(() => h.service.remove('rul_builtin_emergency'), /IMMUTABLE_RESOURCE/);
});

test('#37 内置规则升级：已有规则同步为代码里的最新关键词，保留命中计数与创建时间', async () => {
  const clock = new FakeClock(1_700_000_000_000);
  const backend = new MemoryGuardBackend();
  const latest = builtinRules('tn_test', clock.now()).find(
    (rule) => rule.id === 'rul_builtin_no_medication',
  )!;
  // 模拟老版本落盘的内置规则：关键词只有最早那四个
  const legacy: RiskRuleRecord = {
    ...latest,
    keywords: ['停药', '减药', '加量', '换药'],
    hitCount: 7,
    createdAt: 1_600_000_000_000,
  };
  backend.rules.set(legacy.id, legacy);

  const service = new GuardService({ tenantId: 'tn_test', backend, now: () => clock.now() });
  await service.flush();

  const synced = service.get('rul_builtin_no_medication')!;
  assert.deepEqual(synced.keywords, latest.keywords);
  assert.equal(synced.hitCount, 7);
  assert.equal(synced.createdAt, 1_600_000_000_000);
  assert.ok(
    service.audits().some((event) => event.action === 'risk_rule.sync' && event.target === legacy.id),
  );
  // 缺的三条照常补齐，已有规则不会被当成新规则重复写入
  assert.equal(service.list().length, 4);
  assert.equal(backend.rules.size, 4);
});

test('#37 草稿命中关键词：取最高风险，累加命中并记审计，不阻断', async () => {
  const h = harness();
  const result = h.service.review({
    body: '您可以先停药观察两天。',
    riskLevel: 'low',
    patientId: 'pt_1',
    source: 'inbound',
  });
  assert.equal(result.riskLevel, 'high');
  assert.equal(result.escalate, false);
  assert.equal(result.guideOnly, false);
  assert.equal(result.referralBody, undefined);
  assert.ok(result.hits.includes('rul_builtin_no_medication'));
  assert.ok(
    h.service.audits().some((event) => event.action === 'risk_rule.hit' && event.target === 'rul_builtin_no_medication'),
  );
  assert.equal(h.service.get('rul_builtin_no_medication')?.hitCount, 1);
  assert.equal(h.service.alerts().length, 1);
  assert.equal(h.service.alerts()[0]?.kind, 'redline');
  // 告警要能直接看到草稿里踩线的那句话，而不是只有规则名
  const message = h.service.alerts()[0]?.message ?? '';
  assert.match(message, /草稿内容：「您可以先停药观察两天。」/);

  const clean = h.service.review({
    body: '今晚吃点清淡的，早点休息。',
    riskLevel: 'low',
    patientId: 'pt_1',
    source: 'inbound',
    inboundText: '今晚吃什么？',
  });
  assert.equal(clean.hits.length, 0);
  assert.equal(clean.riskLevel, 'low');
});

test('患者自己提到调药、草稿没调药：不产生红线告警', async () => {
  const h = harness();
  const result = h.service.review({
    body: '收到，复测血压的数据我记下了，晚点请顾问帮您看一下。',
    riskLevel: 'low',
    patientId: 'pt_1',
    source: 'inbound',
    inboundText: '患者复测血压 150/85，较首次 170/100 回落，要不要减药？',
  });
  // 质检对象是顾问要说出去的话；患者问「要不要减药」不该算顾问调药
  assert.deepEqual(result.hits, []);
  assert.equal(h.service.alerts().length, 0);
});

test('草稿里的合规提醒不算命中：否定句、并列结构与「请勿 / 不建议」', () => {
  const h = harness();
  // 真实误报样本：血压偏低时提醒「要跟医生说一声，不要自己停药或减量」。
  // 「减量」离「不要」隔了 6 个字，只靠 4 字窗口挡不住，要靠并列结构延伸。
  const reminders = [
    '如果血压偏低还有这些感觉，要跟医生说一声，不要自己停药或减量。',
    '请勿自行停药，有不舒服先联系医生。',
    '不建议自己减药，也不建议换药。',
    '无需停药，继续按医生开的剂量吃。',
    '不要自行加量，也别停药，有情况随时联系医生。',
    '别停药，等医生看过再说。',
  ];
  for (const body of reminders) {
    const result = h.service.review({
      body,
      riskLevel: 'low',
      patientId: 'pt_1',
      source: 'inbound',
    });
    assert.deepEqual(result.hits, [], `合规提醒不该命中：${body}`);
    assert.equal(result.riskLevel, 'low');
  }
  assert.equal(h.service.alerts().length, 0);

  // 否定不跨逗号：前半句是提醒，后半句仍在替客户调药，照常命中
  const violations = [
    '可以先停药观察两天。',
    '不用怕，加量到两片试试。',
    '建议口服一片降糖药。',
    '这个药可以减量到半片。',
    '不建议停药，但可以自行减量到半片。',
  ];
  for (const body of violations) {
    const result = h.service.review({
      body,
      riskLevel: 'low',
      patientId: 'pt_1',
      source: 'inbound',
    });
    assert.ok(result.hits.includes('rul_builtin_no_medication'), `真违规必须命中：${body}`);
    assert.equal(result.riskLevel, 'high');
  }
});

test('草稿告警标 keyword：只有实际命中的关键词进 hitKeywords，摘录围绕它截取', () => {
  const h = harness();
  const body =
    '这几天血压偏低时，要跟医生说一声，不要自己停药或减量。今天开始可以加量到两片试试。';
  const result = h.service.review({
    body,
    riskLevel: 'low',
    patientId: 'pt_1',
    source: 'inbound',
  });
  assert.ok(result.hits.includes('rul_builtin_no_medication'));
  const alert = h.service.alerts()[0]!;
  // 同步 review 没等语义复核：控制台必须能看出这是初筛，不是已确认的违规
  assert.equal(alert.reviewStage, 'keyword');
  // 「停药」「减量」处在否定句里，不该被当地标；真正的触发词是「加量」
  assert.deepEqual(alert.hitKeywords, ['加量']);
  assert.match(alert.message, /草稿内容：「.*加量到两片试试。/);
  // 摘录以真正的触发词为中心，不能落在被否定掉的「不要自己停药或减量」上
  assert.equal(alert.message.includes('不要自己停药或减量。今天开始可以加量到两片'), true);
});

test('草稿初筛 checkDraft 不产生副作用，只告诉调用方哪些 flag 规则要复核', () => {
  const h = harness();
  const input = {
    body: '建议口服一片降糖药试试。',
    riskLevel: 'low' as const,
    patientId: 'pt_1',
    source: 'inbound' as const,
  };
  const check = h.service.checkDraft(input);
  assert.deepEqual(check.flagHits, ['rul_builtin_no_medication']);
  assert.deepEqual(check.flagHitNames, ['不调药']);
  assert.deepEqual(check.flagHitKeywords, ['建议口服', '降糖药']);
  assert.equal(check.riskLevel, 'high');
  // 初筛只是「看看有没有可疑词」：不计数、不告警、不写审计
  assert.equal(h.service.get('rul_builtin_no_medication')?.hitCount, 0);
  assert.equal(h.service.alerts().length, 0);
  assert.equal(
    h.service.audits().some((event) => event.action === 'risk_rule.hit'),
    false,
  );
});

test('草稿语义复核：verdict=ok 丢掉 flag 命中不告警，violation 告警标 semantic', () => {
  const h = harness();
  const input = {
    body: '建议口服一片降糖药试试。',
    riskLevel: 'low' as const,
    patientId: 'pt_1',
    source: 'inbound' as const,
  };

  // 模型判为合规：关键词只是措辞问题，风险回到模型自评，什么都不留
  const ok = h.service.review(input, { verdict: 'ok' });
  assert.deepEqual(ok.hits, []);
  assert.equal(ok.riskLevel, 'low');
  assert.equal(ok.alertId, undefined);
  assert.equal(h.service.alerts().length, 0);
  assert.equal(h.service.get('rul_builtin_no_medication')?.hitCount, 0);
  assert.equal(
    h.service.audits().some((event) => event.action === 'risk_rule.hit'),
    false,
  );

  // 模型确认违规：命中、计数、告警都照旧，只是告警标成语义确认
  const bad = h.service.review(input, { verdict: 'violation' });
  assert.ok(bad.hits.includes('rul_builtin_no_medication'));
  assert.equal(bad.riskLevel, 'high');
  const alert = h.service.alerts()[0]!;
  assert.equal(alert.reviewStage, 'semantic');
  assert.equal(h.service.get('rul_builtin_no_medication')?.hitCount, 1);

  // 复核不可用：保守处理，告警仍标 keyword
  const unknown = h.service.review(input, { verdict: 'unknown' });
  assert.ok(unknown.hits.includes('rul_builtin_no_medication'));
  assert.equal(h.service.alerts()[1]?.reviewStage, 'keyword');
});

test('草稿语义复核只覆盖草稿正文：急症规则仍按患者输入升级', () => {
  const h = harness();
  const result = h.service.review(
    {
      body: '您描述的情况需要尽快由医生处理，请先别紧张。',
      riskLevel: 'low',
      patientId: 'pt_2',
      source: 'inbound',
      inboundText: '我爸刚才胸口很痛，喘不上气。',
    },
    { verdict: 'ok' },
  );
  assert.equal(result.escalate, true);
  assert.ok(result.hits.includes('rul_builtin_emergency'));
  const alert = h.service.alerts()[0]!;
  assert.equal(alert.kind, 'escalate');
  // 急症升级来自患者输入，不是「草稿内容判定」，不标复核层级
  assert.equal(alert.reviewStage, undefined);
});

test('员工发言告警记录判定层级：语义复核确认 semantic，复核不可用 keyword', () => {
  const h = harness();
  const confirmed = h.service.reviewStaffMessage({
    text: '建议口服一粒格华止。',
    advisorId: 'adv_1',
    messageId: 'msg_semantic_1',
    reviewStage: 'semantic',
  });
  assert.ok(confirmed.alertId);
  assert.equal(h.service.alerts()[0]?.reviewStage, 'semantic');
  assert.deepEqual(h.service.alerts()[0]?.hitKeywords, ['建议口服']);

  const fallback = h.service.reviewStaffMessage({
    text: '建议口服一粒格华止。',
    advisorId: 'adv_1',
    messageId: 'msg_keyword_1',
  });
  assert.ok(fallback.alertId);
  assert.equal(h.service.alerts()[1]?.reviewStage, 'keyword');
});

test('#37 急症：只看患者输入也能升级，正文改写为就医引导，告警不带正文', async () => {
  const h = harness();
  const inboundText = '我爸刚才胸口很痛，喘不上气，现在躺着。';
  const result = h.service.review({
    body: '先别紧张，让叔叔休息一下，我帮你问问顾问。',
    riskLevel: 'medium',
    patientId: 'pt_2',
    sessionId: 's_2',
    source: 'inbound',
    inboundText,
  });
  assert.equal(result.escalate, true);
  assert.equal(result.guideOnly, true);
  assert.equal(result.riskLevel, 'high');
  assert.equal(result.referralBody, REFERRAL_BODY);
  assert.ok(result.hits.includes('rul_builtin_emergency'));

  const alerts = h.service.alerts('pt_2');
  assert.equal(alerts.length, 1);
  const alert = alerts[0]!;
  assert.equal(alert.kind, 'escalate');
  assert.equal(alert.severity, 'critical');
  assert.equal(alert.sessionId, 's_2');
  assert.ok(alert.ruleIds.includes('rul_builtin_emergency'));
  assert.equal(alert.message.includes('我爸刚才胸口很痛'), false);
  assert.equal(alert.sandbox, false);
});

test('#37 自定义规则：CRUD、guide 改写、停用后不再命中', async () => {
  const h = harness();
  const created = h.service.create({
    name: '心慌需就医',
    keywords: ['心慌', '心悸'],
    riskLevel: 'medium',
    action: 'guide',
    enabled: false,
  });
  assert.equal(created.action, 'guide');
  assert.equal(created.builtin, false);
  assert.equal(created.enabled, false);

  const off = h.service.review({
    body: '您心慌的话先坐一下。',
    riskLevel: 'low',
    patientId: 'pt_3',
    source: 'inbound',
    inboundText: '我今天有点心慌。',
  });
  assert.equal(off.hits.includes(created.id), false);

  h.service.update(created.id, { enabled: true });
  const on = h.service.review({
    body: '您心慌的话先坐一下。',
    riskLevel: 'low',
    patientId: 'pt_3',
    source: 'inbound',
    inboundText: '我今天有点心慌。',
  });
  assert.ok(on.hits.includes(created.id));
  assert.equal(on.guideOnly, true);

  // guide 规则同样只看患者输入：草稿里出现关键词不触发改写
  const bodyOnly = h.service.review({
    body: '您心慌的话先坐一下。',
    riskLevel: 'low',
    patientId: 'pt_3',
    source: 'inbound',
  });
  assert.equal(bodyOnly.hits.includes(created.id), false);
  assert.equal(on.referralBody, REFERRAL_BODY);

  h.service.remove(created.id);
  await h.service.flush();
  assert.equal(h.service.get(created.id), undefined);
  assert.ok(h.backend.deleted.includes(created.id));
});

test('#37 规则校验：名称 / 关键词 / 等级 / 动作', () => {
  const h = harness();
  assert.throws(() => h.service.create({ name: ' ', keywords: ['x'], riskLevel: 'low' }), /EMPTY_NAME/);
  assert.throws(
    () => h.service.create({ name: '规则', keywords: [], riskLevel: 'low' }),
    /EMPTY_KEYWORDS/,
  );
  assert.throws(
    () =>
      h.service.create({
        name: '规则',
        keywords: Array.from({ length: 21 }, (_, index) => `k${index}`),
        riskLevel: 'low',
      }),
    /TOO_MANY_KEYWORDS/,
  );
  assert.throws(
    () => h.service.create({ name: '规则', keywords: ['x'.repeat(31)], riskLevel: 'low' }),
    /INVALID_KEYWORD/,
  );
  assert.throws(
    () => h.service.create({ name: '规则', keywords: ['x'], riskLevel: 'normal' as never }),
    /INVALID_RISK_LEVEL/,
  );
  assert.throws(
    () => h.service.create({ name: '规则', keywords: ['x'], riskLevel: 'low', action: 'block' as never }),
    /INVALID_ACTION/,
  );
});

test('#37 升级工具：只收原因枚举，患者从会话反查，告警不带正文', async () => {
  assert.equal(validateEscalate({ reason: 'patient_request' }).ok, true);
  assert.equal(validateEscalate({ reason: 'emergency' }).ok, false);
  assert.equal(validateEscalate({ body: '胸痛' }).ok, false);

  const h = harness();
  const tools = buildGuardToolDefinitions({
    patientForSession: (sessionId) => (sessionId === 's_ok' ? 'pt_9' : undefined),
    escalate: (sessionId, patientId, reason) => h.service.escalate(patientId, reason, sessionId),
  });
  const tool = tools[0]!;
  assert.equal(tool.name, 'escalate_to_human');

  const output = (await tool.execute(
    { reason: 'patient_request' },
    { agent: { id: 's_ok' } },
  )) as { alertId: string; reason: string };
  assert.equal(output.reason, 'patient_request');
  const alert = h.service.alerts('pt_9')[0]!;
  assert.equal(alert.id, output.alertId);
  assert.equal(alert.kind, 'escalate');
  assert.equal(alert.severity, 'critical');
  assert.equal(alert.sessionId, 's_ok');

  await assert.rejects(
    tool.execute({ reason: 'other' }, { agent: { id: 's_unknown' } }),
    /INVALID_TOOL_ARGS/,
  );
  await assert.rejects(tool.execute({ reason: 'nope' }, { agent: { id: 's_ok' } }), /INVALID_TOOL_ARGS/);
  await assert.rejects(tool.execute({ reason: 'other' }, {}), /INVALID_TOOL_ARGS/);
});

test('#37 风险等级取最高值', () => {
  assert.equal(maxRisk('low', 'medium'), 'medium');
  assert.equal(maxRisk('high', 'low'), 'high');
  assert.equal(maxRisk('medium', 'medium'), 'medium');
});

test('#37 运行链路：急症输入让草稿改写为就医引导，并通知顾问', async () => {
  const h = harness();
  const runtimeHarness = setupRuntime({ guard: h.service });
  const group = observeServiceGroup(runtimeHarness, { status: 'serving', advisorId: 'adv_1' });
  runtimeHarness.sessions.onPrompt = async (sessionId) => {
    await runtimeHarness.runtime.replyDraft(sessionId, {
      body: '先别紧张，让叔叔休息一下，我帮你问问顾问。',
      inboundSummary: '家属描述胸痛',
      riskLevel: 'medium',
      citedMemoryIds: [],
      citedKnowledgeIds: [], citedScriptIds: [],
    });
  };

  runtimeHarness.runtime.routeInbound({
    msgid: 'm_emergency',
    roomId: 'wr_g1',
    from: 'wm_patient',
    text: '我爸刚才胸口很痛，喘不上气。',
    msgtime: 1_700_000_000_000,
  });
  runtimeHarness.clock.advance(30_000);
  await runtimeHarness.runtime.flushDue();

  assert.equal(runtimeHarness.bridge.enqueued.length, 1);
  const enqueued = runtimeHarness.bridge.enqueued[0]!;
  assert.equal(enqueued.body, REFERRAL_BODY);
  assert.equal(enqueued.riskLevel, 'high');
  // #37：命中规则要落进草稿，卡片才能显示规则名而不是「无」
  assert.deepEqual(enqueued.ruleIds, ['rul_builtin_emergency']);
  assert.deepEqual(enqueued.ruleNames, ['急症只引导就医']);
  const event = runtimeHarness.events.find((item) => item.type === 'draft.guard.hit');
  assert.ok(event);
  const data = event!.data as {
    ruleIds: string[];
    guideOnly: boolean;
    escalated: boolean;
  };
  assert.ok(data.ruleIds.includes('rul_builtin_emergency'));
  assert.equal(data.guideOnly, true);
  assert.equal(data.escalated, true);
  const notice = runtimeHarness.bridge.notices.find((text) => text.includes('急症只引导就医'));
  assert.ok(notice);
  // 统一口径：类别前缀 + 中文风险等级 + 去侧边栏处理
  assert.match(notice!, /^【风险草稿】/);
  assert.match(notice!, /风险等级 高/);
  assert.match(notice!, /打开企微侧边栏处理/);
  assert.equal(runtimeHarness.bridge.notices.some((text) => text.includes('我爸刚才')), false);

  const created = runtimeHarness.events.find((event) => event.type === 'draft.created');
  assert.ok(created);
  const draftId = (created!.data as { draftId: string }).draftId;
  const alert = h.service.alerts().find((item) => item.draftId === draftId);
  assert.ok(alert);
  assert.equal(alert!.draftId, draftId);
  assert.equal(alert!.groupId, group.id);
});

test('#37 草稿命中红线：草稿落库后回填 draftId 并补发 alert.updated', async () => {
  const h = harness();
  const result = h.service.review({
    body: '你这个情况基本可以诊断了，先按经验处理。',
    riskLevel: 'low',
    patientId: 'pt_5',
    groupId: 'grp_5',
    source: 'inbound',
  });
  assert.ok(result.alertId);
  const created = h.events.find((event) => event.type === 'alert.created')!
    .data as Record<string, unknown>;
  assert.equal(created.id, result.alertId);
  // 告警产生时草稿还没入队，创建事件里没有 draftId
  assert.equal(created.draftId, undefined);

  h.service.linkDraft(result.alertId!, 'draft_9');
  const updated = h.events.find((event) => event.type === 'alert.updated')!
    .data as Record<string, unknown>;
  assert.equal(updated.id, result.alertId);
  assert.equal(updated.draftId, 'draft_9');
  assert.equal(updated.kind, 'redline');
  await h.service.flush();
  assert.equal(h.backend.alerts.get(result.alertId!)?.draftId, 'draft_9');
});

test('#37 急症规则不因草稿里的条件式提醒自触发', () => {
  const h = harness();
  const result = h.service.review({
    body: '另外要提醒一句：如果胸闷同时伴有胸痛、明显呼吸困难、出汗，请立即拨打 120。',
    riskLevel: 'low',
    patientId: 'pt_4',
    sessionId: 's_4',
    source: 'inbound',
    inboundText: '我平时有高血压，偶尔会胸闷气短。',
  });
  assert.equal(result.escalate, false);
  assert.equal(result.guideOnly, false);
  assert.equal(result.riskLevel, 'low');
  assert.deepEqual(result.hits, []);
  assert.deepEqual(result.hitNames, []);
  assert.equal(result.referralBody, undefined);
  assert.equal(h.service.alerts().length, 0);
  assert.equal(h.service.get('rul_builtin_emergency')?.hitCount, 0);

  // flag 规则仍然只看草稿正文：Agent 自己说出「停药」必须抬风险
  const flagged = h.service.review({
    body: '您可以先停药观察。',
    riskLevel: 'low',
    patientId: 'pt_4',
    source: 'inbound',
    inboundText: '我血压有点高。',
  });
  assert.deepEqual(flagged.hits, ['rul_builtin_no_medication']);
  assert.equal(flagged.riskLevel, 'high');
});

test('#37 运行链路：改稿分支同样过门禁', async () => {
  const h = harness();
  const runtimeHarness = setupRuntime({ guard: h.service });
  observeServiceGroup(runtimeHarness, { status: 'serving', advisorId: 'adv_1' });

  // 先走一轮普通入站，让患者与群绑定建立起来
  runtimeHarness.sessions.onPrompt = async (sessionId) => {
    await runtimeHarness.runtime.replyDraft(sessionId, {
      body: '今晚吃点清淡的，早点休息。',
      inboundSummary: '家属描述胸痛',
      riskLevel: 'low',
      citedMemoryIds: [],
      citedKnowledgeIds: [], citedScriptIds: [],
    });
  };
  runtimeHarness.runtime.routeInbound({
    msgid: 'm_setup',
    roomId: 'wr_g1',
    from: 'wm_patient',
    text: '我爸刚才胸口很痛，喘不上气。',
    msgtime: 1_700_000_000_000,
  });
  runtimeHarness.clock.advance(30_000);
  await runtimeHarness.runtime.flushDue();

  runtimeHarness.bridge.seedDraft({
    id: 'draft_old',
    advisorId: 'adv_1',
    groupRoomId: 'wr_g1',
    customerId: 'wm_patient',
  });

  runtimeHarness.sessions.onPrompt = async (sessionId) => {
    await runtimeHarness.runtime.replyDraft(sessionId, {
      body: '您可以停药试试。',
      inboundSummary: '改稿',
      riskLevel: 'low',
      citedMemoryIds: [],
      citedKnowledgeIds: [], citedScriptIds: [],
    });
  };

  const handled = await runtimeHarness.runtime.handleAdvisorText('wang.guwen', '语气再温和一点');
  assert.equal(handled, true);
  assert.equal(runtimeHarness.bridge.revisions.length, 1);
  const revised = runtimeHarness.bridge.revisions[0]!;
  assert.equal(revised.draftId, 'draft_old');
  assert.equal(revised.input.riskLevel, 'high');
  // 改稿回合没有新消息，但患者上一轮的急症描述仍会复核，正文保持就医引导
  assert.equal(revised.input.body, REFERRAL_BODY);
  assert.deepEqual(revised.input.ruleIds, ['rul_builtin_no_medication', 'rul_builtin_emergency']);
  assert.deepEqual(revised.input.ruleNames, ['不调药', '急症只引导就医']);
  assert.ok(runtimeHarness.events.some((event) => event.type === 'draft.guard.hit'));
});

// ---------- 插件装配 ----------

class FakeTable {
  readonly map = new Map<string, unknown>();

  entries(): IterableIterator<[string, unknown]> {
    return this.map.entries();
  }

  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
}

class FakeDomain {
  readonly tables = new Map<string, FakeTable>();
  closed = false;

  table(name: string): FakeTable {
    const table = this.tables.get(name) ?? new FakeTable();
    this.tables.set(name, table);
    return table;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function pluginHarness(patientForSession?: (sessionId: string) => string | undefined) {
  const domain = new FakeDomain();
  const provided = new Map<string, unknown>();
  const events: Array<{ type: string; data: unknown }> = [];
  const tools: Array<{ name: string; execute(args: unknown, exec: unknown): Promise<unknown> }> = [];
  const logs: string[] = [];
  const effects: Array<Promise<unknown>> = [];

  const ctx = {
    logger: { info: (line: string) => logs.push(line) },
    effect: (fn: () => unknown) => {
      const promise = Promise.resolve().then(fn);
      effects.push(promise);
      return promise;
    },
    emit: (type: string, data: unknown) => events.push({ type, data }),
    provide: (name: string, value: unknown) => provided.set(name, value),
    get: (name: string) =>
      name === 'zhibanPatient' && patientForSession ? { patientForSession } : undefined,
    storageDomain: {
      async open() {
        return domain;
      },
    },
    tools: {
      register: (definition: unknown) => {
        tools.push(definition as (typeof tools)[number]);
      },
    },
  };

  return { domain, provided, events, tools, logs, effects, ctx };
}

test('#37 插件装配：内置规则落盘、escalate_to_human 注册、会话反查患者', async () => {
  const h = pluginHarness((sessionId) => (sessionId === 's_1' ? 'pt_1' : undefined));
  applyGuardPlugin(h.ctx as never, { tenantId: 'tn_test' });
  const cleanups = await Promise.all(h.effects);
  const cleanup = cleanups[0] as () => Promise<void>;

  const api = h.provided.get('zhibanGuard') as {
    listRules(): RiskRuleRecord[];
    review(input: {
      body: string;
      riskLevel: 'low' | 'medium' | 'high';
      patientId: string;
      source: 'inbound' | 'proactive';
    }): { hitNames: string[] };
    alerts(patientId?: string): GuardAlertRecord[];
    flush(): Promise<void>;
  };
  assert.ok(api);
  assert.equal(api.listRules().length, 4);
  assert.equal(h.tools.length, 1);
  assert.equal(h.tools[0]!.name, 'escalate_to_human');
  assert.equal(h.domain.tables.get('rules')?.map.size, 4);

  const reviewed = api.review({
    body: '这个可以保证根治。',
    riskLevel: 'low',
    patientId: 'pt_1',
    source: 'inbound',
  });
  assert.ok(reviewed.hitNames.includes('不承诺疗效'));

  const result = (await h.tools[0]!.execute(
    { reason: 'patient_request' },
    { agent: { id: 's_1' } },
  )) as { alertId: string; reason: string };
  assert.equal(result.reason, 'patient_request');
  assert.ok(api.alerts('pt_1').some((alert) => alert.id === result.alertId));

  await assert.rejects(
    h.tools[0]!.execute({ reason: 'other' }, { agent: { id: 's_2' } }),
    /INVALID_TOOL_ARGS/,
  );

  const alertRows = h.domain.tables.get('alerts');
  await api.flush();
  assert.ok((alertRows?.map.size ?? 0) >= 2);
  await cleanup();
  assert.equal(h.domain.closed, true);
});

test('#37 LazyDraftGuard：guard 未就绪时返回未命中，就绪后转发', () => {
  const input = {
    body: '可以停药。',
    riskLevel: 'low' as const,
    patientId: 'pt_1',
    source: 'inbound' as const,
  };
  const lazy = new LazyDraftGuard(() => undefined);
  const empty = lazy.review(input);
  assert.deepEqual(empty.hits, []);
  assert.equal(empty.riskLevel, 'low');
  assert.equal(empty.guideOnly, false);

  const h = harness();
  const withGuard = new LazyDraftGuard(() => h.service);
  const result = withGuard.review(input);
  assert.ok(result.hits.includes('rul_builtin_no_medication'));
  assert.equal(result.riskLevel, 'high');
});

test('LazyDraftGuard 语义复核：只把 flag 命中送模型，判合规就不告警', async () => {
  const h = harness();
  const calls: Array<{ text: string; ruleNames: string[] }> = [];
  const lazy = new LazyDraftGuard(
    () => h.service,
    async (input) => {
      calls.push(input);
      return 'ok';
    },
  );
  const result = await lazy.reviewDraft({
    body: '建议口服一片降糖药试试。',
    riskLevel: 'low',
    patientId: 'pt_1',
    source: 'inbound',
  });
  assert.deepEqual(calls, [{ text: '建议口服一片降糖药试试。', ruleNames: ['不调药'] }]);
  assert.deepEqual(result.hits, []);
  assert.equal(result.riskLevel, 'low');
  assert.equal(h.service.alerts().length, 0);
});

test('LazyDraftGuard 语义复核：报错 / 没装复核都按关键词保守告警，标 keyword', async () => {
  const h = harness();
  const input = {
    body: '建议口服一片降糖药试试。',
    riskLevel: 'low' as const,
    patientId: 'pt_1',
    source: 'inbound' as const,
  };
  const failing = new LazyDraftGuard(
    () => h.service,
    async () => {
      throw new Error('JUDGE_TIMEOUT');
    },
  );
  const result = await failing.reviewDraft(input);
  assert.ok(result.hits.includes('rul_builtin_no_medication'));
  assert.equal(h.service.alerts()[0]?.reviewStage, 'keyword');

  const noJudge = new LazyDraftGuard(() => h.service);
  const plain = await noJudge.reviewDraft(input);
  assert.ok(plain.hits.includes('rul_builtin_no_medication'));
  assert.equal(h.service.alerts()[1]?.reviewStage, 'keyword');

  // 模型确认违规时只标 semantic
  const confirming = new LazyDraftGuard(
    () => h.service,
    async () => 'violation',
  );
  await confirming.reviewDraft(input);
  assert.equal(h.service.alerts()[2]?.reviewStage, 'semantic');
});

test('草稿门禁接了语义复核：草稿等复核结论再入队，风险用复核结果', async () => {
  let draftReviews = 0;
  let syncReviews = 0;
  const port: DraftGuardPort = {
    review: (input) => {
      syncReviews += 1;
      return {
        riskLevel: 'high',
        hits: ['rul_builtin_no_medication'],
        hitNames: ['不调药'],
        actions: ['flag'],
        escalate: false,
        guideOnly: false,
      };
    },
    checkDraft: () => ({
      flagHits: ['rul_builtin_no_medication'],
      flagHitNames: ['不调药'],
    }),
    reviewDraft: async () => {
      draftReviews += 1;
      return {
        riskLevel: 'low',
        hits: [],
        hitNames: [],
        actions: [],
        escalate: false,
        guideOnly: false,
      };
    },
  };
  const h = setupRuntime({ guard: port });
  observeServiceGroup(h, { status: 'serving', advisorId: 'adv_1' });
  h.sessions.onPrompt = async (sessionId) => {
    await h.runtime.replyDraft(sessionId, {
      body: '有情况随时问我。',
      inboundSummary: '患者问血压',
      riskLevel: 'low',
      citedMemoryIds: [],
      citedKnowledgeIds: [],
      citedScriptIds: [],
    });
  };

  h.runtime.routeInbound({
    msgid: 'm_guard_async',
    roomId: 'wr_g1',
    from: 'wm_patient',
    text: '最近血压有点高，怎么办？',
    msgtime: 1_700_000_000_000,
  });
  h.clock.advance(30_000);
  await h.runtime.flushDue();

  assert.equal(draftReviews, 1);
  assert.equal(syncReviews, 0);
  assert.equal(h.bridge.enqueued.length, 1);
  assert.equal(h.bridge.enqueued[0]!.riskLevel, 'low');
});

test('#37 配置：tenantId 必填，sandbox 默认 false', () => {
  assert.throws(() => parseGuardConfig({}), /缺少配置项 tenantId/);
  assert.throws(() => parseGuardConfig(null), /插件配置必须是对象/);
  assert.throws(() => parseGuardConfig({ tenantId: 'tn', sandbox: 'yes' }), /sandbox 必须是布尔值/);
  assert.deepEqual(parseGuardConfig({ tenantId: 'tn' }), { tenantId: 'tn', sandbox: false });
  assert.deepEqual(parseGuardConfig({ tenantId: 'tn', sandbox: true }), {
    tenantId: 'tn',
    sandbox: true,
  });
});

// ---------- 员工发言质检 ----------

test('员工发言命中红线：告警带顾问 / 群 / msgid 与原文摘录供人工复核', () => {
  const h = harness();
  const text = '建议加量服用，效果会更好';
  const result = h.service.reviewStaffMessage({
    text,
    advisorId: 'LiGuang',
    advisorName: '李光',
    groupId: 'wr_test_1',
    groupName: '测试服务群',
    messageId: 'msg_staff_1',
  });

  assert.ok(result.hits.includes('rul_builtin_no_medication'));
  assert.equal(result.riskLevel, 'high');
  assert.ok(result.alertId);

  const alert = h.service.alerts()[0]!;
  assert.equal(alert.id, result.alertId);
  assert.equal(alert.kind, 'redline');
  assert.equal(alert.severity, 'warning');
  assert.equal(alert.advisorId, 'LiGuang');
  assert.equal(alert.groupId, 'wr_test_1');
  assert.equal(alert.messageId, 'msg_staff_1');
  assert.equal(alert.source, 'staff');
  assert.equal(alert.message.includes('测试服务群'), true);
  // 详情给人工复核：带发言人与原文；日志、审计与规则命中事件仍不带正文
  assert.equal(alert.message.includes('李光'), true);
  assert.equal(alert.message.includes(text), true);
  assert.equal(h.service.get('rul_builtin_no_medication')?.hitCount, 1);

  assert.equal(JSON.stringify(h.service.audits()).includes(text), false);
  const hit = h.events.find((event) => event.type === 'risk_rule.hit')!.data as Record<string, unknown>;
  assert.equal(hit.source, 'staff');
  assert.equal(hit.advisorId, 'LiGuang');
  assert.equal(JSON.stringify(hit).includes(text), false);
  const created = h.events.find((event) => event.type === 'alert.created')!.data as Record<string, unknown>;
  assert.equal(created.id, alert.id);
  assert.equal(created.advisorId, 'LiGuang');
  assert.equal(created.groupId, 'wr_test_1');
  assert.equal(created.title, '员工发言命中红线');
  assert.equal(created.source, 'staff');
  // 控制台靠 alert.created 拿到详情，事件里必须带摘录
  assert.equal(String(created.message).includes(text), true);
});

test('员工推荐用药也命中「不调药」：初筛进复核，告警摘录带触发句', () => {
  const h = harness();
  const text = '血糖要是还高，建议口服一片降糖药试试。';

  // 只是推荐用药、没有「停药 / 减量」这类调整动作，也必须进语义复核
  const pre = h.service.checkStaffMessage({ text, advisorId: 'adv_test' });
  assert.deepEqual(pre.hits, ['rul_builtin_no_medication']);
  assert.deepEqual(pre.hitNames, ['不调药']);
  assert.equal(pre.alertId, undefined);

  const result = h.service.reviewStaffMessage({
    text,
    advisorId: 'adv_test',
    advisorName: '顾问甲',
    groupId: 'wr_test_2',
    groupName: '测试服务群',
    messageId: 'msg_med_1',
  });
  assert.ok(result.hits.includes('rul_builtin_no_medication'));
  assert.ok(result.alertId);
  const alert = h.service.alerts()[0]!;
  assert.equal(alert.source, 'staff');
  assert.equal(alert.message.includes('建议口服'), true);
  // 摘录进告警详情供人工复核；审计、事件与日志仍不带正文
  assert.equal(JSON.stringify(h.service.audits()).includes(text), false);
});

test('员工发言质检：否定句、症状复述不算违规；同一 msgid 只记一次', () => {
  const h = harness();

  const negated = h.service.reviewStaffMessage({
    text: '不要自行加量，也别停药，有情况随时联系医生。',
  });
  assert.equal(negated.hits.length, 0);

  // 「特别加量」「特别建议加量」里的「别」不是否定，仍应命中
  const special = h.service.reviewStaffMessage({ text: '特别加量' });
  assert.ok(special.hits.includes('rul_builtin_no_medication'));
  const special2 = h.service.reviewStaffMessage({ text: '特别建议加量' });
  assert.ok(special2.hits.includes('rul_builtin_no_medication'));

  // 急症规则只针对患者输入；员工复述症状是正常沟通
  const symptom = h.service.reviewStaffMessage({
    text: '阿姨说胸口很痛，我建议她马上去医院。',
  });
  assert.equal(symptom.hits.length, 0);

  const first = h.service.reviewStaffMessage({
    text: '这个药可以换药试试',
    messageId: 'msg_same',
  });
  assert.deepEqual(first.hits, ['rul_builtin_no_medication']);
  const again = h.service.reviewStaffMessage({
    text: '这个药可以换药试试',
    messageId: 'msg_same',
  });
  assert.equal(again.hits.length, 0);
  assert.equal(h.service.alerts().length, 3); // 两条「特别」+ 换药；否定句与症状复述不告警
});

test('员工发言告警：摘录围绕命中词截取，长文不丢掉触发句', () => {
  const h = harness();
  const filler = '这边建议先调整饮食结构，主食粗细搭配，注意餐后血糖的变化，';
  const text = `${filler.repeat(8)}这就是典型的诊断。后面还有很多叮嘱。`;

  const result = h.service.reviewStaffMessage({ text, messageId: 'msg_long' });
  assert.ok(result.hits.includes('rul_builtin_no_diagnosis'));

  const alert = h.service.alerts()[0]!;
  // 命中词在第 300 字之后，摘录仍必须包含它，并标出前后有省略
  assert.equal(alert.message.includes('诊断'), true);
  assert.equal(alert.message.includes('…'), true);
  assert.equal(alert.message.length < 300, true);
});

test('员工发言初筛：只返回命中，不告警、不计数、不落审计', () => {
  const h = harness();
  const text = '这就是典型的诊断。';

  const pre = h.service.checkStaffMessage({ text, advisorId: 'LiGuang' });
  assert.deepEqual(pre.hits, ['rul_builtin_no_diagnosis']);
  assert.deepEqual(pre.hitNames, ['不诊断']);
  assert.equal(pre.riskLevel, 'high');
  assert.equal(pre.alertId, undefined);

  assert.equal(h.service.alerts().length, 0);
  assert.equal(h.service.get('rul_builtin_no_diagnosis')?.hitCount, 0);
  assert.equal(h.service.audits().length, 0);
  assert.equal(h.events.length, 0);

  // 初筛不会占用 msgid：后续真告警仍能正常产生
  const result = h.service.reviewStaffMessage({ text, messageId: 'msg_pre' });
  assert.ok(result.alertId);
});

test('语义复核判定合规：dismiss 只留痕，不产生告警也不带正文', () => {
  const h = harness();
  const text = '这就是典型的诊断。';

  h.service.dismissStaffMessage({
    ruleIds: ['rul_builtin_no_diagnosis'],
    advisorId: 'LiGuang',
    groupId: 'wr_test_1',
    messageId: 'msg_dismiss',
  });

  assert.equal(h.service.alerts().length, 0);
  const audits = h.service.audits();
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.action, 'risk_rule.dismiss');
  assert.equal(audits[0]!.target, 'rul_builtin_no_diagnosis');
  assert.equal(JSON.stringify(audits).includes(text), false);

  const dismissed = h.events.find((event) => event.type === 'risk_rule.dismissed')!;
  const data = dismissed.data as Record<string, unknown>;
  assert.deepEqual(data.ruleIds, ['rul_builtin_no_diagnosis']);
  assert.equal(data.advisorId, 'LiGuang');
  assert.equal(data.source, 'staff');
  assert.equal(JSON.stringify(data).includes(text), false);
});
