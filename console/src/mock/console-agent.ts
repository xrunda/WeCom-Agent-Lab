/**
 * 控制台运营助手（管理 Agent）mock 数据层（OPS-M1 / #325）。
 *
 * 真实模式通过 /zhiban/api/console-agent/* 调后端；mock 模式在本地维护
 * 对话历史与待确认操作，供控制台页面开发和测试使用。演示关键字：
 * - 文本含「移出」→ 生成移除患者待确认操作（使用 pageContext）
 * - 文本含「设为客户」/「微信客户」→ 生成设为客户待确认操作
 * - 文本含「模拟忙碌 / 模拟超时 / 模拟错误 / 模拟空 / 模拟网络错误」→ 对应状态
 */
import { ApiError, apiRequest, isMockMode } from './http.ts';
import { listPatients, removePatientFromAgent } from './patients.ts';

export interface ConsoleAgentPageContext {
  path?: string;
  patientId?: string;
  patientName?: string;
}

export interface ConsoleAgentPendingAction {
  id: string;
  kind: 'convert_external_contact' | 'remove_patient_from_agent';
  title: string;
  summary: string;
  target: Record<string, unknown>;
  expiresAt: number;
}

export type ConsoleAgentTurnStatus = 'completed' | 'timeout' | 'error' | 'empty' | 'busy';

export interface ConsoleAgentTurnResult {
  sessionId: string;
  status: ConsoleAgentTurnStatus;
  reply: string | null;
  pendingActions: ConsoleAgentPendingAction[];
  error?: string;
}

export interface ConsoleAgentMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
}

export type ConsoleAgentActionStatus =
  | 'confirmed'
  | 'cancelled'
  | 'expired'
  | 'conflict'
  | 'failed'
  | 'not_pending';

export interface ConsoleAgentActionResult {
  ok: boolean;
  actionId: string;
  status: ConsoleAgentActionStatus;
  message: string;
}

interface MockActionState {
  action: ConsoleAgentPendingAction;
  status: 'pending' | ConsoleAgentActionStatus;
}

const ACTION_TTL_MS = 10 * 60_000;

let messages: ConsoleAgentMessage[] = [];
let actions = new Map<string, MockActionState>();
let seq = 0;

export function resetConsoleAgentMock(): void {
  messages = [];
  actions = new Map();
  seq = 0;
}

function pagePatient(input: { pageContext?: ConsoleAgentPageContext }): {
  patientId: string;
  patientName: string;
} {
  return {
    patientId: input.pageContext?.patientId ?? 'pat_01',
    patientName: input.pageContext?.patientName ?? '张女士',
  };
}

function now(): number {
  return Date.now();
}

function nextActionId(): string {
  seq += 1;
  return `act_mock_${seq}`;
}

function demoAction(action: ConsoleAgentPendingAction): MockActionState {
  const stored: MockActionState = { action, status: 'pending' };
  actions.set(action.id, stored);
  return stored;
}

export async function sendConsoleAgentMessage(input: {
  text: string;
  pageContext?: ConsoleAgentPageContext;
}): Promise<ConsoleAgentTurnResult> {
  if (!isMockMode) {
    return apiRequest<ConsoleAgentTurnResult>('/console-agent/chat', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }
  const text = input.text.trim();
  if (text === '') throw new ApiError('VALIDATION_FAILED', 'text 需为 1–2000 字', 422);
  if (text.length > 2000) throw new ApiError('VALIDATION_FAILED', 'text 需为 1–2000 字', 422);
  if (text.includes('模拟网络错误')) {
    throw new ApiError('NETWORK', '连不上服务，请检查网络或确认后端已启动', 0);
  }
  if (text.includes('模拟服务不可用')) {
    throw new ApiError('UPSTREAM_UNAVAILABLE', '管理 Agent 未启用', 502);
  }
  const at = now();
  messages.push({ id: `msg_mock_${++seq}`, role: 'user', text, at });

  if (text.includes('模拟忙碌')) {
    return {
      sessionId: 'mock_session',
      status: 'busy',
      reply: null,
      pendingActions: [],
      error: '上一条还在处理，请稍后重试',
    };
  }
  if (text.includes('模拟超时')) {
    return {
      sessionId: 'mock_session',
      status: 'timeout',
      reply: null,
      pendingActions: [],
      error: '回复超时，请稍后重试',
    };
  }
  if (text.includes('模拟错误')) {
    return {
      sessionId: 'mock_session',
      status: 'error',
      reply: null,
      pendingActions: [],
      error: '管理助手暂时不可用，请稍后重试',
    };
  }
  if (text.includes('模拟空')) {
    return {
      sessionId: 'mock_session',
      status: 'empty',
      reply: null,
      pendingActions: [],
      error: '没有生成回复，请换个说法再试',
    };
  }

  let reply: string;
  let pendingActions: ConsoleAgentPendingAction[] = [];
  if (text.includes('移出')) {
    const { patientId, patientName } = pagePatient(input);
    const action: ConsoleAgentPendingAction = {
      id: nextActionId(),
      kind: 'remove_patient_from_agent',
      title: `把「${patientName}」移出客户 Agent`,
      summary:
        '移出后不再为他生成草稿；微信好友关系不变，之后可在「微信客户」重新设为客户。历史记录保留。',
      target: { patientId, patientName },
      expiresAt: now() + ACTION_TTL_MS,
    };
    demoAction(action);
    pendingActions = [action];
    reply = `已生成待确认操作：将「${patientName}」移出客户 Agent。请确认后执行；确认前尚未移出。`;
  } else if (text.includes('设为客户') || text.includes('微信客户')) {
    const action: ConsoleAgentPendingAction = {
      id: nextActionId(),
      kind: 'convert_external_contact',
      title: '把「糖友-张阿姨」设为客户',
      summary: '设为客户后，会出现在客户 Agent；之后的新单聊消息会生成回复草稿。',
      target: {
        externalUserIdTail: '…demo01',
        contactName: '糖友-张阿姨',
        remark: '糖友-张阿姨',
      },
      expiresAt: now() + ACTION_TTL_MS,
    };
    demoAction(action);
    pendingActions = [action];
    reply = '已生成待确认操作：将「糖友-张阿姨」设为客户。请确认后执行；确认前尚未生效。';
  } else {
    reply = `演示模式：已收到「${text}」。可以让我查询患者、服务群，或执行移出客户 Agent 等操作。`;
  }

  messages.push({ id: `msg_mock_${++seq}`, role: 'assistant', text: reply, at: now() });
  return {
    sessionId: 'mock_session',
    status: 'completed',
    reply,
    pendingActions,
  };
}

export async function getConsoleAgentHistory(
  limit = 30,
): Promise<{ items: ConsoleAgentMessage[] }> {
  if (!isMockMode) {
    return apiRequest<{ items: ConsoleAgentMessage[] }>(
      `/console-agent/history${limit !== 30 ? `?limit=${encodeURIComponent(String(limit))}` : ''}`,
    );
  }
  const safeLimit = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 30;
  return { items: messages.slice(-safeLimit).map((item) => ({ ...item })) };
}

export async function confirmConsoleAgentAction(
  actionId: string,
): Promise<ConsoleAgentActionResult> {
  if (!isMockMode) {
    return apiRequest<ConsoleAgentActionResult>(
      `/console-agent/actions/${encodeURIComponent(actionId)}/confirm`,
      { method: 'POST' },
    );
  }
  const stored = actions.get(actionId);
  if (!stored) throw new ApiError('NOT_FOUND', '待确认操作不存在', 404);
  if (stored.status !== 'pending') {
    return {
      ok: false,
      actionId,
      status: 'not_pending',
      message: '该操作已处理或正在执行',
    };
  }
  if (now() > stored.action.expiresAt) {
    stored.status = 'expired';
    return {
      ok: false,
      actionId,
      status: 'expired',
      message: '操作已过期，请重新发起',
    };
  }
  if (stored.action.kind === 'remove_patient_from_agent') {
    const patientId =
      typeof stored.action.target.patientId === 'string'
        ? stored.action.target.patientId
        : '';
    const patientName =
      typeof stored.action.target.patientName === 'string'
        ? stored.action.target.patientName
        : '';
    const page = await listPatients({ pageSize: 100 });
    const current = page.items.find((item) => item.id === patientId);
    if (!current || current.displayName !== patientName) {
      stored.status = 'conflict';
      return {
        ok: false,
        actionId,
        status: 'conflict',
        message: '客户状态已变化，请重新发起',
      };
    }
    await removePatientFromAgent(patientId);
    stored.status = 'confirmed';
    const message = `已从客户 Agent 移除「${patientName}」，历史记录保留`;
    return { ok: true, actionId, status: 'confirmed', message };
  }
  stored.status = 'confirmed';
  return {
    ok: true,
    actionId,
    status: 'confirmed',
    message: '已设为客户「糖友-张阿姨」',
  };
}

export async function cancelConsoleAgentAction(
  actionId: string,
): Promise<ConsoleAgentActionResult> {
  if (!isMockMode) {
    return apiRequest<ConsoleAgentActionResult>(
      `/console-agent/actions/${encodeURIComponent(actionId)}/cancel`,
      { method: 'POST' },
    );
  }
  const stored = actions.get(actionId);
  if (!stored) throw new ApiError('NOT_FOUND', '待确认操作不存在', 404);
  if (stored.status !== 'pending') {
    return {
      ok: false,
      actionId,
      status: 'not_pending',
      message: '该操作已处理或正在执行',
    };
  }
  if (now() > stored.action.expiresAt) {
    stored.status = 'expired';
    return {
      ok: false,
      actionId,
      status: 'expired',
      message: '操作已过期，请重新发起',
    };
  }
  stored.status = 'cancelled';
  return {
    ok: true,
    actionId,
    status: 'cancelled',
    message: '已保留，未执行操作',
  };
}

export async function resetConsoleAgentConversation(): Promise<{ ok: boolean }> {
  if (!isMockMode) {
    return apiRequest<{ ok: boolean }>('/console-agent/reset', { method: 'POST' });
  }
  messages = [];
  actions = new Map();
  return { ok: true };
}
