/**
 * 管理 Agent 最小试点集成测试（OPS-M1 / #326）。
 *
 * 使用假 DSH 会话控制器（模拟 assistant/message 与工具调用）+ 假患者域 /
 * 企微管理端口 + 真实 zhiban-console-agent 插件（核心、工具、action manager、
 * 领域存储与审计端口接线）。不连接真实企微/线上，不影响既有测试夹具。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  apply,
  type DshConsoleAgentContext,
} from '../plugins/zhiban-console-agent/index.ts';
import type { ConsoleAgentPatientActionPort } from '../src/p1/console-agent/actions.ts';
import type {
  ConsoleAgentExternalContact,
  ConsoleAgentExternalContactsResult,
  ConsoleAgentPatientRecord,
  ConsoleAgentWecomAdminPort,
} from '../src/p1/console-agent/tools.ts';
import type {
  ConsoleAgentActor,
  ConsoleAgentApi,
  ConsoleAgentAuditEvent,
  ConsoleAgentAuditSink,
} from '../src/p1/console-agent/types.ts';

const LONG_EXTERNAL_ID = 'wm_long_external_id_123456';
const ADMIN: ConsoleAgentActor = {
  tenantId: 'tn_test',
  accountId: 'acc_admin_1',
  displayName: '林主管',
  role: 'admin',
  permissions: ['patient.read', 'patient.write'],
  wecomUserId: 'LiGuang',
};
const VIEWER: ConsoleAgentActor = {
  tenantId: 'tn_test',
  accountId: 'acc_viewer_1',
  displayName: '只读小王',
  role: 'viewer',
  permissions: ['patient.read'],
  wecomUserId: 'LiGuang',
};

class FakeTable {
  readonly map = new Map<string, unknown>();

  entries(): IterableIterator<[string, unknown]> {
    return this.map.entries();
  }

  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
}

class FakeDomain {
  readonly tables = new Map<string, FakeTable>();
  closed = false;

  table(name: string): FakeTable {
    let found = this.tables.get(name);
    if (!found) {
      found = new FakeTable();
      this.tables.set(name, found);
    }
    return found;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

interface RegisteredToolLike {
  name: string;
  execute(args: unknown, exec: { agent: { id: string } }): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function promptText(request: { content: Array<{ type: 'text'; text: string }> }): string {
  return request.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

function injectedText(message: unknown): string {
  if (!isRecord(message) || !Array.isArray(message.content)) return '';
  return message.content
    .filter(
      (part): part is { type: 'text'; text: string } =>
        isRecord(part) && part.type === 'text' && typeof part.text === 'string',
    )
    .map((part) => part.text)
    .join('\n');
}

async function createHarness() {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'zhiban-console-agent-it-'));
  const domain = new FakeDomain();
  const provided = new Map<string, unknown>();
  const listeners: Array<(...args: unknown[]) => void> = [];
  const created: Array<{ sessionId?: string; cwd: string; agentPreset?: string }> = [];
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const injected: Array<{ sessionId: string; text: string }> = [];
  const logs: string[] = [];
  const audits: ConsoleAgentAuditEvent[] = [];
  const tools: RegisteredToolLike[] = [];
  const agentSessions = new Set<string>();
  const turnBySession = new Map<string, number>();
  const toolResults: unknown[] = [];
  const cleanups: Array<() => void | Promise<void>> = [];
  const effects: Array<Promise<void>> = [];

  const patients: ConsoleAgentPatientRecord[] = [
    {
      id: 'pat_1',
      displayName: '雁过留声',
      nickname: '雁过留声',
      remark: '糖友-张阿姨',
      tags: ['控糖'],
      status: 'serving',
      consent: 'agreed',
      identityStatus: 'confirmed',
      advisorId: 'adv_1',
      lastActiveAt: 1_700_000_000_000,
    },
  ];
  const advisors = [
    { id: 'adv_1', name: '李光', wecomUserId: 'LiGuang', status: 'active' },
  ];
  const contacts: ConsoleAgentExternalContact[] = [
    {
      externalUserId: LONG_EXTERNAL_ID,
      name: '张阿姨',
      remark: '糖友-张阿姨',
      avatar: 'https://avatar.test/a.png',
    },
    { externalUserId: 'wm_plain_02', name: '李先生' },
  ];
  const calls = {
    remove: [] as string[],
    convert: [] as Array<Record<string, unknown>>,
    listContacts: [] as string[],
    scan: 0,
  };

  const patientPort: ConsoleAgentPatientActionPort = {
    listPatients: () =>
      patients.map((item) => ({
        ...item,
        ...(item.tags ? { tags: [...item.tags] } : {}),
      })),
    getPatientAdmin: (id) => {
      const found = patients.find((item) => item.id === id);
      return found ? { ...found } : undefined;
    },
    listAdvisors: () => advisors.map((item) => ({ ...item })),
    listGroups: () => [
      {
        id: 'grp_1',
        roomId: 'wr_demo_room_1',
        name: '糖友服务群',
        status: 'serving',
        advisorId: 'adv_1',
        memberCount: 3,
        externalMemberCount: 2,
      },
    ],
    getPatientGroups: (patientId) =>
      patientId === 'pat_1'
        ? { patient: { id: 'pat_1', displayName: '雁过留声' }, groups: [] }
        : undefined,
    removePatientFromAgent: (patientId) => {
      calls.remove.push(patientId);
      const found = patients.find((item) => item.id === patientId);
      if (!found) throw new Error('PATIENT_NOT_FOUND');
      found.deletedAt = 1_700_000_999_000;
      found.status = 'archived';
      return { ...found };
    },
    convertExternalContact: (input) => {
      calls.convert.push(input as unknown as Record<string, unknown>);
      const createdPatient: ConsoleAgentPatientRecord = {
        id: `pat_new_${calls.convert.length}`,
        displayName: input.remark || input.nickname || '新客户',
        tags: [],
        status: 'serving',
        advisorId: input.advisorId,
      };
      patients.push(createdPatient);
      return { patient: { ...createdPatient }, created: true };
    },
  };

  const wecomAdminPort: ConsoleAgentWecomAdminPort = {
    listExternalContacts: async (
      wecomUserId: string,
    ): Promise<ConsoleAgentExternalContactsResult> => {
      calls.listContacts.push(wecomUserId);
      return { ok: true, items: contacts.map((item) => ({ ...item })) };
    },
    scanServiceGroupsNow: async () => {
      calls.scan += 1;
      return { listed: 4, added: 1, refreshed: 2, skipped: 1 };
    },
  };

  const auditSink: ConsoleAgentAuditSink = {
    append(event) {
      audits.push(structuredClone(event));
    },
  };

  provided.set('zhibanPatient', patientPort);
  provided.set('zhibanWecomAdmin', wecomAdminPort);
  provided.set('zhibanConsoleAudit', auditSink);

  const toolsByName = new Map<string, RegisteredToolLike>();
  const runTool = async (
    name: string,
    args: unknown,
    sessionId: string,
  ): Promise<unknown> => {
    const tool = toolsByName.get(name);
    assert.ok(tool, `工具未注册：${name}`);
    const result = await tool.execute(args, { agent: { id: sessionId } });
    toolResults.push(result);
    return result;
  };

  const dispatch = (sessionId: string, event: unknown): void => {
    for (const listener of listeners) {
      listener({ header: { id: sessionId } }, event);
    }
  };

  const defaultPrompt = async (sessionId: string, text: string): Promise<string> => {
    if (text.includes('移出') && text.includes('雁过留声')) {
      const result = await runTool(
        'console_remove_patient_from_agent',
        { patientId: 'pat_1' },
        sessionId,
      );
      return isRecord(result) && isRecord(result.error)
        ? `无法移出：${String(result.error.message)}`
        : '已生成待确认操作，请在界面确认后执行。';
    }
    if (text.includes('设为客户') && text.includes('张阿姨')) {
      const result = await runTool(
        'console_convert_external_contact',
        { externalUserId: LONG_EXTERNAL_ID },
        sessionId,
      );
      return isRecord(result) && isRecord(result.error)
        ? `无法设为客户：${String(result.error.message)}`
        : '已生成待确认操作，请在界面确认后执行。';
    }
    if (text.includes('查一下') || text.includes('查询患者')) {
      await runTool('console_search_patients', { q: '雁过留声' }, sessionId);
      return '查到 1 位患者：雁过留声。';
    }
    if (text.includes('扫描')) {
      await runTool('console_scan_service_groups', {}, sessionId);
      return '已触发客户群扫描。';
    }
    return '好的，请告诉我需要查询或办理什么。';
  };

  const ctx = {
    logger: {
      info: (line: string) => logs.push(line),
      warn: () => {},
      error: () => {},
    },
    effect(
      fn: () => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>,
    ) {
      const promise = Promise.resolve(fn()).then((value) => {
        if (typeof value === 'function') cleanups.push(value);
      });
      effects.push(promise);
      return promise;
    },
    emit: () => {},
    provide(name: string, value: unknown) {
      provided.set(name, value);
    },
    get<T = unknown>(name: string): T | undefined {
      return provided.get(name) as T | undefined;
    },
    on(_event: string, handler: (...args: unknown[]) => void) {
      listeners.push(handler);
      return undefined;
    },
    storageDomain: {
      async open() {
        return domain;
      },
    },
    tools: {
      register: (definition: unknown) => {
        const tool = definition as RegisteredToolLike;
        tools.push(tool);
        toolsByName.set(tool.name, tool);
      },
    },
    sessionController: {
      async create(request: { sessionId?: string; cwd: string; agentPreset?: string }) {
        created.push(request);
        const sessionId = request.sessionId ?? `sess_generated_${created.length}`;
        agentSessions.add(sessionId);
        return { sessionId };
      },
      async resolveAgent(sessionId: string) {
        if (!agentSessions.has(sessionId)) return { error: 'NOT_FOUND' };
        return {
          agent: {
            async whenIdle() {},
            inject(message: unknown) {
              injected.push({ sessionId, text: injectedText(message) });
            },
          },
        };
      },
      async prompt(
        request: { sessionId: string; content: Array<{ type: 'text'; text: string }> },
        signal: AbortSignal,
      ) {
        const text = promptText(request);
        prompts.push({ sessionId: request.sessionId, text });
        const reply = await defaultPrompt(request.sessionId, text);
        if (signal.aborted) return undefined;
        const turn = (turnBySession.get(request.sessionId) ?? 0) + 1;
        turnBySession.set(request.sessionId, turn);
        dispatch(request.sessionId, { type: 'turn/start', data: { turn } });
        dispatch(request.sessionId, {
          type: 'assistant/message',
          data: {
            turn,
            message: { content: [{ type: 'text', text: reply }] },
          },
        });
        dispatch(request.sessionId, {
          type: 'turn/end',
          data: { turn, reason: { kind: 'completed' } },
        });
        return undefined;
      },
    },
  } as unknown as DshConsoleAgentContext;

  apply(ctx, {
    tenantId: 'tn_test',
    workspaceRoot,
    agentPreset: 'zhiban-admin',
    turnTimeoutMs: 5_000,
    maxConcurrentTurns: 2,
    historyLimit: 20,
    actionTtlMs: 600_000,
  });
  await Promise.all(effects);
  const api = provided.get('zhibanConsoleAgent') as ConsoleAgentApi;
  assert.ok(api, 'zhibanConsoleAgent 未提供');

  return {
    api,
    workspaceRoot,
    domain,
    provided,
    created,
    prompts,
    injected,
    logs,
    audits,
    tools,
    toolResults,
    patients,
    calls,
    cleanup: async () => {
      for (const cleanup of cleanups) await cleanup();
      await rm(workspaceRoot, { recursive: true, force: true });
    },
  };
}

test('插件集成：移出客户只生成待确认操作；确认后才执行一次并写审计/通知', async () => {
  const h = await createHarness();
  try {
    const result = await h.api.sendMessage({
      actor: ADMIN,
      text: '把雁过留声移出客户 Agent',
      pageContext: { path: '/patients', patientId: 'pat_1', patientName: '雁过留声' },
    });
    assert.equal(result.status, 'completed');
    assert.match(result.reply ?? '', /待确认/);
    assert.equal(result.pendingActions.length, 1);
    const action = result.pendingActions[0]!;
    assert.equal(action.kind, 'remove_patient_from_agent');
    assert.equal(action.title, '把「雁过留声」移出客户 Agent');
    assert.deepEqual(action.target, { patientId: 'pat_1', patientName: '雁过留声' });
    assert.equal('payload' in action, false);
    assert.deepEqual(h.calls.remove, [], '确认前不得调用移出写服务');
    assert.equal(h.created[0]?.agentPreset, 'zhiban-admin');
    const ags = await readFile(join(h.workspaceRoot, 'tn_test', 'acc_admin_1', 'AGENTS.md'), 'utf8');
    assert.match(ags, /知伴健康控制台运营助手/);

    const toolAudit = h.audits.find(
      (event) =>
        event.action === 'console_agent.tool' &&
        event.targetId === 'console_remove_patient_from_agent',
    );
    assert.ok(toolAudit);
    assert.equal(toolAudit.detail?.outcome, 'ok');
    assert.equal(toolAudit.detail?.targetTail, 'pat_1');

    const confirmed = await h.api.confirmAction!({ actor: ADMIN, actionId: action.id });
    assert.deepEqual(confirmed, {
      ok: true,
      actionId: action.id,
      status: 'confirmed',
      message: '已从客户 Agent 移除「雁过留声」，历史记录保留',
    });
    assert.deepEqual(h.calls.remove, ['pat_1']);
    assert.equal(h.patients[0]?.deletedAt !== undefined, true);
    assert.equal(h.patients[0]?.status, 'archived');

    const actionAudits = h.audits.filter((event) => event.action === 'console_agent.action');
    assert.equal(actionAudits.length, 1);
    assert.equal(actionAudits[0]?.targetId, action.id);
    assert.equal(actionAudits[0]?.detail?.outcome, 'confirmed');
    assert.equal(JSON.stringify(h.audits).includes('雁过留声'), false, '审计不能落患者姓名');
    assert.equal(h.injected.length, 1);
    assert.match(
      h.injected[0]!.text,
      /\[系统通知\] 用户已确认并执行：remove_patient_from_agent；结果：成功/,
    );

    const again = await h.api.confirmAction!({ actor: ADMIN, actionId: action.id });
    assert.equal(again.ok, false);
    assert.equal(again.status, 'not_pending');
    assert.deepEqual(h.calls.remove, ['pat_1'], '重复确认不得重复执行');

    const history = await h.api.history({ actor: ADMIN, limit: 10 });
    assert.deepEqual(
      history.map((item) => item.role),
      ['user', 'assistant'],
    );
    assert.equal(history[0]?.text, '把雁过留声移出客户 Agent');
    assert.equal(h.logs.join('\n').includes('雁过留声'), false, '日志不能落患者姓名');
  } finally {
    await h.cleanup();
  }
});

test('插件集成：设为客户提案不外泄完整 externalUserId；确认后只建档一次', async () => {
  const h = await createHarness();
  try {
    const result = await h.api.sendMessage({
      actor: ADMIN,
      text: '把微信客户张阿姨设为客户',
    });
    assert.equal(result.status, 'completed');
    const action = result.pendingActions[0];
    assert.ok(action);
    assert.equal(action.kind, 'convert_external_contact');
    assert.equal(action.title, '把「糖友-张阿姨」设为客户');
    assert.deepEqual(action.target, {
      externalUserIdTail: '…123456',
      contactName: '糖友-张阿姨',
      remark: '糖友-张阿姨',
    });
    assert.equal(JSON.stringify(result).includes(LONG_EXTERNAL_ID), false);
    assert.deepEqual(h.calls.convert, [], '确认前不得调用建档写服务');

    const toolAudit = h.audits.find(
      (event) =>
        event.action === 'console_agent.tool' &&
        event.targetId === 'console_convert_external_contact',
    );
    assert.ok(toolAudit);
    assert.equal(toolAudit.detail?.outcome, 'ok');
    assert.equal(toolAudit.detail?.targetTail, '…123456');

    const confirmed = await h.api.confirmAction!({ actor: ADMIN, actionId: action.id });
    assert.deepEqual(confirmed, {
      ok: true,
      actionId: action.id,
      status: 'confirmed',
      message: '已设为客户「糖友-张阿姨」',
    });
    assert.equal(h.calls.convert.length, 1);
    assert.deepEqual(h.calls.convert[0], {
      externalUserId: LONG_EXTERNAL_ID,
      advisorId: 'adv_1',
      nickname: '张阿姨',
      remark: '糖友-张阿姨',
      avatar: 'https://avatar.test/a.png',
    });
    const added = h.patients.find((item) => item.id === 'pat_new_1');
    assert.ok(added);
    assert.equal(added.displayName, '糖友-张阿姨');

    const again = await h.api.confirmAction!({ actor: ADMIN, actionId: action.id });
    assert.equal(again.status, 'not_pending');
    assert.equal(h.calls.convert.length, 1);
    assert.equal(JSON.stringify(h.audits).includes(LONG_EXTERNAL_ID), false);
    assert.equal(JSON.stringify(h.audits).includes('张阿姨'), false);
    assert.equal(h.logs.join('\n').includes(LONG_EXTERNAL_ID), false);
    assert.equal(h.logs.join('\n').includes('张阿姨'), false);
  } finally {
    await h.cleanup();
  }
});

test('插件集成：viewer 写工具被拒、确认被拒；审计记 denied 且无写操作', async () => {
  const h = await createHarness();
  try {
    const denied = await h.api.sendMessage({
      actor: VIEWER,
      text: '把雁过留声移出客户 Agent',
    });
    assert.equal(denied.pendingActions.length, 0);
    assert.deepEqual(h.calls.remove, []);
    assert.equal(h.toolResults.length, 1);
    assert.deepEqual(h.toolResults[0], {
      error: {
        code: 'FORBIDDEN',
        message: '当前账号没有权限执行该操作（需要 patient.write）',
      },
    });
    const deniedToolAudit = h.audits.find(
      (event) =>
        event.action === 'console_agent.tool' &&
        event.targetId === 'console_remove_patient_from_agent',
    );
    assert.ok(deniedToolAudit);
    assert.equal(deniedToolAudit.detail?.outcome, 'denied');
    assert.equal(deniedToolAudit.actor.accountId, VIEWER.accountId);

    // 管理员创建待确认操作；同账号无 patient.write 时确认被拒且保持 pending
    const adminResult = await h.api.sendMessage({
      actor: ADMIN,
      text: '把雁过留声移出客户 Agent',
    });
    const actionId = adminResult.pendingActions[0]!.id;
    const demoted: ConsoleAgentActor = {
      ...ADMIN,
      role: 'viewer',
      permissions: ['patient.read'],
    };
    const deniedConfirm = await h.api.confirmAction!({ actor: demoted, actionId });
    assert.deepEqual(deniedConfirm, {
      ok: false,
      actionId,
      status: 'failed',
      message: '当前账号没有权限执行该操作',
    });
    assert.deepEqual(h.calls.remove, []);
    const deniedActionAudit = h.audits.find(
      (event) => event.action === 'console_agent.action' && event.detail?.outcome === 'denied',
    );
    assert.ok(deniedActionAudit);
    assert.equal(deniedActionAudit.targetId, actionId);

    // 不同账号连他人动作也无法确认（租户内按账号隔离）
    await assert.rejects(
      h.api.confirmAction!({ actor: VIEWER, actionId }),
      /ACTION_NOT_FOUND/,
    );
    assert.deepEqual(h.calls.remove, []);
  } finally {
    await h.cleanup();
  }
});

test('插件集成：扫描客户群触发服务并返回统计；清理时关闭领域存储', async () => {
  const h = await createHarness();
  try {
    const result = await h.api.sendMessage({ actor: ADMIN, text: '立即扫描客户群' });
    assert.equal(result.status, 'completed');
    assert.equal(result.reply, '已触发客户群扫描。');
    assert.equal(h.calls.scan, 1);
    assert.deepEqual(h.toolResults[0], {
      listed: 4,
      added: 1,
      refreshed: 2,
      skipped: 1,
    });
    const scanAudit = h.audits.find(
      (event) =>
        event.action === 'console_agent.tool' &&
        event.targetId === 'console_scan_service_groups',
    );
    assert.ok(scanAudit);
    assert.equal(scanAudit.detail?.outcome, 'ok');
  } finally {
    await h.cleanup();
  }
  assert.equal(h.domain.closed, true);
});
