/**
 * 管理 Agent 问题日志与离线汇总（OPS-M1 / #335）测试。
 * 覆盖：脱敏、字段、疑似未支持信号、JSONL 串行写入、失败隔离、服务各状态落日志、报告脚本。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  ConsoleAgentStore,
  MemoryConsoleAgentBackend,
} from '../plugins/zhiban-console-agent/domain.ts';
import { ConsoleAgentService } from '../plugins/zhiban-console-agent/service.ts';
import type {
  ConsoleAgentSessionPort,
  ConsoleAgentTurnOutcome,
} from '../plugins/zhiban-console-agent/sessions.ts';
import { ConsoleAgentTurnRegistry } from '../src/p1/console-agent/runtime.ts';
import {
  buildConsoleAgentQuestionLogEntry,
  detectLikelyUnsupported,
  JsonlQuestionLogWriter,
  normalizeQuestionText,
  redactQuestionText,
  sanitizePageContext,
  type ConsoleAgentQuestionLogEntry,
} from '../src/p1/console-agent/question-log.ts';
import type {
  ConsoleAgentActor,
  ConsoleAgentPendingAction,
} from '../src/p1/console-agent/types.ts';
import {
  buildQuestionReport,
  formatQuestionReport,
  parseQuestionLogContent,
  parseQuestionReportArgs,
} from '../tools/console-agent-questions-report.ts';

const execFileAsync = promisify(execFile);

const ACTOR: ConsoleAgentActor = {
  tenantId: 'tn_test',
  accountId: 'acc_admin_1',
  displayName: '林主管',
  role: 'admin',
  permissions: ['patient.read', 'patient.write'],
  wecomUserId: 'LiGuang',
};

const PENDING: ConsoleAgentPendingAction = {
  id: 'act_1',
  kind: 'remove_patient_from_agent',
  title: '把「雁过留声」移出客户 Agent',
  summary: '移出后不再生成草稿；历史记录保留。',
  target: { patientId: 'pat_1', patientName: '雁过留声' },
  expiresAt: 1_700_000_600_000,
};

class FakeSessions implements ConsoleAgentSessionPort {
  ensureCalls = 0;
  resetCalls = 0;
  runTurnCalls = 0;
  handler: (input: {
    sessionId: string;
    prompt: string;
    timeoutMs: number;
  }) => Promise<ConsoleAgentTurnOutcome> = async () => ({ status: 'completed', text: '好' });

  async ensure(actor: ConsoleAgentActor) {
    this.ensureCalls += 1;
    return {
      tenantId: actor.tenantId,
      accountId: actor.accountId,
      sessionId: `sess_${actor.accountId}`,
      workspacePath: `/tmp/${actor.accountId}`,
      createdAt: 0,
    };
  }

  async reset(actor: ConsoleAgentActor) {
    this.resetCalls += 1;
    return {
      tenantId: actor.tenantId,
      accountId: actor.accountId,
      sessionId: `sess_${actor.accountId}_r1`,
      workspacePath: `/tmp/${actor.accountId}-r1`,
      createdAt: 0,
    };
  }

  async runTurn(input: { sessionId: string; prompt: string; timeoutMs: number }) {
    this.runTurnCalls += 1;
    return await this.handler(input);
  }
}

function setupService(options: {
  questionLog?: (entry: ConsoleAgentQuestionLogEntry) => void | Promise<void>;
  maxConcurrentTurns?: number;
  logs?: string[];
} = {}) {
  const store = new ConsoleAgentStore(new MemoryConsoleAgentBackend());
  const sessions = new FakeSessions();
  const registry = new ConsoleAgentTurnRegistry();
  const logs = options.logs ?? [];
  const service = new ConsoleAgentService({
    store,
    sessions,
    registry,
    turnTimeoutMs: 5_000,
    maxConcurrentTurns: options.maxConcurrentTurns ?? 2,
    historyLimit: 30,
    actionTtlMs: 600_000,
    ...(options.questionLog ? { questionLog: options.questionLog } : {}),
    now: () => 1_700_000_000_000,
    logger: (line) => logs.push(line),
  });
  return { store, sessions, registry, service, logs };
}

test('脱敏：手机号/身份证/外部联系人/密码与 Token 不落原值，普通问法保持可读', () => {
  const raw =
    '帮我查 13810524000 和 110101199001011234，联系人 wmCn3iEQAAHo5PjYh3dt2-HTnED75oBw，' +
    'password=abc123 token: xyz987 Bearer abcdefghijklmnop 密码：mypass123';
  const redacted = redactQuestionText(raw);
  for (const secret of [
    '13810524000',
    '110101199001011234',
    'wmCn3iEQAAHo5PjYh3dt2-HTnED75oBw',
    'abc123',
    'xyz987',
    'abcdefghijklmnop',
    'mypass123',
  ]) {
    assert.equal(redacted.includes(secret), false, `仍包含敏感值 ${secret}`);
  }
  assert.match(redacted, /\[手机号\]/);
  assert.match(redacted, /\[身份证号\]/);
  assert.match(redacted, /\[外部联系人ID\]/);
  assert.match(redacted, /Bearer \[已脱敏\]/);
  assert.match(redacted, /password=\[已脱敏\]/);
  assert.match(redacted, /密码：\[已脱敏\]/);
  assert.equal(redactQuestionText('帮我查一下知识库 '), '帮我查一下知识库');
});

test('条目构建：只保留最小字段/上下文，回复正文不落盘；疑似未支持信号保守', () => {
  const base = {
    at: 1_700_000_000_000,
    actor: ACTOR,
    text: '  帮我改一下知识库，电话 13810524000  ',
    pageContext: { path: '/patients', patientId: 'pat_1', patientName: '雁过留声' },
    status: 'completed' as const,
  };
  assert.deepEqual(sanitizePageContext(base.pageContext), {
    path: '/patients',
    patientId: 'pat_1',
  });
  assert.equal(sanitizePageContext({ patientName: '只有姓名' }), undefined);

  const entry = buildConsoleAgentQuestionLogEntry({
    ...base,
    toolCalls: [{ name: 'console_search_patients', status: 'ok', summary: 'items=1' }],
    pendingActionKinds: ['remove_patient_from_agent', 'remove_patient_from_agent'],
    reply: '这个我目前做不了，但可以查患者。',
  });
  assert.equal(entry.tenantId, 'tn_test');
  assert.equal(entry.accountId, 'acc_admin_1');
  assert.equal(entry.role, 'admin');
  assert.equal(entry.text.includes('13810524000'), false);
  assert.deepEqual(entry.pageContext, { path: '/patients', patientId: 'pat_1' });
  assert.deepEqual(entry.toolCalls, [{ name: 'console_search_patients', status: 'ok' }]);
  assert.deepEqual(entry.pendingActionKinds, ['remove_patient_from_agent']);
  assert.equal(entry.likelyUnsupported, false, '有工具调用时不算疑似未支持');
  assert.equal('reply' in entry, false);
  assert.equal(JSON.stringify(entry).includes('雁过留声'), false);
  assert.equal(JSON.stringify(entry).includes('这个我目前做不了'), false);

  const noTools = buildConsoleAgentQuestionLogEntry({
    ...base,
    toolCalls: [],
    reply: '这个我目前做不了，目前可以查询患者、服务群。',
  });
  assert.equal(noTools.likelyUnsupported, true);
  assert.equal(noTools.unsupportedReason, 'no_tool_refusal_reply');

  assert.equal(
    detectLikelyUnsupported({
      status: 'completed',
      toolCalls: [],
      reply: '已为你查到 1 位患者',
    }).likelyUnsupported,
    false,
  );
  assert.equal(
    detectLikelyUnsupported({
      status: 'timeout',
      toolCalls: [],
      reply: '这个我目前做不了',
    }).likelyUnsupported,
    false,
  );
});

test('JSONL 写入器：并发追加行完整、文件权限 0600、失败不抛错并可回调', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zhiban-question-log-writer-'));
  try {
    const path = join(dir, 'nested', 'console-agent-questions.jsonl');
    const errors: string[] = [];
    const writer = new JsonlQuestionLogWriter(path, {
      onError: (name) => errors.push(name),
    });
    const writes: Array<Promise<void>> = [];
    for (let i = 0; i < 30; i += 1) {
      writes.push(
        writer.append({
          at: 1_700_000_000_000 + i,
          tenantId: 'tn_test',
          accountId: 'acc_admin_1',
          role: 'admin',
          text: `问题 ${i}`,
          status: 'completed',
          toolCalls: [],
          pendingActionKinds: [],
          likelyUnsupported: false,
        }),
      );
    }
    await Promise.all(writes);
    await writer.flush();

    const content = await readFile(path, 'utf8');
    const lines = content.trim().split('\n');
    assert.equal(lines.length, 30);
    for (let i = 0; i < 30; i += 1) {
      const parsed = JSON.parse(lines[i]!) as { text: string; at: number };
      assert.equal(parsed.text, `问题 ${i}`);
      assert.equal(parsed.at, 1_700_000_000_000 + i);
    }
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(errors.length, 0);

    // 错误路径：父路径是文件，不抛错、不影响后续队列
    const blocker = join(dir, 'blocker');
    await writeFile(blocker, 'not a dir');
    const badWriter = new JsonlQuestionLogWriter(join(blocker, 'questions.jsonl'), {
      onError: (name) => errors.push(name),
    });
    await badWriter.append({
      at: 1,
      tenantId: 'tn_test',
      accountId: 'acc_admin_1',
      role: 'admin',
      text: '写不进去',
      status: 'completed',
      toolCalls: [],
      pendingActionKinds: [],
      likelyUnsupported: false,
    });
    await assert.doesNotReject(badWriter.flush());
    assert.equal(errors.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('服务落日志：成功/超时/空回复/异常/繁忙都记录，写日志失败不影响回复', async () => {
  const entries: ConsoleAgentQuestionLogEntry[] = [];
  const h = setupService({
    questionLog: (entry) => {
      entries.push(entry);
    },
  });

  h.sessions.handler = async ({ sessionId }) => {
    const turn = h.registry.requireActiveTurn(sessionId);
    turn.recordToolCall({ name: 'console_search_patients', status: 'ok' });
    turn.addPendingAction(PENDING);
    return { status: 'completed', text: '已生成待确认操作' };
  };
  const ok = await h.service.sendMessage({
    actor: ACTOR,
    text: '帮我查 13810524000',
    pageContext: { path: '/patients', patientId: 'pat_1', patientName: '雁过留声' },
  });
  assert.equal(ok.status, 'completed');
  const first = entries.at(-1)!;
  assert.equal(first.status, 'completed');
  assert.equal(first.text.includes('13810524000'), false);
  assert.deepEqual(first.toolCalls, [{ name: 'console_search_patients', status: 'ok' }]);
  assert.deepEqual(first.pendingActionKinds, ['remove_patient_from_agent']);
  assert.deepEqual(first.pageContext, { path: '/patients', patientId: 'pat_1' });
  assert.equal(first.likelyUnsupported, false);

  h.sessions.handler = async () => ({
    status: 'completed',
    text: '这个我目前做不了，目前可以查看患者、服务群。',
  });
  await h.service.sendMessage({ actor: ACTOR, text: '帮我改一下知识库' });
  const unsupported = entries.at(-1)!;
  assert.equal(unsupported.likelyUnsupported, true);
  assert.equal(unsupported.unsupportedReason, 'no_tool_refusal_reply');
  assert.equal(JSON.stringify(unsupported).includes('这个我目前做不了'), false);

  h.sessions.handler = async () => ({ status: 'timeout', text: '这个我目前做不了' });
  await h.service.sendMessage({ actor: ACTOR, text: '超时问题' });
  assert.equal(entries.at(-1)!.status, 'timeout');
  assert.equal(entries.at(-1)!.likelyUnsupported, false);

  h.sessions.handler = async () => ({ status: 'empty' });
  await h.service.sendMessage({ actor: ACTOR, text: '空回复问题' });
  assert.equal(entries.at(-1)!.status, 'empty');

  h.sessions.handler = async () => {
    throw new Error('BOOM');
  };
  await h.service.sendMessage({ actor: ACTOR, text: '异常问题' });
  assert.equal(entries.at(-1)!.status, 'error');
  assert.equal(entries.at(-1)!.likelyUnsupported, false);

  // 同账号 busy 也落一条
  let release!: (value: ConsoleAgentTurnOutcome) => void;
  h.sessions.handler = () =>
    new Promise<ConsoleAgentTurnOutcome>((resolve) => {
      release = resolve;
    });
  const firstPending = h.service.sendMessage({ actor: ACTOR, text: '第一条进行中' });
  for (let i = 0; i < 30; i += 1) {
    const before = await Promise.resolve();
    void before;
    if (entries.some((item) => item.text === '第一条进行中')) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  // 第一条仍在执行，此时第二次同账号调用走 busy
  const busy = await h.service.sendMessage({ actor: ACTOR, text: '第二条忙时问题' });
  assert.equal(busy.status, 'busy');
  assert.equal(entries.at(-1)!.text, '第二条忙时问题');
  assert.equal(entries.at(-1)!.status, 'busy');
  release({ status: 'completed', text: '好' });
  await firstPending;

  // 写日志失败（同步抛错 / 异步拒绝）均不影响回复与日志正文
  const logs: string[] = [];
  const failing = setupService({
    logs,
    questionLog: () => {
      throw new Error('SECRET_LOG_FAIL');
    },
  });
  const syncFailure = await failing.service.sendMessage({ actor: ACTOR, text: '正常问题' });
  assert.equal(syncFailure.status, 'completed');
  assert.equal(syncFailure.reply, '好');
  assert.match(logs.join('\n'), /问题日志写入失败/);
  assert.equal(logs.join('\n').includes('SECRET_LOG_FAIL'), false);

  const asyncLogs: string[] = [];
  const asyncFailing = setupService({
    logs: asyncLogs,
    questionLog: async () => {
      throw new Error('ASYNC_SECRET_FAIL');
    },
  });
  const asyncFailure = await asyncFailing.service.sendMessage({ actor: ACTOR, text: '异步失败问题' });
  assert.equal(asyncFailure.status, 'completed');
  assert.equal(asyncFailure.reply, '好');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(asyncLogs.join('\n').includes('ASYNC_SECRET_FAIL'), false);
});

test('报告脚本：参数解析、坏行容错、归一化聚合、时间过滤与疑似未支持优先', async () => {
  assert.equal(normalizeQuestionText('  帮我改一下 知识库？ '), '帮我改一下 知识库');
  assert.equal(normalizeQuestionText('Hello，WORLD!'), 'hello world');

  const defaults = parseQuestionReportArgs([], {});
  assert.ok(defaults.ok);
  assert.equal(defaults.options.file, 'console-agent-questions.jsonl');
  assert.equal(defaults.options.top, 20);
  assert.equal(defaults.options.days, undefined);

  const parsedArgs = parseQuestionReportArgs(['--file', '/tmp/q.jsonl', '--days=7', '--top', '5'], {});
  assert.ok(parsedArgs.ok);
  assert.deepEqual(parsedArgs.options, {
    file: '/tmp/q.jsonl',
    days: 7,
    top: 5,
    help: false,
  });
  for (const badArgs of [
    ['--file'],
    ['--days', '0'],
    ['--top', 'abc'],
    ['--unknown'],
  ]) {
    assert.equal(parseQuestionReportArgs(badArgs, {}).ok, false);
  }
  const helpParsed = parseQuestionReportArgs(['--help'], {});
  if (!helpParsed.ok) assert.fail(helpParsed.error);
  assert.equal(helpParsed.options.help, true);

  const now = 1_700_000_000_000;
  const day = 86_400_000;
  const lines = [
    JSON.stringify({
      at: now - 1_000,
      text: '帮我改一下知识库？',
      status: 'completed',
      likelyUnsupported: true,
      role: 'admin',
    }),
    JSON.stringify({
      at: now - 500,
      text: '帮我改一下知识库',
      status: 'completed',
      likelyUnsupported: true,
      role: 'supervisor',
    }),
    JSON.stringify({
      at: now - 2_000,
      text: '查一下 患者',
      status: 'completed',
      likelyUnsupported: false,
      role: 'admin',
    }),
    JSON.stringify({
      at: now - 10 * day,
      text: '帮我改一下知识库',
      status: 'completed',
      likelyUnsupported: true,
      role: 'admin',
    }),
    'not json',
    JSON.stringify({ text: '缺少 at' }),
    '',
  ].join('\n');
  const parsed = parseQuestionLogContent(lines);
  assert.equal(parsed.skipped, 2);
  assert.equal(parsed.records.length, 4);

  const report = buildQuestionReport(parsed.records, {
    days: 7,
    top: 5,
    now,
    skipped: parsed.skipped,
  });
  assert.equal(report.total, 3);
  assert.equal(report.likelyUnsupported, 2);
  assert.deepEqual(report.statusCounts, { completed: 3 });
  assert.equal(report.topUnsupported.length, 1);
  assert.equal(report.topUnsupported[0]!.normalized, '帮我改一下知识库');
  assert.equal(report.topUnsupported[0]!.count, 2);
  assert.equal(report.topUnsupported[0]!.likelyUnsupportedCount, 2);
  assert.deepEqual(report.topUnsupported[0]!.roles, { admin: 1, supervisor: 1 });
  assert.equal(report.topUnsupported[0]!.sample, '帮我改一下知识库？');
  assert.equal(report.topQuestions[0]!.count, 2);

  const formatted = formatQuestionReport(report, {
    file: '/tmp/q.jsonl',
    days: 7,
    top: 5,
  });
  assert.match(formatted, /总问题数：3（解析跳过坏行：2）/);
  assert.match(formatted, /疑似未支持问题 Top 5/);
  assert.match(formatted, /帮我改一下知识库/);
  assert.match(formatted, /2 次 \| 疑似未支持 2/);

  const dir = await mkdtemp(join(tmpdir(), 'zhiban-question-report-'));
  try {
    const file = join(dir, 'questions.jsonl');
    await writeFile(
      file,
      [
        JSON.stringify({
          at: Date.now() - 1_000,
          text: '帮我改一下知识库？',
          status: 'completed',
          likelyUnsupported: true,
          role: 'admin',
        }),
        JSON.stringify({
          at: Date.now() - 500,
          text: '帮我改一下知识库',
          status: 'completed',
          likelyUnsupported: true,
          role: 'admin',
        }),
        '{bad',
      ].join('\n'),
      'utf8',
    );
    const script = fileURLToPath(
      new URL('../tools/console-agent-questions-report.ts', import.meta.url),
    );
    const { stdout } = await execFileAsync(process.execPath, [
      script,
      '--file',
      file,
      '--days',
      '7',
      '--top',
      '5',
    ]);
    assert.match(stdout, /总问题数：2（解析跳过坏行：1）/);
    assert.match(stdout, /疑似未支持：2/);
    assert.match(stdout, /帮我改一下知识库/);
    assert.match(stdout, /2 次 \| 疑似未支持 2/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
