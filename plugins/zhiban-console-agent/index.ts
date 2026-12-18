/**
 * zhiban-console-agent DSH 插件入口（OPS-M1 / #321）。
 *
 * 装配：打开管理会话/消息/操作领域存储 → DSH 会话适配器 → 本轮工具运行上下文 →
 * 回合服务 → provide `zhibanConsoleAgent`。具体业务工具（OPS-02/03）与此插件
 * 注册的工具由后续工作包接入；本插件没有 Secret。
 */
import type { Domain, DomainSpec } from '@deepseek-ai/dsh-storage-domain';

import { tailId } from '../../src/c2/redact.ts';
import type { ConsoleAgentApi } from '../../src/p1/console-agent/types.ts';
import { ConsoleAgentTurnRegistry } from '../../src/p1/console-agent/runtime.ts';
import { parseConsoleAgentConfig } from './config.ts';
import {
  ConsoleAgentStore,
  DomainConsoleAgentBackend,
  consoleAgentDomain,
} from './domain.ts';
import {
  ConsoleAgentSessionAdapter,
  type ConsoleAgentSessionControllerLike,
} from './sessions.ts';
import { ConsoleAgentService } from './service.ts';

export const name = 'zhiban-console-agent';

/** storageDomain / sessionController / tools 由宿主提供 */
export const inject = ['storageDomain', 'sessionController', 'tools'];

type EffectCleanup = void | (() => void | Promise<void>);

export interface DshConsoleAgentContext {
  logger?: {
    info?(line: string): void;
    warn?(line: string): void;
    error?(line: string): void;
  };
  effect(fn: () => EffectCleanup | Promise<EffectCleanup>): unknown;
  emit(type: string, data: unknown): unknown;
  provide(name: string, value: unknown): unknown;
  get<T = unknown>(name: string): T | undefined;
  on?(event: string, handler: (...args: unknown[]) => void): unknown;
  storageDomain: {
    open<S extends DomainSpec>(spec: S): Promise<Domain<S>>;
  };
  sessionController: ConsoleAgentSessionControllerLike;
  tools: {
    register(definition: unknown): unknown;
  };
}

export function apply(ctx: DshConsoleAgentContext, rawConfig: unknown): void {
  const config = parseConsoleAgentConfig(rawConfig);
  const log = (line: string): void => ctx.logger?.info?.(`[zhiban-console-agent] ${line}`);

  log(
    `加载配置：租户=${tailId(config.tenantId)} preset=${config.agentPreset} ` +
      `超时=${config.turnTimeoutMs}ms 并发=${config.maxConcurrentTurns} ` +
      `历史=${config.historyLimit} 确认有效期=${config.actionTtlMs}ms`,
  );

  ctx.effect(async () => {
    const domain = await ctx.storageDomain.open(consoleAgentDomain);
    const store = new ConsoleAgentStore(new DomainConsoleAgentBackend(domain));

    try {
      const sessions = new ConsoleAgentSessionAdapter(ctx, {
        workspaceRoot: config.workspaceRoot,
        agentPreset: config.agentPreset,
        store,
        logger: log,
      });
      const registry = new ConsoleAgentTurnRegistry();
      const service = new ConsoleAgentService({
        store,
        sessions,
        registry,
        turnTimeoutMs: config.turnTimeoutMs,
        maxConcurrentTurns: config.maxConcurrentTurns,
        historyLimit: config.historyLimit,
        actionTtlMs: config.actionTtlMs,
        logger: log,
      });
      const api: ConsoleAgentApi = service;
      ctx.provide('zhibanConsoleAgent', api);

      // OPS-02 / OPS-03 将在此处通过 ctx.tools.register 注册管理工具，
      // 工具 handler 通过 service.toolRuntime 按 exec.agent?.id 取本轮上下文。
      log('已就绪：zhibanConsoleAgent 服务已提供（工具由后续工作包注册）');

      return async () => {
        registry.clear();
        await store.flush();
        await domain.close();
        log('已停止并落盘');
      };
    } catch (error) {
      await store.flush();
      await domain.close();
      throw error;
    }
  });
}
