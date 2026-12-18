/**
 * zhiban-console-agent 插件装配（OPS-M1 / #321）：
 * 假 DSH 上下文跑通 领域打开 → 会话创建 → provide zhibanConsoleAgent →
 * sendMessage 捕获 assistant 文本 → history/reset → cleanup。
 * 真实 DSH Host 加载与 profile/preset 配置仍需部署验收。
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
import type { ConsoleAgentApi } from '../src/p1/console-agent/types.ts';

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

function harness(options: {
  config?: Record<string, unknown>;
  prompt?: (
    request: { sessionId: string; content: Array<{ type: 'text'; text: string }> },
    signal: AbortSignal,
  ) => Promise<unknown>;
} = {}) {
  const domain = new FakeDomain();
  const provided = new Map<string, unknown>();
  const listeners: Array<(...args: unknown[]) => void> = [];
  const created: Array<{ sessionId?: string; cwd: string; agentPreset?: string }> = [];
  const prompts: Array<{ sessionId: string; text: string; signal: AbortSignal }> = [];
  const cleanups: Array<() => void | Promise<void>> = [];
  const effects: Array<Promise<void>> = [];
  const logs: string[] = [];
  const tools: unknown[] = [];

  const ctx = {
    logger: {
      info: (line: string) => logs.push(line),
      warn: () => {},
      error: () => {},
    },
    effect(fn: () => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>) {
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
        tools.push(definition);
      },
    },
    sessionController: {
      async create(request: { sessionId?: string; cwd: string; agentPreset?: string }) {
        created.push(request);
        return { sessionId: request.sessionId ?? 'generated' };
      },
      async resolveAgent() {
        return { error: 'NOT_FOUND' };
      },
      async prompt(
        request: { sessionId: string; content: Array<{ type: 'text'; text: string }> },
        signal: AbortSignal,
      ) {
        prompts.push({
          sessionId: request.sessionId,
          text: request.content.map((part) => part.text).join('\n'),
          signal,
        });
        if (options.prompt) return options.prompt(request, signal);
        return undefined;
      },
    },
  } as unknown as DshConsoleAgentContext;

  if (options.config) apply(ctx, options.config);

  return {
    ctx,
    domain,
    provided,
    listeners,
    created,
    prompts,
    cleanups,
    logs,
    tools,
    ready: Promise.all(effects).then(() => undefined),
    dispatch(sessionId: string, event: unknown): void {
      for (const listener of listeners) listener({ header: { id: sessionId } }, event);
    },
  };
}

const ACTOR = {
  tenantId: 'tn_test',
  accountId: 'acc_admin_1',
  displayName: '林主管',
  role: 'admin' as const,
  permissions: ['patient.read', 'patient.write'],
  wecomUserId: 'LiGuang',
};

test('装配：打开领域、提供 zhibanConsoleAgent、无 Secret 配置；cleanup 落盘关闭', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zhiban-admin-plugin-'));
  try {
    const h = harness({
      config: {
        tenantId: 'tn_test',
        workspaceRoot: dir,
        turnTimeoutMs: 5_000,
        maxConcurrentTurns: 1,
        historyLimit: 10,
        actionTtlMs: 60_000,
      },
    });
    await h.ready;

    const api = h.provided.get('zhibanConsoleAgent') as ConsoleAgentApi | undefined;
    assert.ok(api);
    assert.equal(typeof api.sendMessage, 'function');
    assert.equal(typeof api.history, 'function');
    assert.equal(typeof api.reset, 'function');
    assert.ok(api.toolRuntime);
    assert.ok(h.logs.some((line) => line.includes('zhibanConsoleAgent')));
    assert.deepEqual(
      h.tools.map((tool) => (tool as { name: string }).name).sort(),
      [
        'console_convert_external_contact',
        'console_get_patient',
        'console_list_service_groups',
        'console_remove_patient_from_agent',
        'console_scan_service_groups',
        'console_search_external_contacts',
        'console_search_patients',
      ],
    );
    assert.equal(typeof api.confirmAction, 'function');
    assert.equal(typeof api.cancelAction, 'function');

    for (const cleanup of h.cleanups) await cleanup();
    assert.equal(h.domain.closed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('插件端到端（假 DSH 会话）：sendMessage → 回复/历史 → 工具上下文可见 → reset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zhiban-admin-plugin-'));
  try {
    const h = harness({
      config: { tenantId: 'tn_test', workspaceRoot: dir, turnTimeoutMs: 5_000 },
      prompt: async (request) => {
        queueMicrotask(() => {
          h.dispatch(request.sessionId, { type: 'turn/start', data: { turn: 1 } });
          h.dispatch(request.sessionId, {
            type: 'assistant/message',
            data: {
              turn: 1,
              message: {
                content: [
                  { type: 'text', text: '查到 1 位患者：雁过留声。' },
                  { type: 'text', text: '请确认是否移出。' },
                ],
              },
            },
          });
          h.dispatch(request.sessionId, {
            type: 'turn/end',
            data: { turn: 1, reason: { kind: 'completed' } },
          });
        });
      },
    });
    await h.ready;
    const api = h.provided.get('zhibanConsoleAgent') as ConsoleAgentApi;

    const result = await api.sendMessage({
      actor: ACTOR,
      text: '查一下雁过留声',
      pageContext: { path: '/patients', patientId: 'pat_1', patientName: '雁过留声' },
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.reply, '查到 1 位患者：雁过留声。请确认是否移出。');
    assert.deepEqual(result.pendingActions, []);
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0]!.sessionId, 'zhiban-admin-tn_test-acc_admin_1');
    assert.equal(h.created[0]!.agentPreset, 'zhiban-admin');
    assert.match(h.prompts[0]!.text, /当前患者：雁过留声（pat_1）/);
    assert.equal(api.toolRuntime?.getActiveTurn(result.sessionId), undefined);

    // 插件默认将问题日志写到 workspaceRoot/console-agent-questions.jsonl
    const logContent = await readFile(
      join(dir, 'console-agent-questions.jsonl'),
      'utf8',
    );
    const logEntries = logContent
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(logEntries.length, 1);
    assert.equal(logEntries[0]!.status, 'completed');
    assert.equal(logEntries[0]!.text, '查一下雁过留声');
    assert.equal(
      'patientName' in ((logEntries[0]!.pageContext as Record<string, unknown>) ?? {}),
      false,
    );
    assert.deepEqual(logEntries[0]!.pageContext, { path: '/patients', patientId: 'pat_1' });
    assert.equal(JSON.stringify(logEntries[0]).includes('查到 1 位患者'), false);

    const history = await api.history({ actor: ACTOR, limit: 10 });
    assert.deepEqual(
      history.map((item) => [item.role, item.text]),
      [
        ['user', '查一下雁过留声'],
        ['assistant', '查到 1 位患者：雁过留声。请确认是否移出。'],
      ],
    );

    await api.reset({ actor: ACTOR });
    assert.equal(h.created.length, 2);
    assert.match(h.created[1]!.sessionId ?? '', /-r\d+_\d+$/);
    assert.deepEqual(await api.history({ actor: ACTOR }), []);

    for (const cleanup of h.cleanups) await cleanup();
    assert.equal(h.domain.closed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('非法配置在 apply 阶段 fail-fast', () => {
  const h = harness();
  assert.throws(
    () => apply(h.ctx, { tenantId: 'tn_test' }),
    /缺少配置项 workspaceRoot/,
  );
});
