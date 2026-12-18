/**
 * zhiban-console-agent 插件配置解析（OPS-M1 / #321）。
 *
 * 配置来自 DSH profile 的插件配置，不从代码读死值；本插件没有任何 Secret。
 */
import { join } from 'node:path';

export interface ConsoleAgentConfigInput {
  tenantId?: unknown;
  workspaceRoot?: unknown;
  agentPreset?: unknown;
  turnTimeoutMs?: unknown;
  maxConcurrentTurns?: unknown;
  historyLimit?: unknown;
  actionTtlMs?: unknown;
  questionLogPath?: unknown;
}

export interface ConsoleAgentConfig {
  tenantId: string;
  workspaceRoot: string;
  agentPreset: string;
  turnTimeoutMs: number;
  maxConcurrentTurns: number;
  historyLimit: number;
  actionTtlMs: number;
  questionLogPath: string;
}

export class ConsoleAgentConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ConsoleAgentConfigError';
    this.code = code;
  }
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConsoleAgentConfigError('CONFIG_REQUIRED', `缺少配置项 ${field}`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string, fallback: string): string {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') {
    throw new ConsoleAgentConfigError('CONFIG_INVALID', `${field} 必须是字符串`);
  }
  return value.trim() || fallback;
}

function boundedInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConsoleAgentConfigError('CONFIG_INVALID', `${field} 需为 ${min}–${max} 的整数`);
  }
  return value;
}

export function parseConsoleAgentConfig(raw: unknown): ConsoleAgentConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConsoleAgentConfigError('CONFIG_INVALID', '插件配置必须是对象');
  }
  const input = raw as ConsoleAgentConfigInput;
  const workspaceRoot = requiredString(input.workspaceRoot, 'workspaceRoot');
  return {
    tenantId: requiredString(input.tenantId, 'tenantId'),
    workspaceRoot,
    agentPreset: optionalString(input.agentPreset, 'agentPreset', 'zhiban-admin'),
    turnTimeoutMs: boundedInt(input.turnTimeoutMs, 'turnTimeoutMs', 5_000, 300_000, 30_000),
    maxConcurrentTurns: boundedInt(input.maxConcurrentTurns, 'maxConcurrentTurns', 1, 8, 2),
    historyLimit: boundedInt(input.historyLimit, 'historyLimit', 1, 100, 30),
    actionTtlMs: boundedInt(input.actionTtlMs, 'actionTtlMs', 10_000, 3_600_000, 600_000),
    questionLogPath: optionalString(
      input.questionLogPath,
      'questionLogPath',
      join(workspaceRoot, 'console-agent-questions.jsonl'),
    ),
  };
}
