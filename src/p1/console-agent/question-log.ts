/**
 * 管理 Agent 问题日志（OPS-M1 / #335）。
 *
 * 与审计日志分离：审计不落对话正文；这里按轮记录产品侧的用户问题与结果信号，
 * 供离线汇总重复问题 / 疑似未支持需求。写入失败必须 best-effort，不能影响回复。
 */
import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import type {
  ConsoleAgentActor,
  ConsoleAgentPageContext,
  ConsoleAgentPendingAction,
  ConsoleAgentToolCallRecord,
  ConsoleAgentTurnStatus,
} from './types.ts';

export interface ConsoleAgentQuestionLogToolCall {
  name: string;
  status: ConsoleAgentToolCallRecord['status'];
}

export interface ConsoleAgentQuestionLogPageContext {
  path?: string;
  patientId?: string;
}

export interface ConsoleAgentQuestionLogEntry {
  at: number;
  tenantId: string;
  accountId: string;
  role: ConsoleAgentActor['role'];
  /** 脱敏后的用户问题原文（非空） */
  text: string;
  /** 只保留最小页面上下文，不含 patientName */
  pageContext?: ConsoleAgentQuestionLogPageContext;
  status: ConsoleAgentTurnStatus;
  toolCalls: ConsoleAgentQuestionLogToolCall[];
  pendingActionKinds: Array<ConsoleAgentPendingAction['kind']>;
  likelyUnsupported: boolean;
  unsupportedReason?: string;
}

export interface BuildQuestionLogEntryInput {
  at: number;
  actor: ConsoleAgentActor;
  text: string;
  pageContext?: ConsoleAgentPageContext;
  status: ConsoleAgentTurnStatus;
  toolCalls?: ConsoleAgentToolCallRecord[];
  pendingActionKinds?: Array<ConsoleAgentPendingAction['kind']>;
  /** 仅用于计算 likelyUnsupported，不写入日志条目 */
  reply?: string | null;
}

const REFUSAL_REPLY_PATTERN =
  /(这个我目前做不了|做不了|做不到|不支持|暂不支持|无法(?:完成|处理|执行|修改|提供|查询|帮你)|不能(?:完成|处理|执行|修改|提供|帮你)|没有(?:这个|该|相关)?(?:能力|功能|权限)|不在(?:我的)?能力范围|超出(?:我的)?能力)/;

/** 脱敏用户问题文本；保留足够语义用于聚合重复问题，不保留完整敏感值 */
export function redactQuestionText(text: string): string {
  return text
    .trim()
    // Bearer / Authorization 值
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [已脱敏]')
    // 常见英文 key=value
    .replace(
      /(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization)\b\s*[:=：]\s*)(?:"[^"]*"|'[^']*'|[^\s,;，；]+)/gi,
      '$1[已脱敏]',
    )
    // 常见 Token 形态（无 key= 时）
    .replace(/\b(?:sk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, '[TOKEN已脱敏]')
    // 中文密码/口令/密钥/令牌
    .replace(
      /((?:密码|口令|密钥|令牌)\s*(?:为|是|[:=：])\s*)(?:"[^"]*"|'[^']*'|[^\s,，;；。]+)/g,
      '$1[已脱敏]',
    )
    // 完整外部联系人 id（wm 开头）
    .replace(/\bwm[0-9A-Za-z_-]{8,}/g, '[外部联系人ID]')
    // 身份证号（18 位，末位可 X）
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[身份证号]')
    // 中国大陆手机号
    .replace(/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g, '[手机号]');
}

/** 只保留最小页面上下文，明确丢弃 patientName */
export function sanitizePageContext(
  pageContext?: ConsoleAgentPageContext,
): ConsoleAgentQuestionLogPageContext | undefined {
  if (!pageContext) return undefined;
  const path = pageContext.path?.trim();
  const patientId = pageContext.patientId?.trim();
  const safe: ConsoleAgentQuestionLogPageContext = {
    ...(path ? { path } : {}),
    ...(patientId ? { patientId } : {}),
  };
  return Object.keys(safe).length > 0 ? safe : undefined;
}

/** 离线聚合用的轻量归一化：去首尾/合并空白、去常见标点、忽略大小写 */
export function normalizeQuestionText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[，。！？、；：,.!?;:'"“”‘’（）()【】\[\]{}…]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 保守启发式：无工具调用 + 正常完成 + 明确拒绝/做不了措辞才标记 */
export function detectLikelyUnsupported(input: {
  status: ConsoleAgentTurnStatus;
  toolCalls: ConsoleAgentToolCallRecord[];
  reply?: string | null;
}): { likelyUnsupported: boolean; unsupportedReason?: string } {
  if (input.status !== 'completed') return { likelyUnsupported: false };
  if (input.toolCalls.length > 0) return { likelyUnsupported: false };
  const reply = input.reply?.trim() ?? '';
  if (reply === '' || !REFUSAL_REPLY_PATTERN.test(reply)) {
    return { likelyUnsupported: false };
  }
  return {
    likelyUnsupported: true,
    unsupportedReason: 'no_tool_refusal_reply',
  };
}

export function buildConsoleAgentQuestionLogEntry(
  input: BuildQuestionLogEntryInput,
): ConsoleAgentQuestionLogEntry {
  const toolCalls = (input.toolCalls ?? []).map((item) => ({
    name: item.name,
    status: item.status,
  }));
  const pendingActionKinds = Array.from(new Set(input.pendingActionKinds ?? []));
  const signal = detectLikelyUnsupported({
    status: input.status,
    toolCalls,
    reply: input.reply,
  });
  const pageContext = sanitizePageContext(input.pageContext);
  return {
    at: input.at,
    tenantId: input.actor.tenantId,
    accountId: input.actor.accountId,
    role: input.actor.role,
    text: redactQuestionText(input.text),
    ...(pageContext ? { pageContext } : {}),
    status: input.status,
    toolCalls,
    pendingActionKinds,
    likelyUnsupported: signal.likelyUnsupported,
    ...(signal.unsupportedReason ? { unsupportedReason: signal.unsupportedReason } : {}),
  };
}

export interface QuestionLogWriterOptions {
  /** 写入失败回调；只允许记录错误类别，不得携带问题正文 */
  onError?: (errorName: string) => void;
}

/**
 * 追加 JSONL 写入器：串行队列保证并发写入不交错；每次失败后恢复队列，
 * 不向调用方抛错。
 */
export class JsonlQuestionLogWriter {
  private readonly path: string;
  private readonly onError?: (errorName: string) => void;
  private chain: Promise<void> = Promise.resolve();

  constructor(path: string, options: QuestionLogWriterOptions = {}) {
    this.path = path;
    this.onError = options.onError;
  }

  append(entry: ConsoleAgentQuestionLogEntry): Promise<void> {
    const line = `${JSON.stringify(entry)}\n`;
    this.chain = this.chain
      .then(async () => {
        await mkdir(dirname(this.path), { recursive: true });
        await appendFile(this.path, line, { encoding: 'utf8', mode: 0o600 });
        await chmod(this.path, 0o600);
      })
      .catch((error: unknown) => {
        try {
          this.onError?.(error instanceof Error ? error.name : 'UNKNOWN');
        } catch {
          // onError 本身也不能影响队列/回复
        }
      });
    return this.chain;
  }

  /** 等待已排队写入完成（测试/停服清理用） */
  async flush(): Promise<void> {
    await this.chain;
  }
}
