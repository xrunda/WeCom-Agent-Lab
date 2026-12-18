/**
 * zhiban-console-agent DSH 插件入口（OPS-M1 / #321）。
 *
 * 装配：打开管理会话/消息/操作领域存储 → DSH 会话适配器 → 本轮工具运行上下文 →
 * 回合服务 → provide `zhibanConsoleAgent`。具体业务工具（OPS-02/03）与此插件
 * 注册的工具由后续工作包接入；本插件没有 Secret。
 */
import type { Domain, DomainSpec } from '@deepseek-ai/dsh-storage-domain';

import { tailId } from '../../src/c2/redact.ts';
import type {
  ConsoleAgentApi,
  ConsoleAgentAuditEvent,
  ConsoleAgentAuditSink,
} from '../../src/p1/console-agent/types.ts';
import {
  ConsoleAgentActionManager,
  type ConsoleAgentPatientActionPort,
} from '../../src/p1/console-agent/actions.ts';
import { JsonlQuestionLogWriter } from '../../src/p1/console-agent/question-log.ts';
import { buildConsoleAgentActionTools } from '../../src/p1/console-agent/action-tools.ts';
import { ConsoleAgentTurnRegistry } from '../../src/p1/console-agent/runtime.ts';
import {
  buildConsoleAgentTools,
  type ConsoleAgentPatientPort,
  type ConsoleAgentWecomAdminPort,
} from '../../src/p1/console-agent/tools.ts';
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
      const audit = (event: ConsoleAgentAuditEvent) => {
        const sink = ctx.get<ConsoleAgentAuditSink>('zhibanConsoleAudit');
        if (sink?.append) {
          try {
            sink.append(event);
          } catch {
            log(`管理 Agent 审计写入失败 target=${event.targetId ?? '-'}`);
          }
          return;
        }
        // 审计端口（OPS-04）未安装时降级：只记动作目标与结果枚举，不写正文
        const outcome =
          typeof event.detail?.outcome === 'string' ? event.detail.outcome : '-';
        log(`管理 Agent 事件 ${event.action} target=${event.targetId ?? '-'} outcome=${outcome}`);
      };
      const actionManager = new ConsoleAgentActionManager({
        store,
        patient: () => ctx.get<ConsoleAgentPatientActionPort>('zhibanPatient'),
        wecomAdmin: () => ctx.get<ConsoleAgentWecomAdminPort>('zhibanWecomAdmin'),
        audit,
        notifySession: async (sessionId, text) => {
          if (sessions.injectContext) await sessions.injectContext(sessionId, text);
        },
        now: () => Date.now(),
        actionTtlMs: config.actionTtlMs,
        logger: log,
      });
      const questionLogWriter = new JsonlQuestionLogWriter(config.questionLogPath, {
        onError: (errorName) => log(`问题日志写入失败：${errorName}`),
      });
      const service = new ConsoleAgentService({
        store,
        sessions,
        registry,
        turnTimeoutMs: config.turnTimeoutMs,
        maxConcurrentTurns: config.maxConcurrentTurns,
        historyLimit: config.historyLimit,
        actionTtlMs: config.actionTtlMs,
        actions: actionManager,
        questionLog: (entry) => questionLogWriter.append(entry),
        logger: log,
      });
      const api: ConsoleAgentApi = service;
      ctx.provide('zhibanConsoleAgent', api);

      const toolDeps = {
        runtime: registry,
        patient: () => ctx.get<ConsoleAgentPatientPort>('zhibanPatient'),
        wecomAdmin: () => ctx.get<ConsoleAgentWecomAdminPort>('zhibanWecomAdmin'),
        audit,
      };
      const tools = [
        ...buildConsoleAgentTools(toolDeps),
        ...buildConsoleAgentActionTools({ ...toolDeps, actions: actionManager }),
      ];
      for (const tool of tools) ctx.tools.register(tool);
      log(`已就绪：zhibanConsoleAgent 服务已提供，已注册 ${tools.length} 个管理工具`);

      return async () => {
        registry.clear();
        await store.flush();
        await questionLogWriter.flush();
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
