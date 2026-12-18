/**
 * 管理 Agent 高危操作确认机制与写工具（OPS-M1 / #323）单测。
 * 覆盖：提案不写业务数据、状态机、幂等/并发、权限/过期/冲突/失败、审计与上下文注入。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ConsoleAgentActionManager,
  actionToPendingView,
  type ConsoleAgentPatientActionPort,
} from '../src/p1/console-agent/actions.ts';
import { buildConsoleAgentActionTools } from '../src/p1/console-agent/action-tools.ts';
import {
  ConsoleAgentTurnRegistry,
} from '../src/p1/console-agent/runtime.ts';
import {
  buildConsoleAgentTools,
  type ConsoleAgentExternalContact,
  type ConsoleAgentExternalContactsResult,
  type ConsoleAgentPatientRecord,
  type ConsoleAgentWecomAdminPort,
} from '../src/p1/console-agent/tools.ts';
import {
  ConsoleAgentStore,
  MemoryConsoleAgentBackend,
} from '../plugins/zhiban-console-agent/domain.ts';
import { ConsoleAgentService } from '../plugins/zhiban-console-agent/service.ts';
import {
  ConsoleAgentSessionAdapter,
  type ConsoleAgentTurnOutcome,
} from '../plugins/zhiban-console-agent/sessions.ts';
import type {
  ConsoleAgentActor,
  ConsoleAgentAuditEvent,
  ConsoleAgentMessage,
  ConsoleAgentSessionRecord,
} from '../src/p1/console-agent/types.ts';

const ADMIN: ConsoleAgentActor = {
  tenantId: 'tn_test',
  accountId: 'acc_admin',
  displayName: '林主管',
  role: 'admin',
  permissions: ['patient.read', 'patient.write'],
  wecomUserId: 'LiGuang',
};
const OTHER: ConsoleAgentActor = { ...ADMIN, accountId: 'acc_other' };
const READER: ConsoleAgentActor = { ...ADMIN, permissions: ['patient.read'] };
const SESSION = 'zhiban-admin-tn_test-acc_admin';
const LONG_ID = 'wm_long_external_id_123456';
const TTL = 600_000;

interface HarnessOptions {
  patient?: ConsoleAgentPatientActionPort;
  contacts?: (wecomUserId: string) => Promise<ConsoleAgentExternalContactsResult>;
  patientAvailable?: boolean;
  adminAvailable?: boolean;
  removeError?: Error;
  convertError?: Error;
  notifyError?: Error;
}

function setup(options: HarnessOptions = {}) {
  const store = new ConsoleAgentStore(new MemoryConsoleAgentBackend());
  const registry = new ConsoleAgentTurnRegistry();
  const audits: ConsoleAgentAuditEvent[] = [];
  const logs: string[] = [];
  const notifications: Array<{ sessionId: string; text: string }> = [];
  let now = 1_700_000_000_000;
  let actionSeq = 0;

  const calls = {
    getPatientAdmin: 0,
    listAdvisors: 0,
    listContacts: 0,
    remove: [] as string[],
    convert: [] as Array<Record<string, unknown>>,
  };
  const patients: ConsoleAgentPatientRecord[] = [
    {
      id: 'pat_1',
      displayName: '雁过留声',
      tags: ['控糖'],
      status: 'serving',
    },
  ];
  const advisors = [
    { id: 'adv_1', name: '李光', wecomUserId: 'LiGuang', status: 'active' },
    { id: 'adv_left', name: '已离职', wecomUserId: 'LiGuang', status: 'left' },
  ];
  const contactList: ConsoleAgentExternalContact[] = [
    {
      externalUserId: LONG_ID,
      name: '张阿姨',
      remark: '糖友-张阿姨',
      avatar: 'https://avatar.test/a.png',
    },
    { externalUserId: 'wm_plain', name: '李先生' },
  ];

  const patientApi: ConsoleAgentPatientActionPort = options.patient ?? {
    listPatients: () => patients,
    getPatientAdmin: (id) => {
      calls.getPatientAdmin += 1;
      return patients.find((item) => item.id === id);
    },
    listAdvisors: () => {
      calls.listAdvisors += 1;
      return advisors;
    },
    listGroups: () => [],
    getPatientGroups: () => undefined,
    removePatientFromAgent: (id) => {
      calls.remove.push(id);
      if (options.removeError) throw options.removeError;
      const found = patients.find((item) => item.id === id);
      if (!found) throw new Error('PATIENT_NOT_FOUND');
      found.deletedAt = now;
      found.status = 'archived';
      return { ...found };
    },
    convertExternalContact: (input) => {
      calls.convert.push(input as unknown as Record<string, unknown>);
      if (options.convertError) throw options.convertError;
      const existing = patients.find((item) => item.id === 'pat_existing');
      if (input.externalUserId === 'wm_existing' && existing) {
        return { patient: existing, created: false };
      }
      const created: ConsoleAgentPatientRecord = {
        id: 'pat_created',
        displayName: input.remark || input.nickname || '外部联系人',
        tags: [],
        status: 'serving',
      };
      patients.push(created);
      return { patient: created, created: true };
    },
  };

  const contactsHandler =
    options.contacts ??
    (async (): Promise<ConsoleAgentExternalContactsResult> => ({
      ok: true,
      items: contactList,
    }));
  const wecomAdminPort: ConsoleAgentWecomAdminPort = {
    listExternalContacts: async (wecomUserId) => {
      calls.listContacts += 1;
      return contactsHandler(wecomUserId);
    },
  };

  const audit = (event: ConsoleAgentAuditEvent): void => {
    audits.push(event);
  };
  const patient = () => (options.patientAvailable === false ? undefined : patientApi);
  const wecomAdmin = () =>
    options.adminAvailable === false ? undefined : wecomAdminPort;

  const actions = new ConsoleAgentActionManager({
    store,
    patient,
    wecomAdmin,
    audit,
    notifySession: async (sessionId, text) => {
      if (options.notifyError) throw options.notifyError;
      notifications.push({ sessionId, text });
    },
    now: () => now,
    actionTtlMs: TTL,
    logger: (line) => logs.push(line),
    idFactory: (prefix) => `${prefix}_${++actionSeq}`,
  });

  const tools = [
    ...buildConsoleAgentTools({
      runtime: registry,
      patient,
      wecomAdmin,
      audit,
    }),
    ...buildConsoleAgentActionTools({
      runtime: registry,
      patient,
      wecomAdmin,
      audit,
      actions,
    }),
  ];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const tool = async (
    name: string,
    args: unknown,
    sessionId = SESSION,
  ): Promise<Record<string, unknown>> => {
    const found = byName.get(name);
    assert.ok(found, `工具不存在: ${name}`);
    return (await found.execute(args, { agent: { id: sessionId } })) as Record<string, unknown>;
  };
  const startTurn = (actor: ConsoleAgentActor = ADMIN, sessionId = SESSION) => {
    registry.finish(sessionId);
    return registry.start(sessionId, actor, { path: '/patients' });
  };
  const advance = (ms: number) => {
    now += ms;
  };
  return {
    store,
    registry,
    audits,
    logs,
    notifications,
    calls,
    patients,
    contactList,
    patientApi,
    actions,
    tool,
    startTurn,
    advance,
    now: () => now,
  };
}

function fixWecomPort(h: ReturnType<typeof setup>) {
  // helper only for type-checked access in tests
  return h;
}

test('console_remove_patient_from_agent：只生成 pending action，不调用写服务', async () => {
  const h = setup();
  const turn = h.startTurn();
  const result = await h.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  assert.equal(result.status, 'pending_confirmation');
  assert.match(String(result.message), /待确认操作/);
  assert.match(String(result.message), /确认前尚未移出/);
  const view = result.action as {
    id: string;
    kind: string;
    title: string;
    summary: string;
    target: Record<string, unknown>;
    expiresAt: number;
  };
  assert.equal(view.id, 'act_1');
  assert.equal(view.kind, 'remove_patient_from_agent');
  assert.equal(view.title, '把「雁过留声」移出客户 Agent');
  assert.match(view.summary, /微信好友关系不变/);
  assert.deepEqual(view.target, { patientId: 'pat_1', patientName: '雁过留声' });
  assert.equal(view.expiresAt, h.now() + TTL);
  assert.deepEqual(h.calls.remove, [], '提案阶段不得调用删除服务');
  assert.equal(h.registry.pendingActions(turn.sessionId).length, 1);
  assert.deepEqual(h.registry.pendingActions(turn.sessionId)[0], view);
  assert.equal(h.registry.toolCalls(turn.sessionId)[0]?.status, 'pending_confirmation');

  const record = h.store.getAction('act_1');
  assert.ok(record);
  assert.equal(record.status, 'pending');
  assert.equal(record.sessionId, SESSION);
  assert.deepEqual(record.target, view.target);
  assert.equal(record.payload, undefined);
  const audit = h.audits.at(-1)!;
  assert.equal(audit.action, 'console_agent.tool');
  assert.equal(audit.targetId, 'console_remove_patient_from_agent');
  assert.equal(audit.detail?.outcome, 'ok');
  assert.equal(audit.detail?.targetTail, 'pat_1');
});

test('高危工具：权限不足 / 参数非法 / 患者不存在都不创建 action', async () => {
  const denied = setup();
  denied.startTurn(READER);
  const noPerm = await denied.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  assert.deepEqual(noPerm, {
    error: { code: 'FORBIDDEN', message: '当前账号没有权限执行该操作（需要 patient.write）' },
  });
  assert.equal(denied.store.listActions().length, 0);
  assert.equal(denied.calls.getPatientAdmin, 0);
  assert.equal(denied.audits.at(-1)?.detail?.outcome, 'denied');

  const bad = setup();
  bad.startTurn();
  const missingArg = await bad.tool('console_remove_patient_from_agent', {});
  assert.equal((missingArg.error as { code: string }).code, 'VALIDATION_FAILED');
  const missing = await bad.tool('console_remove_patient_from_agent', { patientId: 'pat_x' });
  assert.equal((missing.error as { code: string }).code, 'NOT_FOUND');
  assert.equal(bad.store.listActions().length, 0);
  assert.deepEqual(bad.calls.remove, []);
});

test('console_convert_external_contact：前置校验、联系人为当前账号名下、提案不含完整 externalUserId', async () => {
  const noWecom = setup();
  noWecom.startTurn({ ...ADMIN, wecomUserId: undefined });
  const noWecomResult = await noWecom.tool('console_convert_external_contact', {
    externalUserId: LONG_ID,
  });
  assert.equal((noWecomResult.error as { code: string }).code, 'ADVISOR_NOT_BOUND');
  assert.equal(noWecom.calls.listContacts, 0);

  const forbidden = setup({
    contacts: async () => ({ ok: false, reason: 'FORBIDDEN' }),
  });
  forbidden.startTurn();
  const f = await forbidden.tool('console_convert_external_contact', {
    externalUserId: LONG_ID,
  });
  assert.deepEqual(f, {
    error: {
      code: 'FORBIDDEN',
      message: '当前企微账号没有「客户联系」权限，请管理员检查可见范围',
    },
  });
  assert.equal(forbidden.store.listActions().length, 0);

  const notContact = setup();
  notContact.startTurn();
  const nc = await notContact.tool('console_convert_external_contact', {
    externalUserId: 'wm_unknown',
  });
  assert.equal((nc.error as { code: string }).code, 'NOT_CONTACT');
  assert.equal(notContact.store.listActions().length, 0);

  const noAdvisor = setup({
    patient: {
      ...setup().patientApi,
      listAdvisors: () => [],
    },
  });
  noAdvisor.startTurn();
  const na = await noAdvisor.tool('console_convert_external_contact', {
    externalUserId: LONG_ID,
  });
  assert.equal((na.error as { code: string }).code, 'ADVISOR_NOT_BOUND');

  const h = setup();
  const turn = h.startTurn();
  const result = await h.tool('console_convert_external_contact', {
    externalUserId: LONG_ID,
  });
  assert.equal(result.status, 'pending_confirmation');
  assert.match(String(result.message), /待确认操作/);
  assert.match(String(result.message), /确认前尚未生效/);
  const view = result.action as {
    id: string;
    kind: string;
    title: string;
    summary: string;
    target: Record<string, unknown>;
  };
  assert.equal(view.kind, 'convert_external_contact');
  assert.equal(view.title, '把「糖友-张阿姨」设为客户');
  assert.deepEqual(view.target, {
    externalUserIdTail: '…123456',
    contactName: '糖友-张阿姨',
    remark: '糖友-张阿姨',
  });
  assert.equal(JSON.stringify(view).includes(LONG_ID), false);
  assert.equal(h.calls.convert.length, 0, '提案阶段不得调用建档服务');
  assert.equal(h.registry.pendingActions(turn.sessionId).length, 1);

  const record = h.store.getAction('act_1');
  assert.ok(record);
  assert.equal(record.kind, 'convert_external_contact');
  assert.equal(record.title, '把「糖友-张阿姨」设为客户');
  assert.equal(JSON.stringify(record.target).includes(LONG_ID), false);
  assert.equal(record.payload?.externalUserId, LONG_ID);
  // 审计不泄露完整外部 id / 姓名 / 备注
  const auditText = JSON.stringify(h.audits);
  assert.equal(auditText.includes(LONG_ID), false);
  assert.equal(auditText.includes('张阿姨'), false);
});

test('confirm：remove 成功执行一次、写状态/审计/注入通知；重复确认 not_pending', async () => {
  const h = setup();
  h.startTurn();
  const proposed = await h.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  const actionId = (proposed.action as { id: string }).id;

  const result = await h.actions.confirm(ADMIN, actionId);
  assert.deepEqual(result, {
    ok: true,
    actionId,
    status: 'confirmed',
    message: '已从客户 Agent 移除「雁过留声」，历史记录保留',
  });
  assert.deepEqual(h.calls.remove, ['pat_1']);
  const record = h.store.getAction(actionId)!;
  assert.equal(record.status, 'confirmed');
  assert.equal(record.resultMessage, result.message);
  assert.ok(record.resolvedAt !== undefined);
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0]!.sessionId, SESSION);
  assert.match(h.notifications[0]!.text, /\[系统通知\] 用户已确认并执行：remove_patient_from_agent；结果：成功/);
  const audit = h.audits.at(-1)!;
  assert.equal(audit.action, 'console_agent.action');
  assert.equal(audit.targetId, actionId);
  assert.deepEqual(audit.detail, {
    actionId,
    kind: 'remove_patient_from_agent',
    outcome: 'confirmed',
    targetTail: 'pat_1',
  });

  const again = await h.actions.confirm(ADMIN, actionId);
  assert.equal(again.ok, false);
  assert.equal(again.status, 'not_pending');
  assert.equal(h.calls.remove.length, 1);
  assert.equal(h.notifications.length, 1);
});

test('confirm：remove 的覆盖校验（过期 / 患者改名 / 患者已移出 / 无权限 / 服务异常）', async () => {
  // 过期
  const exp = setup();
  exp.startTurn();
  const p1 = await exp.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  exp.advance(TTL + 1);
  const expired = await exp.actions.confirm(ADMIN, (p1.action as { id: string }).id);
  assert.deepEqual(expired, {
    ok: false,
    actionId: 'act_1',
    status: 'expired',
    message: '操作已过期，请重新发起',
  });
  assert.equal(exp.store.getAction('act_1')?.status, 'expired');
  assert.deepEqual(exp.calls.remove, []);
  assert.equal(exp.audits.at(-1)?.detail?.outcome, 'expired');

  // 改名
  const renamed = setup();
  renamed.startTurn();
  const p2 = await renamed.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  renamed.patients[0]!.displayName = '改名了';
  const conflict = await renamed.actions.confirm(ADMIN, (p2.action as { id: string }).id);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.message, '客户信息已变化，请重新发起');
  assert.equal(renamed.store.getAction('act_1')?.status, 'failed');
  assert.equal(renamed.store.getAction('act_1')?.errorCode, 'TARGET_CHANGED');
  assert.deepEqual(renamed.calls.remove, []);
  assert.equal(renamed.audits.at(-1)?.detail?.outcome, 'conflict');

  // 已删除/不存在
  const gone = setup();
  gone.startTurn();
  const p3 = await gone.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  gone.patients[0]!.deletedAt = 1;
  const conflict2 = await gone.actions.confirm(ADMIN, (p3.action as { id: string }).id);
  assert.equal(conflict2.status, 'conflict');
  assert.equal(gone.store.getAction('act_1')?.errorCode, 'PATIENT_GONE');
  assert.deepEqual(gone.calls.remove, []);

  // 无权限：状态保持 pending，不执行
  const noPerm = setup();
  noPerm.startTurn();
  const p4 = await noPerm.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  const denied = await noPerm.actions.confirm(READER, (p4.action as { id: string }).id);
  assert.deepEqual(denied, {
    ok: false,
    actionId: 'act_1',
    status: 'failed',
    message: '当前账号没有权限执行该操作',
  });
  assert.equal(noPerm.store.getAction('act_1')?.status, 'pending');
  assert.deepEqual(noPerm.calls.remove, []);
  assert.equal(noPerm.audits.at(-1)?.detail?.outcome, 'denied');

  // 服务异常：不泄露异常内容，状态 failed
  const boom = setup({ removeError: new Error('SECRET_DB_ERROR') });
  boom.startTurn();
  const p5 = await boom.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  const failed = await boom.actions.confirm(ADMIN, (p5.action as { id: string }).id);
  assert.deepEqual(failed, {
    ok: false,
    actionId: 'act_1',
    status: 'failed',
    message: '操作执行失败，请稍后重试',
  });
  assert.equal(boom.store.getAction('act_1')?.status, 'failed');
  assert.equal(boom.store.getAction('act_1')?.errorCode, 'EXECUTION_FAILED');
  assert.equal(JSON.stringify(failed).includes('SECRET'), false);
  assert.equal(boom.logs.join('\n').includes('SECRET'), false);
});

test('confirm：convert 成功重新校验并调用建档，参数正确；已存在时给出复用提示', async () => {
  const h = setup();
  h.startTurn();
  const proposed = await h.tool('console_convert_external_contact', {
    externalUserId: LONG_ID,
  });
  const actionId = (proposed.action as { id: string }).id;
  const result = await h.actions.confirm(ADMIN, actionId);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'confirmed');
  assert.equal(result.message, '已设为客户「糖友-张阿姨」');
  assert.equal(h.calls.convert.length, 1);
  assert.deepEqual(h.calls.convert[0], {
    externalUserId: LONG_ID,
    advisorId: 'adv_1',
    nickname: '张阿姨',
    remark: '糖友-张阿姨',
    avatar: 'https://avatar.test/a.png',
  });
  assert.equal(h.store.getAction(actionId)?.status, 'confirmed');
  assert.equal(h.audits.at(-1)?.action, 'console_agent.action');
  assert.equal(h.audits.at(-1)?.detail?.outcome, 'confirmed');
  assert.equal(JSON.stringify(h.audits).includes(LONG_ID), false);
  assert.match(h.notifications[0]!.text, /convert_external_contact.*成功/);

  // 已存在患者：复用 created=false 的成功提示
  const existing = setup();
  existing.patients.push({
    id: 'pat_existing',
    displayName: '老客户',
    tags: [],
    status: 'serving',
  });
  existing.startTurn();
  const p2 = await existing.tool('console_convert_external_contact', {
    externalUserId: 'wm_existing',
  });
  // 由于 contactList 没有 wm_existing，先验证 NOT_CONTACT；再补联系人测试 created=false
  assert.equal((p2.error as { code: string }).code, 'NOT_CONTACT');
  existing.contactList.push({ externalUserId: 'wm_existing', name: '老客户' });
  existing.registry.finish(SESSION);
  existing.startTurn();
  const p3 = await existing.tool('console_convert_external_contact', {
    externalUserId: 'wm_existing',
  });
  const reused = await existing.actions.confirm(ADMIN, (p3.action as { id: string }).id);
  assert.equal(reused.status, 'confirmed');
  assert.equal(reused.message, '该微信联系人已是客户「老客户」');
});

test('confirm：convert 冲突/权限/联系人列表失败/异常及并发二次确认', async () => {
  // 联系人确认前被移除 → conflict
  const gone = setup();
  gone.startTurn();
  const p1 = await gone.tool('console_convert_external_contact', { externalUserId: LONG_ID });
  gone.contactList.splice(0, 1); // 移除 LONG_ID
  const conflict = await gone.actions.confirm(ADMIN, (p1.action as { id: string }).id);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.message, '该微信客户已不在你的客户列表里，请重新发起');
  assert.equal(gone.store.getAction('act_1')?.status, 'failed');
  assert.equal(gone.store.getAction('act_1')?.errorCode, 'NOT_CONTACT');
  assert.equal(gone.calls.convert.length, 0);

  // 确认时失去 wecomUserId → failed
  const noWecom = setup();
  noWecom.startTurn();
  const p2 = await noWecom.tool('console_convert_external_contact', { externalUserId: LONG_ID });
  const missing = await noWecom.actions.confirm(
    { ...ADMIN, wecomUserId: undefined },
    (p2.action as { id: string }).id,
  );
  assert.equal(missing.status, 'failed');
  assert.match(missing.message, /未绑定企微身份/);
  assert.equal(noWecom.calls.convert.length, 0);

  // 确认时联系人列表查询失败 → failed
  // 提案时成功、确认时失败的 handler（第一次成功，第二次失败）
  let count = 0;
  const flaky = setup({
    contacts: async () => {
      count += 1;
      if (count === 1) {
        return {
          ok: true,
          items: [{ externalUserId: LONG_ID, name: '张阿姨', remark: '糖友-张阿姨' }],
        };
      }
      return { ok: false, reason: 'API_ERROR' };
    },
  });
  flaky.startTurn();
  const p3 = await flaky.tool('console_convert_external_contact', { externalUserId: LONG_ID });
  const apiFail = await flaky.actions.confirm(ADMIN, (p3.action as { id: string }).id);
  assert.equal(apiFail.ok, false);
  assert.equal(apiFail.status, 'failed');
  assert.match(apiFail.message, /微信客户列表查询失败/);
  assert.equal(flaky.calls.convert.length, 0);

  // 服务异常 → failed 且不泄露异常
  const boom = setup({ convertError: new Error('SECRET_CONVERT_BOOM') });
  boom.startTurn();
  const p4 = await boom.tool('console_convert_external_contact', { externalUserId: LONG_ID });
  const failed = await boom.actions.confirm(ADMIN, (p4.action as { id: string }).id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.message, '操作执行失败，请稍后重试');
  assert.equal(JSON.stringify(failed).includes('SECRET'), false);

  // 并发：第二次确认在第一次 awaiting 联系人列表时看到 executing → not_pending，只执行一次
  let release!: (value: ConsoleAgentExternalContactsResult) => void;
  let calls = 0;
  const slow = setup({
    contacts: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          items: [{ externalUserId: LONG_ID, name: '张阿姨', remark: '糖友-张阿姨' }],
        };
      }
      return new Promise<ConsoleAgentExternalContactsResult>((resolve) => {
        release = resolve;
      });
    },
  });
  slow.startTurn();
  const p5 = await slow.tool('console_convert_external_contact', { externalUserId: LONG_ID });
  const id = (p5.action as { id: string }).id;
  const first = slow.actions.confirm(ADMIN, id);
  const second = await slow.actions.confirm(ADMIN, id);
  assert.equal(second.ok, false);
  assert.equal(second.status, 'not_pending');
  release({
    ok: true,
    items: [{ externalUserId: LONG_ID, name: '张阿姨', remark: '糖友-张阿姨' }],
  });
  const firstResult = await first;
  assert.equal(firstResult.status, 'confirmed');
  assert.equal(slow.calls.convert.length, 1);
});

test('cancel：pending 取消、重复取消 not_pending、过期 expired、跨账号/不存在抛 ACTION_NOT_FOUND', async () => {
  const h = setup();
  h.startTurn();
  const proposed = await h.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  const id = (proposed.action as { id: string }).id;

  const cancelled = await h.actions.cancel(ADMIN, id);
  assert.deepEqual(cancelled, {
    ok: true,
    actionId: id,
    status: 'cancelled',
    message: '已保留，未执行操作',
  });
  assert.equal(h.store.getAction(id)?.status, 'cancelled');
  assert.equal(h.audits.at(-1)?.detail?.outcome, 'cancelled');
  assert.equal(h.calls.remove.length, 0);

  const again = await h.actions.cancel(ADMIN, id);
  assert.equal(again.ok, false);
  assert.equal(again.status, 'not_pending');
  const confirmAfter = await h.actions.confirm(ADMIN, id);
  assert.equal(confirmAfter.status, 'not_pending');
  assert.equal(h.calls.remove.length, 0);

  const expiredSetup = setup();
  expiredSetup.startTurn();
  const p2 = await expiredSetup.tool('console_remove_patient_from_agent', {
    patientId: 'pat_1',
  });
  expiredSetup.advance(TTL + 1);
  const exp = await expiredSetup.actions.cancel(ADMIN, (p2.action as { id: string }).id);
  assert.deepEqual(exp, {
    ok: false,
    actionId: 'act_1',
    status: 'expired',
    message: '操作已过期，请重新发起',
  });
  assert.equal(expiredSetup.store.getAction('act_1')?.status, 'expired');

  await assert.rejects(h.actions.confirm(OTHER, id), /ACTION_NOT_FOUND/);
  await assert.rejects(h.actions.cancel(OTHER, id), /ACTION_NOT_FOUND/);
  await assert.rejects(
    h.actions.confirm({ ...ADMIN, tenantId: 'tn_other' }, id),
    /ACTION_NOT_FOUND/,
  );
  await assert.rejects(h.actions.confirm(ADMIN, 'act_missing'), /ACTION_NOT_FOUND/);
});

test('actionToPendingView 不暴露 payload；通知失败不影响确认结果', async () => {
  const h = setup({ notifyError: new Error('INJECT_FAILED') });
  h.startTurn();
  const proposed = await h.tool('console_convert_external_contact', {
    externalUserId: LONG_ID,
  });
  const record = h.store.getAction((proposed.action as { id: string }).id)!;
  const view = actionToPendingView(record);
  assert.equal('payload' in view, false);
  assert.equal(JSON.stringify(view).includes(LONG_ID), false);
  const confirmed = await h.actions.confirm(ADMIN, record.id);
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.status, 'confirmed');
  assert.ok(h.logs.some((line) => line.includes('注入系统通知失败')));
  assert.equal(h.logs.join('\n').includes('INJECT_FAILED'), false);
});

test('service 暴露 confirmAction/cancelAction；会话适配器 injectContext 调用 agent.inject', async () => {
  const h = setup();
  h.startTurn();
  const proposed = await h.tool('console_remove_patient_from_agent', { patientId: 'pat_1' });
  const id = (proposed.action as { id: string }).id;

  const injected: unknown[] = [];
  const fakeSessions = {
    async ensure(actor: ConsoleAgentActor): Promise<ConsoleAgentSessionRecord> {
      return {
        tenantId: actor.tenantId,
        accountId: actor.accountId,
        sessionId: SESSION,
        workspacePath: '/tmp/w',
        createdAt: 1,
      };
    },
    async reset(actor: ConsoleAgentActor): Promise<ConsoleAgentSessionRecord> {
      return {
        tenantId: actor.tenantId,
        accountId: actor.accountId,
        sessionId: 'sess_reset',
        workspacePath: '/tmp/w2',
        createdAt: 1,
      };
    },
    async runTurn(): Promise<ConsoleAgentTurnOutcome> {
      return { status: 'completed', text: 'ok' };
    },
    async injectContext(_sessionId: string, text: string): Promise<void> {
      injected.push(text);
    },
  };
  const service = new ConsoleAgentService({
    store: h.store,
    sessions: fakeSessions,
    registry: new ConsoleAgentTurnRegistry(),
    turnTimeoutMs: 5_000,
    maxConcurrentTurns: 1,
    historyLimit: 30,
    actionTtlMs: TTL,
    actions: h.actions,
    logger: () => {},
  });
  const historyBefore = await service.history({ actor: ADMIN });
  assert.deepEqual(historyBefore as ConsoleAgentMessage[], []);
  const confirmed = await service.confirmAction({ actor: ADMIN, actionId: id });
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(h.notifications.length, 1);

  // 会话适配器 injectContext：resolveAgent 返回带 inject 的 agent
  const messages: unknown[] = [];
  const adapter = new ConsoleAgentSessionAdapter(
    {
      sessionController: {
        create: async (req) => ({ sessionId: req.sessionId ?? 'sess' }),
        resolveAgent: async () => ({
          agent: {
            whenIdle: async () => {},
            inject: (message: unknown) => {
              messages.push(message);
            },
          },
        }),
        prompt: async () => undefined,
      },
    },
    {
      workspaceRoot: '/tmp/zhiban-admin-inject',
      agentPreset: 'zhiban-admin',
      store: h.store,
    },
  );
  await adapter.injectContext(SESSION, '[系统通知] 测试');
  assert.equal(messages.length, 1);
  const message = messages[0] as { role: string; content: Array<{ type: string; text: string }> };
  assert.equal(message.role, 'user');
  assert.equal(message.content[0]?.type, 'text');
  assert.equal(message.content[0]?.text, '[系统通知] 测试');
});
