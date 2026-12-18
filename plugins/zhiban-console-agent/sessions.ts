/**
 * zhiban-console-agent 的 DSH 会话适配器（OPS-M1 / #321）。
 *
 * 每个控制台账号一条长期管理会话：
 *   sessionId = zhiban-admin-<tenantId>-<accountId>
 *   工作区     = <workspaceRoot>/<tenantId>/<accountId>
 * 回合回复从 session/event 的纯文本 assistant/message 捕获，turn/end 定结果；
 * 超时通过 AbortController 取消本轮，不保留迟到的回复。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { tailId } from '../../src/c2/redact.ts';
import { buildConsoleAdminAgentsMd } from '../../src/p1/console-agent/persona.ts';
import type {
  ConsoleAgentActor,
  ConsoleAgentSessionRecord,
} from '../../src/p1/console-agent/types.ts';
import type { ConsoleAgentStore } from './domain.ts';

export interface DshConsoleAgentLike {
  whenIdle(): Promise<void>;
  inject?(message: unknown): void;
}

export interface ConsoleAgentSessionControllerLike {
  create(request: {
    sessionId?: string;
    cwd: string;
    agentPreset?: string;
  }): Promise<{ sessionId: string }>;
  resolveAgent(
    sessionId: string,
  ): Promise<{ agent: DshConsoleAgentLike } | { error: unknown }>;
  prompt(
    request: {
      requestId: string;
      sessionId: string;
      mode: 'queue';
      content: Array<{ type: 'text'; text: string }>;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
}

export interface ConsoleAgentSessionContext {
  sessionController: ConsoleAgentSessionControllerLike;
  on?(event: string, handler: (...args: unknown[]) => void): unknown;
}

export interface ConsoleAgentTurnOutcome {
  /** completed=正常完成；interrupted=中断但有部分文本；timeout=超时；error=报错；empty=没产出文本 */
  status: 'completed' | 'interrupted' | 'timeout' | 'error' | 'empty';
  text?: string;
}

export interface ConsoleAgentSessionPort {
  ensure(actor: ConsoleAgentActor): Promise<ConsoleAgentSessionRecord>;
  reset(actor: ConsoleAgentActor): Promise<ConsoleAgentSessionRecord>;
  runTurn(input: {
    sessionId: string;
    prompt: string;
    timeoutMs: number;
  }): Promise<ConsoleAgentTurnOutcome>;
  /** 把系统通知注入会话上下文（不唤醒新回合）；可选，便于测试假实现 */
  injectContext?(sessionId: string, text: string): Promise<void>;
}

export interface ConsoleAgentSessionOptions {
  workspaceRoot: string;
  agentPreset: string;
  store: ConsoleAgentStore;
  logger?: (line: string) => void;
  now?: () => number;
}

/** 从 session/event 里取助手回复正文（与患者/顾问会话同一套解析） */
export function extractAssistantText(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const e = event as {
    type?: unknown;
    data?: { message?: { content?: unknown } };
  };
  if (e.type !== 'assistant/message') return undefined;
  const blocks = e.data?.message?.content;
  if (!Array.isArray(blocks)) return undefined;
  const parts: string[] = [];
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  const text = parts.join('').trim();
  return text === '' ? undefined : text;
}

/** 等价于 dsh-llm 的 createUserMessage：注入上下文但不唤醒回合 */
function makeUserMessage(text: string): unknown {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function sessionIdOf(session: unknown): string | undefined {
  if (typeof session !== 'object' || session === null) return undefined;
  const header = (session as { header?: { id?: unknown } }).header;
  return typeof header?.id === 'string' ? header.id : undefined;
}

/** 会话 id / 工作区目录段清洗：只保留安全字符，避免路径穿越 */
function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
  return cleaned === '' ? 'x' : cleaned;
}

interface TurnWait {
  resolve(outcome: ConsoleAgentTurnOutcome): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
  abort: AbortController;
  baseline: number;
  turn?: number;
  lastText?: string;
  interrupted?: boolean;
}

export class ConsoleAgentSessionAdapter implements ConsoleAgentSessionPort {
  private readonly ctx: ConsoleAgentSessionContext;
  private readonly options: ConsoleAgentSessionOptions;
  private readonly pendingEnsure = new Map<string, Promise<ConsoleAgentSessionRecord>>();
  private readonly lastTurn = new Map<string, number>();
  private readonly waits = new Map<string, TurnWait>();
  private subscribed = false;
  private resets = 0;

  constructor(ctx: ConsoleAgentSessionContext, options: ConsoleAgentSessionOptions) {
    this.ctx = ctx;
    this.options = options;
  }

  private baseSessionId(actor: ConsoleAgentActor): string {
    return `zhiban-admin-${safeSegment(actor.tenantId)}-${safeSegment(actor.accountId)}`;
  }

  private baseWorkspace(actor: ConsoleAgentActor): string {
    return join(
      this.options.workspaceRoot,
      safeSegment(actor.tenantId),
      safeSegment(actor.accountId),
    );
  }

  private log(line: string): void {
    this.options.logger?.(line);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  async ensure(actor: ConsoleAgentActor): Promise<ConsoleAgentSessionRecord> {
    const existing = this.options.store.getSession(actor.tenantId, actor.accountId);
    if (existing) return existing;
    const key = `${actor.tenantId}:${actor.accountId}`;
    const inflight = this.pendingEnsure.get(key);
    if (inflight) return inflight;
    const task = this.createRecord(actor, this.baseSessionId(actor), this.baseWorkspace(actor), {
      reuseIfExists: true,
    }).finally(() => {
      this.pendingEnsure.delete(key);
    });
    this.pendingEnsure.set(key, task);
    return task;
  }

  /** 清空上下文：新建一条全新会话并覆盖记录；旧会话不再复用 */
  async reset(actor: ConsoleAgentActor): Promise<ConsoleAgentSessionRecord> {
    const suffix = `${this.now()}_${++this.resets}`;
    return this.createRecord(
      actor,
      `${this.baseSessionId(actor)}-r${suffix}`,
      `${this.baseWorkspace(actor)}-r${suffix}`,
      { reuseIfExists: false },
    );
  }

  private async createRecord(
    actor: ConsoleAgentActor,
    requestedSessionId: string,
    workspacePath: string,
    options: { reuseIfExists: boolean },
  ): Promise<ConsoleAgentSessionRecord> {
    await mkdir(workspacePath, { recursive: true });
    await writeFile(join(workspacePath, 'AGENTS.md'), buildConsoleAdminAgentsMd(), 'utf8');

    let sessionId = requestedSessionId;
    let resolved = false;
    if (options.reuseIfExists) {
      try {
        const result = await this.ctx.sessionController.resolveAgent(requestedSessionId);
        resolved = !('error' in result);
      } catch {
        resolved = false;
      }
    }
    if (!resolved) {
      const created = await this.ctx.sessionController.create({
        sessionId: requestedSessionId,
        cwd: workspacePath,
        ...(this.options.agentPreset ? { agentPreset: this.options.agentPreset } : {}),
      });
      sessionId = created.sessionId;
    }

    const record: ConsoleAgentSessionRecord = {
      tenantId: actor.tenantId,
      accountId: actor.accountId,
      sessionId,
      workspacePath,
      createdAt: this.now(),
    };
    this.options.store.saveSession(record);
    this.log(
      `管理会话就绪 account=${tailId(actor.accountId)} session=${tailId(sessionId)}`,
    );
    return record;
  }

  async injectContext(sessionId: string, text: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId);
    if ('error' in resolved) throw new Error('ADMIN_AGENT_UNAVAILABLE');
    if (typeof resolved.agent.inject !== 'function') throw new Error('ADMIN_INJECT_UNAVAILABLE');
    resolved.agent.inject(makeUserMessage(text));
  }

  async runTurn(input: {
    sessionId: string;
    prompt: string;
    timeoutMs: number;
  }): Promise<ConsoleAgentTurnOutcome> {
    this.subscribe();
    if (this.waits.has(input.sessionId)) throw new Error('ADMIN_TURN_IN_PROGRESS');
    return await new Promise<ConsoleAgentTurnOutcome>((resolve, reject) => {
      const baseline = this.lastTurn.get(input.sessionId) ?? 0;
      const wait: TurnWait = {
        resolve,
        reject,
        abort: new AbortController(),
        baseline,
      };
      this.waits.set(input.sessionId, wait);

      const timer = setTimeout(() => {
        if (this.waits.get(input.sessionId) !== wait) return;
        this.waits.delete(input.sessionId);
        wait.timer = undefined;
        wait.abort.abort();
        wait.resolve({
          status: 'timeout',
          ...(wait.lastText !== undefined ? { text: wait.lastText } : {}),
        });
      }, input.timeoutMs);
      wait.timer = timer;
      timer.unref?.();

      this.ctx.sessionController
        .prompt(
          {
            requestId: randomUUID(),
            sessionId: input.sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: input.prompt }],
          },
          wait.abort.signal,
        )
        .catch((error: unknown) => {
          if (this.waits.get(input.sessionId) !== wait) return;
          clearTimeout(timer);
          this.waits.delete(input.sessionId);
          wait.reject(error instanceof Error ? error : new Error('CONSOLE_AGENT_PROMPT_FAILED'));
        });
    });
  }

  private subscribe(): void {
    if (this.subscribed) return;
    this.subscribed = true;
    this.ctx.on?.('session/event', (session: unknown, event: unknown) => {
      const sessionId = sessionIdOf(session);
      if (!sessionId) return;
      const wait = this.waits.get(sessionId);
      if (!wait) return;

      const type =
        typeof event === 'object' && event !== null
          ? (event as { type?: unknown }).type
          : undefined;
      const data =
        typeof event === 'object' && event !== null
          ? (
              event as {
                data?: { turn?: number; reason?: { kind?: string }; interrupted?: boolean };
              }
            ).data
          : undefined;
      const turn = typeof data?.turn === 'number' ? data.turn : undefined;
      const isStale = (): boolean => {
        if (wait.turn !== undefined) {
          return turn !== undefined && turn !== wait.turn;
        }
        return turn !== undefined && turn <= wait.baseline;
      };

      if (type === 'turn/start') {
        if (isStale()) return;
        if (turn !== undefined) {
          this.lastTurn.set(sessionId, Math.max(this.lastTurn.get(sessionId) ?? 0, turn));
          if (wait.turn === undefined) wait.turn = turn;
        }
        wait.lastText = undefined;
        return;
      }
      if (type === 'assistant/message') {
        if (isStale()) return;
        if (wait.turn === undefined && turn !== undefined) wait.turn = turn;
        const text = extractAssistantText(event);
        if (text !== undefined) wait.lastText = text;
        if (data?.interrupted === true) wait.interrupted = true;
        return;
      }
      if (type === 'turn/end') {
        if (isStale()) return;
        this.waits.delete(sessionId);
        if (wait.timer) clearTimeout(wait.timer);
        if (turn !== undefined) {
          this.lastTurn.set(sessionId, Math.max(this.lastTurn.get(sessionId) ?? 0, turn));
        }
        const kind = data?.reason?.kind;
        if (kind === 'completed') {
          if (wait.lastText !== undefined) {
            wait.resolve({ status: 'completed', text: wait.lastText });
          } else {
            wait.resolve({ status: 'empty' });
          }
          return;
        }
        if (wait.lastText !== undefined) {
          wait.resolve({
            status: wait.interrupted ? 'interrupted' : 'error',
            text: wait.lastText,
          });
          return;
        }
        wait.resolve({ status: 'error' });
      }
    });
  }
}
