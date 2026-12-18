/**
 * 管理 Agent 插件核心（OPS-M1 / #321）单测。
 * 覆盖：配置、工具运行上下文 registry、存储、人设/提示词、会话适配器、回合服务。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  ConsoleAgentConfigError,
  parseConsoleAgentConfig,
} from '../plugins/zhiban-console-agent/config.ts';
import {
  ConsoleAgentStore,
  MemoryConsoleAgentBackend,
} from '../plugins/zhiban-console-agent/domain.ts';
import {
  ConsoleAgentSessionAdapter,
  type ConsoleAgentSessionControllerLike,
  type ConsoleAgentSessionPort,
  type ConsoleAgentTurnOutcome,
} from '../plugins/zhiban-console-agent/sessions.ts';
import { ConsoleAgentService } from '../plugins/zhiban-console-agent/service.ts';
import {
  buildConsoleAdminAgentsMd,
  buildConsoleAdminPrompt,
  buildConsoleAdminPersona,
} from '../src/p1/console-agent/persona.ts';
import { ConsoleAgentTurnRegistry } from '../src/p1/console-agent/runtime.ts';
import type {
  ConsoleAgentActor,
  ConsoleAgentMessageRecord,
  ConsoleAgentPendingAction,
} from '../src/p1/console-agent/types.ts';

const ACTOR: ConsoleAgentActor = {
  tenantId: 'tn_test',
  accountId: 'acc_admin_1',
  displayName: '林主管',
  role: 'admin',
  permissions: ['patient.read', 'patient.write', 'export'],
  wecomUserId: 'LiGuang',
};

const PENDING: ConsoleAgentPendingAction = {
  id: 'act_1',
  kind: 'remove_patient_from_agent',
  title: '把「雁过留声」移出客户 Agent',
  summary: '移出后不再生成草稿；微信好友关系不变；历史记录保留。',
  target: { patientId: 'pat_1', patientName: '雁过留声' },
  expiresAt: 1_700_000_600_000,
};

test('配置：必填项、默认值与范围校验', () => {
  const parsed = parseConsoleAgentConfig({
    tenantId: ' tn_test ',
    workspaceRoot: '/tmp/zhiban-admin',
  });
  assert.deepEqual(parsed, {
    tenantId: 'tn_test',
    workspaceRoot: '/tmp/zhiban-admin',
    agentPreset: 'zhiban-admin',
    turnTimeoutMs: 30_000,
    maxConcurrentTurns: 2,
    historyLimit: 30,
    actionTtlMs: 600_000,
    questionLogPath: '/tmp/zhiban-admin/console-agent-questions.jsonl',
  });

  const overridden = parseConsoleAgentConfig({
    tenantId: 'tn',
    workspaceRoot: '/w',
    agentPreset: 'zhiban-admin-pro',
    turnTimeoutMs: 12_000,
    maxConcurrentTurns: 1,
    historyLimit: 5,
    actionTtlMs: 60_000,
    questionLogPath: ' /var/log/zhiban/questions.jsonl ',
  });
  assert.equal(overridden.agentPreset, 'zhiban-admin-pro');
  assert.equal(overridden.maxConcurrentTurns, 1);
  assert.equal(overridden.historyLimit, 5);
  assert.equal(overridden.questionLogPath, '/var/log/zhiban/questions.jsonl');

  assert.throws(
    () => parseConsoleAgentConfig(null),
    (error: unknown) => error instanceof ConsoleAgentConfigError && error.code === 'CONFIG_INVALID',
  );
  assert.throws(
    () => parseConsoleAgentConfig({ workspaceRoot: '/w' }),
    /缺少配置项 tenantId/,
  );
  assert.throws(
    () => parseConsoleAgentConfig({ tenantId: 'tn', workspaceRoot: '' }),
    /缺少配置项 workspaceRoot/,
  );
  assert.throws(
    () =>
      parseConsoleAgentConfig({
        tenantId: 'tn',
        workspaceRoot: '/w',
        maxConcurrentTurns: 99,
      }),
    /maxConcurrentTurns/,
  );
  assert.throws(
    () =>
      parseConsoleAgentConfig({
        tenantId: 'tn',
        workspaceRoot: '/w',
        turnTimeoutMs: 100,
      }),
    /turnTimeoutMs/,
  );
  assert.throws(
    () =>
      parseConsoleAgentConfig({
        tenantId: 'tn',
        workspaceRoot: '/w',
        questionLogPath: 123,
      }),
    (error: unknown) =>
      error instanceof ConsoleAgentConfigError && error.code === 'CONFIG_INVALID',
  );
});

test('工具运行上下文：session 隔离、权限、待确认操作与工具调用记录', () => {
  const registry = new ConsoleAgentTurnRegistry();
  const turn = registry.start('sess_1', ACTOR, {
    path: '/patients',
    patientId: 'pat_1',
    patientName: '雁过留声',
  });
  assert.equal(registry.isActive('sess_1'), true);
  assert.equal(registry.getActiveTurn('sess_1'), turn);
  assert.equal(registry.requireActiveTurn('sess_1').actor.accountId, ACTOR.accountId);
  assert.equal(turn.pageContext?.patientId, 'pat_1');
  assert.equal(turn.hasPermission('patient.write'), true);
  assert.equal(turn.hasPermission('account.write'), false);

  turn.addPendingAction(PENDING);
  turn.addPendingAction({ ...PENDING }); // 重复 id 幂等
  assert.deepEqual(registry.pendingActions('sess_1'), [PENDING]);
  turn.recordToolCall({ name: 'console_search_patients', status: 'ok' });
  assert.deepEqual(registry.toolCalls('sess_1'), [
    { name: 'console_search_patients', status: 'ok' },
  ]);
  assert.throws(
    () => registry.start('sess_1', ACTOR),
    /ADMIN_TURN_ALREADY_ACTIVE/,
  );
  assert.equal(registry.getActiveTurn('sess_missing'), undefined);
  assert.throws(
    () => registry.requireActiveTurn('sess_missing'),
    /NO_ACTIVE_ADMIN_TURN/,
  );
  registry.finish('sess_1');
  assert.equal(registry.isActive('sess_1'), false);
  assert.deepEqual(registry.pendingActions('sess_1'), []);
  assert.throws(() => turn.addPendingAction({ ...PENDING, id: '' }), /ACTION_ID_REQUIRED/);
});

test('存储：消息按账号隔离、limit 截断、按时间升序；删除与 flush 持久化', async () => {
  const backend = new MemoryConsoleAgentBackend();
  const store = new ConsoleAgentStore(backend);
  const append = (id: string, accountId: string, at: number, text: string) => {
    const record: ConsoleAgentMessageRecord = {
      id,
      tenantId: 'tn_test',
      accountId,
      role: id.endsWith('u') ? 'user' : 'assistant',
      text,
      at,
    };
    store.appendMessage(record);
  };
  append('msg_1u', 'acc_1', 100, '第一条');
  append('msg_2a', 'acc_1', 200, '第二条');
  append('msg_3u', 'acc_1', 300, '第三条');
  append('msg_4a', 'acc_2', 150, '别人的');

  assert.deepEqual(
    store.listMessages('tn_test', 'acc_1', 2).map((item) => item.id),
    ['msg_2a', 'msg_3u'],
  );
  assert.deepEqual(
    store.listMessages('tn_test', 'acc_1', 10).map((item) => item.id),
    ['msg_1u', 'msg_2a', 'msg_3u'],
  );
  assert.deepEqual(store.listMessages('tn_test', 'acc_1', 0), []);

  store.saveSession({
    tenantId: 'tn_test',
    accountId: 'acc_1',
    sessionId: 'sess_a',
    workspacePath: '/tmp/a',
    createdAt: 1,
  });
  assert.equal(store.getSession('tn_test', 'acc_1')?.sessionId, 'sess_a');
  await store.flush();
  assert.equal(backend.data.messages.size, 4);
  assert.equal(backend.data.sessions.size, 1);

  await store.deleteMessages('tn_test', 'acc_1');
  assert.deepEqual(store.listMessages('tn_test', 'acc_1', 10), []);
  assert.equal(store.listMessages('tn_test', 'acc_2', 10).length, 1);
  await store.flush();
  assert.equal(backend.data.messages.size, 1);

  // 重新从后端加载只剩 acc_2 的消息
  const reloaded = new ConsoleAgentStore(backend);
  assert.deepEqual(
    reloaded.listMessages('tn_test', 'acc_1', 10).map((item) => item.id),
    [],
  );
  assert.deepEqual(
    reloaded.listMessages('tn_test', 'acc_2', 10).map((item) => item.id),
    ['msg_4a'],
  );
});

test('人设与页面上下文提示词', () => {
  const persona = buildConsoleAdminPersona();
  assert.match(persona, /运营助手/);
  assert.match(persona, /待确认/);
  assert.match(persona, /不提供医疗诊断/);
  assert.match(persona, /这个我目前做不了/);
  assert.match(persona, /最接近的可用能力/);
  assert.match(buildConsoleAdminAgentsMd(), /这个我目前做不了/);
  assert.equal(buildConsoleAdminPrompt('把雁过留声移出'), '把雁过留声移出');
  const prompt = buildConsoleAdminPrompt('  把雁过留声移出  ', {
    path: '/patients',
    patientId: 'pat_1',
    patientName: '雁过留声',
  });
  assert.match(prompt, /^\[控制台上下文\]/);
  assert.match(prompt, /页面：\/patients/);
  assert.match(prompt, /当前患者：雁过留声（pat_1）/);
  assert.match(prompt, /把雁过留声移出$/);
});

function fakeController() {
  const listeners: Array<(...args: unknown[]) => void> = [];
  const created: Array<{ sessionId?: string; cwd: string; agentPreset?: string }> = [];
  const prompts: Array<{ sessionId: string; text: string; signal: AbortSignal }> = [];
  const resolved: string[] = [];
  let resolveExists = false;
  let promptImpl: ((
    request: { sessionId: string; content: Array<{ type: 'text'; text: string }> },
    signal: AbortSignal,
  ) => Promise<unknown>) | undefined;

  const controller: ConsoleAgentSessionControllerLike = {
    async create(request) {
      created.push(request);
      return { sessionId: request.sessionId ?? 'generated' };
    },
    async resolveAgent(sessionId) {
      resolved.push(sessionId);
      return resolveExists ? { agent: { whenIdle: async () => {}, inject: () => {} } } : { error: 'NOT_FOUND' };
    },
    async prompt(request, signal) {
      prompts.push({
        sessionId: request.sessionId,
        text: request.content.map((part) => part.text).join('\n'),
        signal,
      });
      if (promptImpl) return promptImpl(request, signal);
      return undefined;
    },
  };

  return {
    controller,
    listeners,
    created,
    resolved,
    prompts,
    setResolveExists: (value: boolean) => {
      resolveExists = value;
    },
    setPrompt: (
      fn: (
        request: { sessionId: string; content: Array<{ type: 'text'; text: string }> },
        signal: AbortSignal,
      ) => Promise<unknown>,
    ) => {
      promptImpl = fn;
    },
    dispatch(sessionId: string, event: unknown): void {
      for (const listener of listeners) listener({ header: { id: sessionId } }, event);
    },
  };
}

test('会话适配器：确定性 sessionId、AGENTS.md、完成/空/中断/超时/异常', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zhiban-admin-session-'));
  try {
    const fake = fakeController();
    const store = new ConsoleAgentStore(new MemoryConsoleAgentBackend());
    const adapter = new ConsoleAgentSessionAdapter(
      {
        sessionController: fake.controller,
        on: (_event, handler) => {
          fake.listeners.push(handler);
          return undefined;
        },
      },
      { workspaceRoot: dir, agentPreset: 'zhiban-admin', store, now: () => 1_700_000_000_000 },
    );

    const record = await adapter.ensure(ACTOR);
    assert.equal(record.sessionId, 'zhiban-admin-tn_test-acc_admin_1');
    assert.equal(record.workspacePath, join(dir, 'tn_test', 'acc_admin_1'));
    assert.match(
      await readFile(join(record.workspacePath, 'AGENTS.md'), 'utf8'),
      /运营助手/,
    );
    assert.equal(fake.created.length, 1);
    assert.equal(fake.created[0]!.agentPreset, 'zhiban-admin');

    // 再次 ensure 命中存储，不再 create/resolve
    const again = await adapter.ensure(ACTOR);
    assert.equal(again.sessionId, record.sessionId);
    assert.equal(fake.created.length, 1);

    // 重置生成新 sessionId 并记录
    const reset = await adapter.reset(ACTOR);
    assert.match(reset.sessionId, /-r1700000000000_1$/);
    assert.notEqual(reset.sessionId, record.sessionId);
    assert.equal(store.getSession(ACTOR.tenantId, ACTOR.accountId)?.sessionId, reset.sessionId);

    // completed：取最后一条 assistant/message，turn/end completed 才定结果
    fake.setPrompt(async (request) => {
      queueMicrotask(() => {
        fake.dispatch(request.sessionId, { type: 'turn/start', data: { turn: 1 } });
        fake.dispatch(request.sessionId, {
          type: 'assistant/message',
          data: { turn: 1, message: { content: [{ type: 'text', text: '我先查一下。' }] } },
        });
        fake.dispatch(request.sessionId, {
          type: 'assistant/message',
          data: { turn: 1, message: { content: [{ type: 'text', text: '已找到 2 位患者。' }] } },
        });
        fake.dispatch(request.sessionId, {
          type: 'turn/end',
          data: { turn: 1, reason: { kind: 'completed' } },
        });
      });
    });
    const done = await adapter.runTurn({
      sessionId: reset.sessionId,
      prompt: '查患者',
      timeoutMs: 1_000,
    });
    assert.deepEqual(done, { status: 'completed', text: '已找到 2 位患者。' });
    assert.equal(fake.prompts.at(-1)!.sessionId, reset.sessionId);

    // completed 但没文本 → empty
    fake.setPrompt(async (request) => {
      queueMicrotask(() => {
        fake.dispatch(request.sessionId, { type: 'turn/start', data: { turn: 2 } });
        fake.dispatch(request.sessionId, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
      });
    });
    assert.deepEqual(
      await adapter.runTurn({ sessionId: reset.sessionId, prompt: '空', timeoutMs: 1_000 }),
      { status: 'empty' },
    );

    // 中断但有前缀文本 → interrupted + text
    fake.setPrompt(async (request) => {
      queueMicrotask(() => {
        fake.dispatch(request.sessionId, { type: 'turn/start', data: { turn: 3 } });
        fake.dispatch(request.sessionId, {
          type: 'assistant/message',
          data: {
            turn: 3,
            message: { content: [{ type: 'text', text: '查到了部分' }] },
            interrupted: true,
          },
        });
        fake.dispatch(request.sessionId, {
          type: 'turn/end',
          data: { turn: 3, reason: { kind: 'aborted' } },
        });
      });
    });
    assert.deepEqual(
      await adapter.runTurn({ sessionId: reset.sessionId, prompt: '中断', timeoutMs: 1_000 }),
      { status: 'interrupted', text: '查到了部分' },
    );

    // 超时：abort signal 被触发，午到的 turn/end 不再影响
    fake.setPrompt(async () => undefined);
    const timedOut = await adapter.runTurn({
      sessionId: reset.sessionId,
      prompt: '超时',
      timeoutMs: 20,
    });
    assert.deepEqual(timedOut, { status: 'timeout' });
    assert.equal(fake.prompts.at(-1)!.signal.aborted, true);

    // prompt 抛错透传 reject
    fake.setPrompt(async () => {
      throw new Error('PROMPT_BOOM');
    });
    await assert.rejects(
      adapter.runTurn({ sessionId: reset.sessionId, prompt: '崩', timeoutMs: 1_000 }),
      /PROMPT_BOOM/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

class FakeSessions implements ConsoleAgentSessionPort {
  ensureCalls = 0;
  resetCalls = 0;
  runTurnCalls: Array<{ sessionId: string; prompt: string; timeoutMs: number }> = [];
  handler: (input: { sessionId: string; prompt: string }) => Promise<ConsoleAgentTurnOutcome> =
    async () => ({ status: 'completed', text: '好的' });
  resetResult = (actor: ConsoleAgentActor) => ({
    tenantId: actor.tenantId,
    accountId: actor.accountId,
    sessionId: `sess_reset_${this.resetCalls}`,
    workspacePath: '/tmp/reset',
    createdAt: 1,
  });

  async ensure(actor: ConsoleAgentActor) {
    this.ensureCalls += 1;
    return {
      tenantId: actor.tenantId,
      accountId: actor.accountId,
      sessionId: 'zhiban-admin-tn_test-acc_admin_1',
      workspacePath: '/tmp/a',
      createdAt: 1,
    };
  }

  async reset(actor: ConsoleAgentActor) {
    this.resetCalls += 1;
    return this.resetResult(actor);
  }

  async runTurn(input: { sessionId: string; prompt: string; timeoutMs: number }) {
    this.runTurnCalls.push(input);
    return this.handler(input);
  }
}

function setupService(options: { maxConcurrentTurns?: number; now?: () => number } = {}) {
  const store = new ConsoleAgentStore(new MemoryConsoleAgentBackend());
  const sessions = new FakeSessions();
  const registry = new ConsoleAgentTurnRegistry();
  let now = 1_700_000_000_000;
  const service = new ConsoleAgentService({
    store,
    sessions,
    registry,
    turnTimeoutMs: 5_000,
    maxConcurrentTurns: options.maxConcurrentTurns ?? 2,
    historyLimit: 30,
    actionTtlMs: 600_000,
    now: options.now ?? (() => now),
    logger: () => {},
  });
  return {
    store,
    sessions,
    registry,
    service,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test('服务：完整回合返回 reply/pendingActions，历史写入与读取，页面上下文拼进 prompt', async () => {
  const h = setupService();
  h.sessions.handler = async ({ sessionId, prompt }) => {
    assert.match(prompt, /^\[控制台上下文\]/);
    const turn = h.registry.requireActiveTurn(sessionId);
    turn.recordToolCall({ name: 'console_search_patients', status: 'ok' });
    turn.addPendingAction(PENDING);
    return { status: 'completed', text: '已为你生成移出操作，请在界面确认。' };
  };

  const result = await h.service.sendMessage({
    actor: ACTOR,
    text: '  把雁过留声移出客户 Agent  ',
    pageContext: { path: '/patients', patientId: 'pat_1', patientName: '雁过留声' },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.reply, '已为你生成移出操作，请在界面确认。');
  assert.deepEqual(result.pendingActions, [PENDING]);
  assert.equal(h.registry.isActive(result.sessionId), false);
  assert.equal(h.sessions.ensureCalls, 1);

  // 历史：用户原文不带上下文前缀，assistant 文本都写入
  const history = await h.service.history({ actor: ACTOR });
  assert.equal(history.length, 2);
  assert.equal(history[0]!.role, 'user');
  assert.equal(history[0]!.text, '把雁过留声移出客户 Agent');
  assert.equal(history[1]!.role, 'assistant');
  assert.match(history[1]!.text, /待确认|确认/);
  assert.equal('tenantId' in history[0]!, false);
});

test('服务：状态映射（timeout/empty/error/interrupted）与 prompt 异常降级', async () => {
  const cases: Array<{
    outcome: ConsoleAgentTurnOutcome;
    status: string;
    reply: string | null;
    error?: RegExp;
  }> = [
    { outcome: { status: 'timeout' }, status: 'timeout', reply: null, error: /超时/ },
    { outcome: { status: 'timeout', text: '部分' }, status: 'timeout', reply: '部分' },
    { outcome: { status: 'empty' }, status: 'empty', reply: null, error: /没有生成回复/ },
    { outcome: { status: 'error' }, status: 'error', reply: null, error: /处理失败/ },
    {
      outcome: { status: 'interrupted', text: '被截断' },
      status: 'error',
      reply: '被截断',
      error: /中断/,
    },
  ];
  for (const item of cases) {
    const h = setupService();
    h.sessions.handler = async () => item.outcome;
    const result = await h.service.sendMessage({ actor: ACTOR, text: '测试' });
    assert.equal(result.status, item.status);
    assert.equal(result.reply, item.reply);
    if (item.error) assert.match(result.error ?? '', item.error);
  }

  const h = setupService();
  h.sessions.handler = async () => {
    throw new Error('SECRET_STACK_DETAIL');
  };
  const result = await h.service.sendMessage({ actor: ACTOR, text: '崩' });
  assert.equal(result.status, 'error');
  assert.equal(result.reply, null);
  assert.equal(result.error, '管理助手暂时不可用，请稍后重试');
  assert.equal(result.error?.includes('SECRET'), false);
});

test('服务：同账号串行 busy、全局并发上限 busy；不同账号可并行', async () => {
  const h = setupService({ maxConcurrentTurns: 1 });
  let release!: (value: ConsoleAgentTurnOutcome) => void;
  h.sessions.handler = () =>
    new Promise<ConsoleAgentTurnOutcome>((resolve) => {
      release = resolve;
    });

  const first = h.service.sendMessage({ actor: ACTOR, text: '第一条' });
  // 等第一条进入 runTurn（ensure 是异步的）
  for (let i = 0; i < 20 && h.sessions.runTurnCalls.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const busySame = await h.service.sendMessage({ actor: ACTOR, text: '第二条' });
  assert.equal(busySame.status, 'busy');
  assert.match(busySame.error ?? '', /还在处理/);

  const other: ConsoleAgentActor = { ...ACTOR, accountId: 'acc_admin_2' };
  const busyGlobal = await h.service.sendMessage({ actor: other, text: '另一人' });
  assert.equal(busyGlobal.status, 'busy');
  assert.match(busyGlobal.error ?? '', /繁忙/);

  release({ status: 'completed', text: '好' });
  const done = await first;
  assert.equal(done.status, 'completed');
  assert.equal(h.sessions.ensureCalls, 1);

  // 释放后可以继续
  h.sessions.handler = async () => ({ status: 'completed', text: '下一轮' });
  const next = await h.service.sendMessage({ actor: ACTOR, text: '再来' });
  assert.equal(next.status, 'completed');
});

test('服务：reset 重置会话并清空历史；history limit 截断；参数校验', async () => {
  const h = setupService();
  for (let i = 0; i < 5; i += 1) {
    await h.service.sendMessage({ actor: ACTOR, text: `问题 ${i}` });
  }
  assert.equal((await h.service.history({ actor: ACTOR, limit: 3 })).length, 3);
  assert.equal((await h.service.history({ actor: ACTOR, limit: 999 })).length, 10);

  await h.service.reset({ actor: ACTOR });
  assert.equal(h.sessions.resetCalls, 1);
  assert.deepEqual(await h.service.history({ actor: ACTOR }), []);

  await assert.rejects(h.service.sendMessage({ actor: ACTOR, text: '   ' }), /EMPTY_TEXT/);
  await assert.rejects(
    h.service.sendMessage({ actor: ACTOR, text: 'x'.repeat(2001) }),
    /TEXT_TOO_LONG/,
  );
  await assert.rejects(
    h.service.sendMessage({ actor: { ...ACTOR, accountId: '' }, text: 'hi' }),
    /INVALID_ACTOR/,
  );
});
