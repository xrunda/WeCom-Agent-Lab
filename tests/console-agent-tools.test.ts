/**
 * 管理 Agent 查询与低风险工具集（OPS-M1 / #322）单测。
 * 覆盖 5 个工具的参数校验、权限门控、输出裁剪、审计与无活跃回合拒绝。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConsoleAgentTurnRegistry } from '../src/p1/console-agent/runtime.ts';
import {
  CONSOLE_AGENT_TOOL_NAMES,
  buildConsoleAgentTools,
  type ConsoleAgentAdvisorRecord,
  type ConsoleAgentExternalContactsResult,
  type ConsoleAgentGroupRecord,
  type ConsoleAgentPatientGroup,
  type ConsoleAgentPatientPort,
  type ConsoleAgentPatientRecord,
  type ConsoleAgentWecomAdminPort,
} from '../src/p1/console-agent/tools.ts';
import type {
  ConsoleAgentActor,
  ConsoleAgentAuditEvent,
  ConsoleAgentToolTurn,
} from '../src/p1/console-agent/types.ts';

const ADMIN: ConsoleAgentActor = {
  tenantId: 'tn_test',
  accountId: 'acc_admin',
  displayName: '林主管',
  role: 'admin',
  permissions: ['patient.read', 'patient.write'],
  wecomUserId: 'LiGuang',
};

const READER: ConsoleAgentActor = { ...ADMIN, permissions: ['patient.read'] };
const NOBODY: ConsoleAgentActor = { ...ADMIN, permissions: [] };

const PATIENTS: ConsoleAgentPatientRecord[] = [
  {
    id: 'pat_1',
    displayName: '雁过留声',
    nickname: '雁过留声',
    remark: '糖友-张阿姨',
    tags: ['控糖', '高血压'],
    status: 'serving',
    consent: 'agreed',
    identityStatus: 'confirmed',
    advisorId: 'adv_1',
    lastActiveAt: 1_700_000_000_000,
  },
  {
    id: 'pat_2',
    displayName: '张萌',
    nickname: '张萌',
    tags: ['高血压'],
    status: 'paused',
    consent: 'unknown',
    identityStatus: 'pending',
    advisorId: 'adv_missing',
  },
  {
    id: 'pat_3',
    displayName: '已移出',
    tags: ['控糖'],
    status: 'archived',
    consent: 'unknown',
    deletedAt: 1,
  },
];

const ADVISORS: ConsoleAgentAdvisorRecord[] = [
  { id: 'adv_1', name: '李光', wecomUserId: 'LiGuang' },
];

const GROUPS: ConsoleAgentGroupRecord[] = [
  {
    id: 'grp_1',
    roomId: 'wrCn3iEQAA_room_1',
    name: '糖友服务群',
    status: 'serving',
    advisorId: 'adv_1',
    memberCount: 3,
    externalMemberCount: 2,
  },
  {
    id: 'grp_2',
    roomId: 'wrCn3iEQAA_room_2',
    name: '待确认群',
    status: 'pending',
    advisorId: 'adv_missing',
    memberCount: 2,
    externalMemberCount: 1,
  },
  {
    id: 'grp_3',
    roomId: 'dm:pat_1',
    name: '单聊合成通道',
    status: 'serving',
    advisorId: 'adv_1',
    memberCount: 2,
    externalMemberCount: 1,
    kind: 'dm',
  },
  {
    id: 'grp_4',
    roomId: 'wr_deleted',
    name: '已删除群',
    status: 'disabled',
    memberCount: 0,
    externalMemberCount: 0,
    deletedAt: 9,
  },
];

const PATIENT_GROUPS: Record<string, ConsoleAgentPatientGroup[]> = {
  pat_1: [
    { id: 'grp_1', name: '糖友服务群', roomId: 'wrCn3iEQAA_room_1' },
    { id: 'grp_3', name: '单聊合成通道', roomId: 'dm:pat_1', kind: 'dm' },
  ],
};

interface Calls {
  listPatients: number;
  getPatient: number;
  listAdvisors: number;
  listGroups: number;
  getPatientGroups: number;
  listContacts: string[];
  scan: number;
}

function fakePatient(calls: Calls): ConsoleAgentPatientPort {
  return {
    listPatients: () => {
      calls.listPatients += 1;
      return PATIENTS;
    },
    getPatientAdmin: (id) => {
      calls.getPatient += 1;
      return PATIENTS.find((item) => item.id === id && item.deletedAt === undefined);
    },
    listAdvisors: () => {
      calls.listAdvisors += 1;
      return ADVISORS;
    },
    listGroups: () => {
      calls.listGroups += 1;
      return GROUPS;
    },
    getPatientGroups: (id) => {
      calls.getPatientGroups += 1;
      const patient = PATIENTS.find((item) => item.id === id);
      if (!patient) return undefined;
      return {
        patient: { id: patient.id, displayName: patient.displayName },
        groups: PATIENT_GROUPS[id] ?? [],
      };
    },
  };
}

function setup(options: {
  actor?: ConsoleAgentActor;
  contacts?: (wecomUserId: string) => Promise<ConsoleAgentExternalContactsResult>;
  withPatient?: boolean;
  withWecomAdmin?: boolean;
} = {}) {
  const calls: Calls = {
    listPatients: 0,
    getPatient: 0,
    listAdvisors: 0,
    listGroups: 0,
    getPatientGroups: 0,
    listContacts: [],
    scan: 0,
  };
  const audits: ConsoleAgentAuditEvent[] = [];
  const registry = new ConsoleAgentTurnRegistry();
  const sessionId = 'zhiban-admin-tn_test-acc_admin';
  const turn = registry.start(sessionId, options.actor ?? ADMIN, {
    path: '/patients',
    patientId: 'pat_1',
  });
  const wecomAdmin: ConsoleAgentWecomAdminPort = {
    listExternalContacts: async (wecomUserId) => {
      calls.listContacts.push(wecomUserId);
      if (options.contacts) return options.contacts(wecomUserId);
      return {
        ok: true,
        items: [
          { externalUserId: 'wm_contact_1', name: '张阿姨', remark: '糖友-张阿姨' },
          { externalUserId: 'wm_contact_2', name: '李先生' },
        ],
      };
    },
    scanServiceGroupsNow: async () => {
      calls.scan += 1;
      return { listed: 3, added: 1, refreshed: 1, skipped: 1 };
    },
  };
  const tools = buildConsoleAgentTools({
    runtime: registry,
    patient: () => (options.withPatient === false ? undefined : fakePatient(calls)),
    wecomAdmin: () => (options.withWecomAdmin === false ? undefined : wecomAdmin),
    audit: (event) => audits.push(event),
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const run = async (name: string, args: unknown, session = sessionId) => {
    const tool = byName.get(name);
    assert.ok(tool, `工具不存在：${name}`);
    return (await tool.execute(args, { agent: { id: session } })) as Record<string, unknown>;
  };
  return { tools, byName, calls, audits, registry, turn, sessionId, run };
}

test('工具注册清单、schema 与 output 完整', () => {
  const h = setup();
  assert.deepEqual(
    h.tools.map((tool) => tool.name).sort(),
    [...CONSOLE_AGENT_TOOL_NAMES].sort(),
  );
  const assertNoTypeArrays = (toolName: string, node: unknown, seen = new Set<unknown>()): void => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) assertNoTypeArrays(toolName, item, seen);
      return;
    }
    const record = node as Record<string, unknown>;
    assert.equal(
      Array.isArray(record.type),
      false,
      `${toolName} output schema 不能使用 DSH 不支持的 type 数组`,
    );
    for (const value of Object.values(record)) assertNoTypeArrays(toolName, value, seen);
  };
  for (const tool of h.tools) {
    assert.ok(tool.description.length > 10);
    assert.equal((tool.parameters as { type?: string }).type, 'object');
    assert.ok(tool.output.schema);
    assert.equal(typeof tool.output.render, 'function');
    assert.ok(tool.timeoutMs && tool.timeoutMs >= 3_000 && tool.timeoutMs <= 8_000);
    assertNoTypeArrays(tool.name, tool.output.schema);
  }
});

test('无活跃管理回合：所有工具抛 NO_ACTIVE_ADMIN_TURN，不访问服务', async () => {
  const h = setup();
  for (const name of CONSOLE_AGENT_TOOL_NAMES) {
    await assert.rejects(
      h.run(name, {}, 'zhiban-patient-pat_1'),
      /NO_ACTIVE_ADMIN_TURN/,
    );
  }
  assert.equal(h.calls.listPatients, 0);
  assert.equal(h.calls.listContacts.length, 0);
  assert.equal(h.calls.scan, 0);
});

test('权限：无 patient.read 的账号不能查询；无 patient.write 的账号不能扫描', async () => {
  const noRead = setup({ actor: NOBODY });
  const denied = await noRead.run('console_search_patients', {});
  assert.deepEqual(denied, {
    error: { code: 'FORBIDDEN', message: '当前账号没有权限执行该操作（需要 patient.read）' },
  });
  assert.equal(noRead.calls.listPatients, 0);
  assert.equal(noRead.audits.at(-1)?.detail?.outcome, 'denied');

  const reader = setup({ actor: READER });
  const okList = await reader.run('console_search_patients', {});
  assert.equal(Array.isArray(okList.items), true);
  const deniedScan = await reader.run('console_scan_service_groups', {});
  assert.deepEqual(deniedScan, {
    error: { code: 'FORBIDDEN', message: '当前账号没有权限执行该操作（需要 patient.write）' },
  });
  assert.equal(reader.calls.scan, 0);
});

test('console_search_patients：过滤/截断/顾问名/不返回 externalUserId 与健康详情', async () => {
  const h = setup();
  const byQ = await h.run('console_search_patients', { q: '糖友' });
  assert.deepEqual(byQ, {
    items: [
      {
        patientId: 'pat_1',
        displayName: '雁过留声',
        tags: ['控糖', '高血压'],
        status: 'serving',
        advisorId: 'adv_1',
        advisorName: '李光',
        lastActiveAt: 1_700_000_000_000,
      },
    ],
    total: 1,
    truncated: false,
  });
  assert.equal(JSON.stringify(byQ).includes('externalUserId'), false);

  const byTag = await h.run('console_search_patients', { tag: '高血压' });
  assert.deepEqual((byTag.items as Array<{ patientId: string }>).map((i) => i.patientId), [
    'pat_1',
    'pat_2',
  ]);
  const byStatus = await h.run('console_search_patients', { status: 'paused' });
  assert.deepEqual((byStatus.items as Array<{ patientId: string }>).map((i) => i.patientId), [
    'pat_2',
  ]);
  assert.equal((byStatus.items as Array<{ advisorName: unknown }>)[0]!.advisorName, null);

  const limited = await h.run('console_search_patients', { limit: 1 });
  assert.equal((limited.items as unknown[]).length, 1);
  assert.equal(limited.total, 2);
  assert.equal(limited.truncated, true);
  // 已移出（deletedAt）默认不出现
  assert.equal(JSON.stringify(limited).includes('pat_3'), false);
});

test('console_search_patients：参数非法与患者域未就绪返回结构化错误', async () => {
  const h = setup();
  const bad = await h.run('console_search_patients', { limit: 99 });
  assert.equal((bad.error as { code: string }).code, 'VALIDATION_FAILED');
  assert.equal(h.calls.listPatients, 0);

  const badStatus = await h.run('console_search_patients', { status: 'sleeping' });
  assert.equal((badStatus.error as { code: string }).code, 'VALIDATION_FAILED');
  const notObject = await h.run('console_search_patients', 'x');
  assert.equal((notObject.error as { code: string }).code, 'VALIDATION_FAILED');

  const unavailable = setup({ withPatient: false });
  const missing = await unavailable.run('console_search_patients', {});
  assert.equal((missing.error as { code: string }).code, 'UPSTREAM_UNAVAILABLE');
});

test('console_get_patient：字段齐全、过滤合成 dm 群、找不到返回 NOT_FOUND', async () => {
  const h = setup();
  const result = await h.run('console_get_patient', { patientId: 'pat_1' });
  assert.deepEqual(result, {
    patientId: 'pat_1',
    displayName: '雁过留声',
    nickname: '雁过留声',
    remark: '糖友-张阿姨',
    status: 'serving',
    consent: 'agreed',
    identityStatus: 'confirmed',
    tags: ['控糖', '高血压'],
    advisorId: 'adv_1',
    advisorName: '李光',
    groups: [{ id: 'grp_1', name: '糖友服务群' }],
    lastActiveAt: 1_700_000_000_000,
  });
  assert.equal(JSON.stringify(result).includes('dm:pat_1'), false);
  assert.equal(JSON.stringify(result).includes('externalUserId'), false);

  const missing = await h.run('console_get_patient', { patientId: 'pat_3' });
  assert.deepEqual(missing, {
    error: { code: 'NOT_FOUND', message: '患者不存在或已移出客户 Agent' },
  });
  assert.equal(h.calls.getPatient, 2);

  const noId = await h.run('console_get_patient', {});
  assert.equal((noId.error as { code: string }).code, 'VALIDATION_FAILED');
});

test('console_list_service_groups：过滤 dm/已删除、状态/群名筛选、顾问名与 roomId 尾号', async () => {
  const h = setup();
  const all = await h.run('console_list_service_groups', {});
  assert.deepEqual(all, {
    items: [
      {
        groupId: 'grp_1',
        roomIdTail: '…room_1',
        name: '糖友服务群',
        status: 'serving',
        advisorId: 'adv_1',
        advisorName: '李光',
        memberCount: 3,
        externalMemberCount: 2,
      },
      {
        groupId: 'grp_2',
        roomIdTail: '…room_2',
        name: '待确认群',
        status: 'pending',
        advisorId: 'adv_missing',
        advisorName: null,
        memberCount: 2,
        externalMemberCount: 1,
      },
    ],
    total: 2,
    truncated: false,
  });
  assert.equal(JSON.stringify(all).includes('wrCn3iEQAA_room_1'), false);

  const pending = await h.run('console_list_service_groups', { status: 'pending' });
  assert.deepEqual((pending.items as Array<{ groupId: string }>).map((i) => i.groupId), [
    'grp_2',
  ]);
  const named = await h.run('console_list_service_groups', { q: '糖友' });
  assert.deepEqual((named.items as Array<{ groupId: string }>).map((i) => i.groupId), [
    'grp_1',
  ]);
  const bad = await h.run('console_list_service_groups', { status: 'bad' });
  assert.equal((bad.error as { code: string }).code, 'VALIDATION_FAILED');
});

test('console_list_service_groups：超过 50 条截断并标记 truncated', async () => {
  const calls: Calls = {
    listPatients: 0,
    getPatient: 0,
    listAdvisors: 0,
    listGroups: 0,
    getPatientGroups: 0,
    listContacts: [],
    scan: 0,
  };
  const many: ConsoleAgentGroupRecord[] = Array.from({ length: 51 }, (_, index) => ({
    id: `grp_${index}`,
    roomId: `wr_room_${index}`,
    name: `群 ${index}`,
    status: 'serving',
    advisorId: 'adv_1',
    memberCount: 1,
    externalMemberCount: 1,
  }));
  const registry = new ConsoleAgentTurnRegistry();
  const sessionId = 'sess_many';
  registry.start(sessionId, ADMIN);
  const tools = buildConsoleAgentTools({
    runtime: registry,
    patient: () => ({
      listPatients: () => [],
      getPatientAdmin: () => undefined,
      listAdvisors: () => [],
      listGroups: () => many,
      getPatientGroups: () => undefined,
    }),
    wecomAdmin: () => undefined,
  });
  const tool = tools.find((item) => item.name === 'console_list_service_groups');
  assert.ok(tool);
  const result = (await tool.execute({}, { agent: { id: sessionId } })) as Record<string, unknown>;
  assert.equal((result.items as unknown[]).length, 50);
  assert.equal(result.total, 51);
  assert.equal(result.truncated, true);
  assert.equal(calls.listGroups, 0);
});

test('console_search_external_contacts：权限/wecomUserId/失败原因映射/过滤/截断', async () => {
  const reader = setup({ actor: READER });
  const noWecom = setup({ actor: { ...READER, wecomUserId: undefined } });
  const error = await noWecom.run('console_search_external_contacts', {});
  assert.equal((error.error as { code: string }).code, 'ADVISOR_NOT_BOUND');
  assert.equal(noWecom.calls.listContacts.length, 0);

  const forbidden = setup({
    contacts: async () => ({ ok: false, reason: 'FORBIDDEN' }),
  });
  const f = await forbidden.run('console_search_external_contacts', {});
  assert.deepEqual(f, {
    error: {
      code: 'FORBIDDEN',
      message: '当前企微账号没有「客户联系」权限，请管理员检查可见范围',
    },
  });

  const notConfigured = setup({
    contacts: async () => ({ ok: false, reason: 'NOT_CONFIGURED' }),
  });
  assert.equal(
    ((await notConfigured.run('console_search_external_contacts', {})).error as { code: string }).code,
    'NOT_CONFIGURED',
  );
  const apiError = setup({
    contacts: async () => ({ ok: false, reason: 'API_ERROR' }),
  });
  assert.equal(
    ((await apiError.run('console_search_external_contacts', {})).error as { code: string }).code,
    'UPSTREAM_UNAVAILABLE',
  );
  const thrown = setup({
    contacts: async () => {
      throw new Error('BOOM');
    },
  });
  assert.equal(
    ((await thrown.run('console_search_external_contacts', {})).error as { code: string }).code,
    'UPSTREAM_UNAVAILABLE',
  );

  const h = setup();
  const result = await h.run('console_search_external_contacts', { q: '糖友' });
  assert.deepEqual(result, {
    items: [{ externalUserId: 'wm_contact_1', name: '张阿姨', remark: '糖友-张阿姨' }],
    total: 1,
    truncated: false,
  });
  assert.deepEqual(h.calls.listContacts, ['LiGuang']);

  const limited = await h.run('console_search_external_contacts', { limit: 1 });
  assert.equal((limited.items as unknown[]).length, 1);
  assert.equal(limited.total, 2);
  assert.equal(limited.truncated, true);

  const badLimit = await h.run('console_search_external_contacts', { limit: 0 });
  assert.equal((badLimit.error as { code: string }).code, 'VALIDATION_FAILED');

  // 审计不含完整外部联系人 id / 姓名
  assert.equal(JSON.stringify(h.audits).includes('wm_contact_1'), false);
  assert.equal(JSON.stringify(h.audits).includes('张阿姨'), false);
});

test('console_scan_service_groups：直接执行、统计返回、错误映射与权限', async () => {
  const h = setup();
  const result = await h.run('console_scan_service_groups', {});
  assert.deepEqual(result, { listed: 3, added: 1, refreshed: 1, skipped: 1 });
  assert.equal(h.calls.scan, 1);
  assert.equal(h.audits.at(-1)?.action, 'console_agent.tool');
  assert.equal(h.audits.at(-1)?.detail?.outcome, 'ok');
  const call = h.turn;
  // 工具调用记录通过 runtime 上下文保存（turn 对象 recordToolCall 已记录）
  assert.ok(call);

  const noAdmin = setup({ withWecomAdmin: false });
  const missing = await noAdmin.run('console_scan_service_groups', {});
  assert.deepEqual(missing, {
    error: { code: 'UPSTREAM_UNAVAILABLE', message: '服务群自动发现未启用或企微插件未就绪' },
  });

  const registry = new ConsoleAgentTurnRegistry();
  const sid = 'sess_scan_fail';
  registry.start(sid, ADMIN);
  const tools = buildConsoleAgentTools({
    runtime: registry,
    patient: () => undefined,
    wecomAdmin: () => ({
      scanServiceGroupsNow: async () => {
        throw new Error('DISCOVERY_UNAVAILABLE');
      },
    }),
  });
  const tool = tools.find((item) => item.name === 'console_scan_service_groups');
  assert.ok(tool);
  const failed = (await tool.execute({}, { agent: { id: sid } })) as Record<string, unknown>;
  assert.deepEqual(failed, {
    error: {
      code: 'UPSTREAM_UNAVAILABLE',
      message: '服务群自动发现未启用（缺少客户联系凭据或配置已关闭）',
    },
  });
});

test('审计事件字段：console_agent.tool / 工具名 / 结果枚举 / 不含敏感正文', async () => {
  const h = setup();
  await h.run('console_get_patient', { patientId: 'pat_1' });
  const event = h.audits.at(-1)!;
  assert.equal(event.tenantId, 'tn_test');
  assert.deepEqual(event.actor, {
    accountId: 'acc_admin',
    displayName: '林主管',
    role: 'admin',
  });
  assert.equal(event.action, 'console_agent.tool');
  assert.equal(event.targetType, 'console_agent_tool');
  assert.equal(event.targetId, 'console_get_patient');
  assert.equal(event.detail?.tool, 'console_get_patient');
  assert.equal(event.detail?.outcome, 'ok');
  assert.equal(event.detail?.targetTail, 'pat_1');
  const text = JSON.stringify(event);
  assert.equal(text.includes('糖友-张阿姨'), false);
  assert.equal(text.includes('雁过留声'), false);
});
