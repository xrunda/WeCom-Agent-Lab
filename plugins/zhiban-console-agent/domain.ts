/**
 * zhiban-console-agent 的 DSH 领域存储（OPS-M1 / #321）。
 *
 * 表：sessions（账号→管理会话）、messages（历史消息）、actions（待确认操作骨架，
 * OPS-03 在其上实现状态机）。沿用「内存镜像 + 串行落盘」模式。
 */
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import type { Domain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';

import type {
  ConsoleAgentActionRecord,
  ConsoleAgentMessageRecord,
  ConsoleAgentSessionRecord,
} from '../../src/p1/console-agent/types.ts';

export const consoleAgentDomain = defineDomain({
  name: 'zhiban_console_agent',
  version: 1,
  tables: {
    sessions: domainTable(
      z
        .object({
          tenantId: z.string().min(1),
          accountId: z.string().min(1),
          sessionId: z.string().min(1),
        })
        .passthrough(),
    ),
    messages: domainTable(
      z
        .object({
          id: z.string().min(1),
          tenantId: z.string().min(1),
          accountId: z.string().min(1),
        })
        .passthrough(),
    ),
    actions: domainTable(
      z
        .object({
          id: z.string().min(1),
          tenantId: z.string().min(1),
          accountId: z.string().min(1),
        })
        .passthrough(),
    ),
  },
});

export type ConsoleAgentDomainHandle = Domain<typeof consoleAgentDomain>;
export type ConsoleAgentTable = 'sessions' | 'messages' | 'actions';

export interface ConsoleAgentSnapshot {
  sessions: ConsoleAgentSessionRecord[];
  messages: ConsoleAgentMessageRecord[];
  actions: ConsoleAgentActionRecord[];
}

export interface ConsoleAgentBackend {
  load(): ConsoleAgentSnapshot;
  put(table: ConsoleAgentTable, key: string, value: unknown): Promise<void>;
  delete(table: ConsoleAgentTable, key: string): Promise<boolean>;
}

interface AnyTable {
  entries(): IterableIterator<[string, unknown]>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
}

const TABLES: ConsoleAgentTable[] = ['sessions', 'messages', 'actions'];

export class DomainConsoleAgentBackend implements ConsoleAgentBackend {
  private readonly tables: Record<ConsoleAgentTable, AnyTable>;

  constructor(domain: ConsoleAgentDomainHandle) {
    this.tables = {
      sessions: domain.table('sessions') as unknown as AnyTable,
      messages: domain.table('messages') as unknown as AnyTable,
      actions: domain.table('actions') as unknown as AnyTable,
    };
  }

  load(): ConsoleAgentSnapshot {
    const values = <T>(table: ConsoleAgentTable): T[] =>
      [...this.tables[table].entries()].map(([, value]) => value as T);
    return {
      sessions: values<ConsoleAgentSessionRecord>('sessions'),
      messages: values<ConsoleAgentMessageRecord>('messages'),
      actions: values<ConsoleAgentActionRecord>('actions'),
    };
  }

  put(table: ConsoleAgentTable, key: string, value: unknown): Promise<void> {
    return this.tables[table].put(key, value);
  }

  delete(table: ConsoleAgentTable, key: string): Promise<boolean> {
    return this.tables[table].delete(key);
  }
}

/** 测试用内存后端 */
export class MemoryConsoleAgentBackend implements ConsoleAgentBackend {
  readonly data: Record<ConsoleAgentTable, Map<string, unknown>> = {
    sessions: new Map(),
    messages: new Map(),
    actions: new Map(),
  };

  load(): ConsoleAgentSnapshot {
    const get = <T>(table: ConsoleAgentTable): T[] =>
      [...this.data[table].values()].map((value) => structuredClone(value as T));
    return {
      sessions: get<ConsoleAgentSessionRecord>('sessions'),
      messages: get<ConsoleAgentMessageRecord>('messages'),
      actions: get<ConsoleAgentActionRecord>('actions'),
    };
  }

  async put(table: ConsoleAgentTable, key: string, value: unknown): Promise<void> {
    this.data[table].set(key, structuredClone(value));
  }

  async delete(table: ConsoleAgentTable, key: string): Promise<boolean> {
    return this.data[table].delete(key);
  }
}

export function sessionKeyOf(tenantId: string, accountId: string): string {
  return `${tenantId}:${accountId}`;
}

export class ConsoleAgentStore {
  private readonly sessions = new Map<string, ConsoleAgentSessionRecord>();
  private readonly messages = new Map<string, ConsoleAgentMessageRecord>();
  private readonly actions = new Map<string, ConsoleAgentActionRecord>();
  private readonly backend?: ConsoleAgentBackend;
  private chain: Promise<void> = Promise.resolve();

  constructor(backend?: ConsoleAgentBackend) {
    this.backend = backend;
    if (!backend) return;
    const snapshot = backend.load();
    for (const record of snapshot.sessions) {
      this.sessions.set(sessionKeyOf(record.tenantId, record.accountId), record);
    }
    for (const record of snapshot.messages) this.messages.set(record.id, record);
    for (const record of snapshot.actions) this.actions.set(record.id, record);
  }

  // ---------- 会话记录 ----------

  getSession(tenantId: string, accountId: string): ConsoleAgentSessionRecord | undefined {
    return this.sessions.get(sessionKeyOf(tenantId, accountId));
  }

  saveSession(record: ConsoleAgentSessionRecord): void {
    const key = sessionKeyOf(record.tenantId, record.accountId);
    this.sessions.set(key, record);
    if (!this.backend) return;
    const copy = structuredClone(record);
    this.chain = this.chain.then(() => this.backend!.put('sessions', key, copy));
  }

  listSessions(): ConsoleAgentSessionRecord[] {
    return [...this.sessions.values()].map((record) => structuredClone(record));
  }

  // ---------- 消息历史 ----------

  appendMessage(record: ConsoleAgentMessageRecord): void {
    this.messages.set(record.id, record);
    if (!this.backend) return;
    const copy = structuredClone(record);
    this.chain = this.chain.then(() => this.backend!.put('messages', record.id, copy));
  }

  /** 按时间升序返回某账号最近 limit 条消息（副本） */
  listMessages(tenantId: string, accountId: string, limit: number): ConsoleAgentMessageRecord[] {
    if (limit <= 0) return [];
    return [...this.messages.values()]
      .filter((item) => item.tenantId === tenantId && item.accountId === accountId)
      .sort((a, b) => a.at - b.at)
      .slice(-limit)
      .map((item) => structuredClone(item));
  }

  async deleteMessages(tenantId: string, accountId: string): Promise<void> {
    const ids = [...this.messages.values()]
      .filter((item) => item.tenantId === tenantId && item.accountId === accountId)
      .map((item) => item.id);
    for (const id of ids) this.messages.delete(id);
    if (!this.backend || ids.length === 0) return;
    const backend = this.backend;
    this.chain = this.chain.then(async () => {
      for (const id of ids) await backend.delete('messages', id);
    });
    await this.chain;
  }

  // ---------- 待确认操作（OPS-03 使用） ----------

  getAction(id: string): ConsoleAgentActionRecord | undefined {
    const record = this.actions.get(id);
    return record ? structuredClone(record) : undefined;
  }

  saveAction(record: ConsoleAgentActionRecord): void {
    this.actions.set(record.id, record);
    if (!this.backend) return;
    const copy = structuredClone(record);
    this.chain = this.chain.then(() => this.backend!.put('actions', record.id, copy));
  }

  listActions(tenantId?: string, accountId?: string): ConsoleAgentActionRecord[] {
    return [...this.actions.values()]
      .filter(
        (item) =>
          (tenantId === undefined || item.tenantId === tenantId) &&
          (accountId === undefined || item.accountId === accountId),
      )
      .map((item) => structuredClone(item));
  }

  flush(): Promise<void> {
    return this.chain;
  }
}
