/**
 * 控制台管理 Agent 回合服务（OPS-M1 / #321）。
 *
 * 负责：会话串行/并发限制 → DSH 会话回合 → 捕获助手文本与待确认操作 →
 * 历史消息持久化。具体业务工具由 OPS-02/03 注册并通过 toolRuntime 取上下文。
 */
import { tailId } from '../../src/c2/redact.ts';
import { newId } from '../../src/p1/ids.ts';
import {
  buildConsoleAdminPrompt,
} from '../../src/p1/console-agent/persona.ts';
import {
  buildConsoleAgentQuestionLogEntry,
  type ConsoleAgentQuestionLogEntry,
} from '../../src/p1/console-agent/question-log.ts';
import type { ConsoleAgentTurnRegistry } from '../../src/p1/console-agent/runtime.ts';
import type {
  ConsoleAgentActionResult,
  ConsoleAgentActor,
  ConsoleAgentApi,
  ConsoleAgentMessage,
  ConsoleAgentMessageRecord,
  ConsoleAgentPageContext,
  ConsoleAgentPendingAction,
  ConsoleAgentToolCallRecord,
  ConsoleAgentTurnResult,
  ConsoleAgentTurnStatus,
} from '../../src/p1/console-agent/types.ts';
import type { ConsoleAgentActionManager } from '../../src/p1/console-agent/actions.ts';
import type { ConsoleAgentStore } from './domain.ts';
import type {
  ConsoleAgentSessionPort,
  ConsoleAgentTurnOutcome,
} from './sessions.ts';

export interface ConsoleAgentServiceOptions {
  store: ConsoleAgentStore;
  sessions: ConsoleAgentSessionPort;
  registry: ConsoleAgentTurnRegistry;
  turnTimeoutMs: number;
  maxConcurrentTurns: number;
  historyLimit: number;
  actionTtlMs: number;
  actions?: ConsoleAgentActionManager;
  /** 问题日志回调（best-effort；不得影响回复） */
  questionLog?: (entry: ConsoleAgentQuestionLogEntry) => void | Promise<void>;
  now?: () => number;
  logger?: (line: string) => void;
}

export class ConsoleAgentService implements ConsoleAgentApi {
  readonly toolRuntime: ConsoleAgentTurnRegistry;
  readonly actionTtlMs: number;
  private readonly store: ConsoleAgentStore;
  private readonly sessions: ConsoleAgentSessionPort;
  private readonly registry: ConsoleAgentTurnRegistry;
  private readonly turnTimeoutMs: number;
  private readonly maxConcurrentTurns: number;
  private readonly historyLimit: number;
  private readonly actions?: ConsoleAgentActionManager;
  private readonly questionLog?: (entry: ConsoleAgentQuestionLogEntry) => void | Promise<void>;
  private readonly now: () => number;
  private readonly logger?: (line: string) => void;
  private readonly inflightAccounts = new Set<string>();
  private readonly lastMessageAt = new Map<string, number>();
  private activeTurns = 0;

  constructor(options: ConsoleAgentServiceOptions) {
    this.store = options.store;
    this.sessions = options.sessions;
    this.registry = options.registry;
    this.toolRuntime = options.registry;
    this.turnTimeoutMs = options.turnTimeoutMs;
    this.maxConcurrentTurns = options.maxConcurrentTurns;
    this.historyLimit = options.historyLimit;
    this.actionTtlMs = options.actionTtlMs;
    this.actions = options.actions;
    this.questionLog = options.questionLog;
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
  }

  private log(line: string): void {
    this.logger?.(line);
  }

  private accountKey(actor: ConsoleAgentActor): string {
    return `${actor.tenantId}:${actor.accountId}`;
  }

  private validateActor(actor: ConsoleAgentActor): void {
    if (!actor.tenantId || !actor.accountId) throw new Error('INVALID_ACTOR');
  }

  /** 消息时间严格递增：同一毫秒/时钟回拨时也能保持历史顺序 */
  private nextMessageAt(actor: ConsoleAgentActor): number {
    const key = this.accountKey(actor);
    const current = this.now();
    const previous = this.lastMessageAt.get(key);
    const at = previous !== undefined && current <= previous ? previous + 1 : current;
    this.lastMessageAt.set(key, at);
    return at;
  }

  private async writeQuestionLog(input: {
    at: number;
    actor: ConsoleAgentActor;
    text: string;
    pageContext?: ConsoleAgentPageContext;
    status: ConsoleAgentTurnStatus;
    toolCalls?: ConsoleAgentToolCallRecord[];
    pendingActionKinds?: Array<ConsoleAgentPendingAction['kind']>;
    reply?: string | null;
  }): Promise<void> {
    if (!this.questionLog) return;
    try {
      const entry = buildConsoleAgentQuestionLogEntry(input);
      await this.questionLog(entry);
    } catch (error) {
      this.log(`问题日志写入失败：${error instanceof Error ? error.name : 'UNKNOWN'}`);
    }
  }

  private async busyResult(
    actor: ConsoleAgentActor,
    error: string,
    text: string,
    pageContext?: ConsoleAgentPageContext,
  ): Promise<ConsoleAgentTurnResult> {
    const existing = this.store.getSession(actor.tenantId, actor.accountId);
    await this.writeQuestionLog({
      at: this.now(),
      actor,
      text,
      ...(pageContext ? { pageContext } : {}),
      status: 'busy',
      toolCalls: [],
      pendingActionKinds: [],
      reply: null,
    });
    return {
      sessionId: existing?.sessionId ?? '',
      status: 'busy',
      reply: null,
      pendingActions: [],
      error,
    };
  }

  private mapOutcome(outcome: ConsoleAgentTurnOutcome): {
    status: ConsoleAgentTurnStatus;
    reply: string | null;
    error?: string;
  } {
    const text = outcome.text?.trim() ?? '';
    const reply = text === '' ? null : text;
    switch (outcome.status) {
      case 'completed':
        return { status: 'completed', reply };
      case 'timeout':
        return { status: 'timeout', reply, error: '回复超时，请稍后重试' };
      case 'empty':
        return { status: 'empty', reply: null, error: '没有生成回复，请换个说法再试' };
      case 'interrupted':
        return {
          status: 'error',
          reply,
          error: '回复被中断，内容可能不完整',
        };
      case 'error':
      default:
        return { status: 'error', reply, error: '管理助手处理失败，请稍后重试' };
    }
  }

  async sendMessage(input: {
    actor: ConsoleAgentActor;
    text: string;
    pageContext?: ConsoleAgentPageContext;
  }): Promise<ConsoleAgentTurnResult> {
    const actor = input.actor;
    this.validateActor(actor);
    const text = input.text.trim();
    if (text === '') throw new Error('EMPTY_TEXT');
    if (text.length > 2000) throw new Error('TEXT_TOO_LONG');

    const key = this.accountKey(actor);
    if (this.inflightAccounts.has(key)) {
      return this.busyResult(actor, '上一条还在处理，请稍后重试', text, input.pageContext);
    }
    if (this.activeTurns >= this.maxConcurrentTurns) {
      return this.busyResult(actor, '当前管理助手繁忙，请稍后重试', text, input.pageContext);
    }

    this.inflightAccounts.add(key);
    this.activeTurns += 1;
    let sessionId = '';
    let startedTurn = false;
    let pendingActions: ConsoleAgentPendingAction[] = [];
    try {
      const record = await this.sessions.ensure(actor);
      sessionId = record.sessionId;
      this.registry.start(sessionId, actor, input.pageContext);
      startedTurn = true;

      const startedAt = this.nextMessageAt(actor);
      const userRecord: ConsoleAgentMessageRecord = {
        id: newId('msg', startedAt),
        tenantId: actor.tenantId,
        accountId: actor.accountId,
        role: 'user',
        text,
        at: startedAt,
        sessionId,
      };
      this.store.appendMessage(userRecord);

      const outcome = await this.sessions.runTurn({
        sessionId,
        prompt: buildConsoleAdminPrompt(text, input.pageContext),
        timeoutMs: this.turnTimeoutMs,
      });
      pendingActions = this.registry.pendingActions(sessionId);
      const mapped = this.mapOutcome(outcome);
      const finishedAt = this.nextMessageAt(actor);
      if (mapped.reply !== null) {
        const assistantRecord: ConsoleAgentMessageRecord = {
          id: newId('msg', finishedAt),
          tenantId: actor.tenantId,
          accountId: actor.accountId,
          role: 'assistant',
          text: mapped.reply,
          at: finishedAt,
          sessionId,
        };
        this.store.appendMessage(assistantRecord);
      }
      const result: ConsoleAgentTurnResult = {
        sessionId,
        status: mapped.status,
        reply: mapped.reply,
        pendingActions,
        ...(mapped.error ? { error: mapped.error } : {}),
      };
      await this.writeQuestionLog({
        at: this.now(),
        actor,
        text,
        ...(input.pageContext ? { pageContext: input.pageContext } : {}),
        status: mapped.status,
        toolCalls: this.registry.toolCalls(sessionId),
        pendingActionKinds: pendingActions.map((item) => item.kind),
        reply: mapped.reply,
      });
      this.log(
        `管理回合完成 account=${tailId(actor.accountId)} status=${mapped.status}` +
          `${pendingActions.length > 0 ? ` pending=${pendingActions.length}` : ''}`,
      );
      return result;
    } catch (error) {
      pendingActions = sessionId ? this.registry.pendingActions(sessionId) : [];
      const name = error instanceof Error ? error.name : 'UNKNOWN';
      this.log(
        `管理回合失败 account=${tailId(actor.accountId)}` +
          `${sessionId ? ` session=${tailId(sessionId)}` : ''}：${name}`,
      );
      await this.writeQuestionLog({
        at: this.now(),
        actor,
        text,
        ...(input.pageContext ? { pageContext: input.pageContext } : {}),
        status: 'error',
        toolCalls: sessionId ? this.registry.toolCalls(sessionId) : [],
        pendingActionKinds: pendingActions.map((item) => item.kind),
        reply: null,
      });
      return {
        sessionId,
        status: 'error',
        reply: null,
        pendingActions,
        error: '管理助手暂时不可用，请稍后重试',
      };
    } finally {
      if (startedTurn) this.registry.finish(sessionId);
      this.inflightAccounts.delete(key);
      this.activeTurns -= 1;
    }
  }

  async history(input: {
    actor: ConsoleAgentActor;
    limit?: number;
  }): Promise<ConsoleAgentMessage[]> {
    this.validateActor(input.actor);
    const requested = input.limit ?? this.historyLimit;
    const limit = Number.isFinite(requested)
      ? Math.min(100, Math.max(1, Math.trunc(requested)))
      : this.historyLimit;
    return this.store
      .listMessages(input.actor.tenantId, input.actor.accountId, limit)
      .map((item) => ({
        id: item.id,
        role: item.role,
        text: item.text,
        at: item.at,
      }));
  }

  async confirmAction(input: {
    actor: ConsoleAgentActor;
    actionId: string;
  }): Promise<ConsoleAgentActionResult> {
    this.validateActor(input.actor);
    if (!this.actions) throw new Error('ACTIONS_UNAVAILABLE');
    return this.actions.confirm(input.actor, input.actionId);
  }

  async cancelAction(input: {
    actor: ConsoleAgentActor;
    actionId: string;
  }): Promise<ConsoleAgentActionResult> {
    this.validateActor(input.actor);
    if (!this.actions) throw new Error('ACTIONS_UNAVAILABLE');
    return this.actions.cancel(input.actor, input.actionId);
  }

  async reset(input: { actor: ConsoleAgentActor }): Promise<void> {
    this.validateActor(input.actor);
    const actor = input.actor;
    await this.sessions.reset(actor);
    await this.store.deleteMessages(actor.tenantId, actor.accountId);
    await this.store.flush();
    this.lastMessageAt.delete(this.accountKey(actor));
    this.log(`管理会话已重置 account=${tailId(actor.accountId)}`);
  }
}
