/**
 * 管理 Agent 高危操作工具（OPS-M1 / #323）。
 *
 * 两个工具在模型 tool call 阶段只做校验并创建 pending action，**绝不直接调用
 * 患者域写服务**；用户在控制台确认后由 ConsoleAgentActionManager.confirm()
 * 重新校验并执行。
 */
import type { RegisteredTool } from '../reply-tools.ts';
import { actionToPendingView, type ConsoleAgentActionManager } from './actions.ts';
import {
  checkPermission,
  errorSchema,
  fail,
  isRecord,
  recordAudit,
  renderJson,
  requireText,
  resolveTurn,
  tail,
  type ConsoleAgentToolDeps,
} from './tools.ts';
import type {
  ConsoleAgentPendingAction,
  ConsoleAgentToolTurn,
} from './types.ts';

export interface ConsoleAgentActionToolDeps extends ConsoleAgentToolDeps {
  actions: Pick<ConsoleAgentActionManager, 'propose'>;
}

export const CONSOLE_REMOVE_PATIENT_PARAMETERS = {
  type: 'object',
  properties: {
    patientId: {
      type: 'string',
      minLength: 1,
      description: '患者 id，必须来自 console_search_patients 的结果，不要猜',
    },
  },
  required: ['patientId'],
  additionalProperties: false,
} as const;

export const CONSOLE_CONVERT_CONTACT_PARAMETERS = {
  type: 'object',
  properties: {
    externalUserId: {
      type: 'string',
      minLength: 1,
      description: '微信联系人 id，必须来自 console_search_external_contacts 的结果，不要猜',
    },
  },
  required: ['externalUserId'],
  additionalProperties: false,
} as const;

export const CONSOLE_ACTION_TOOL_NAMES = [
  'console_remove_patient_from_agent',
  'console_convert_external_contact',
] as const;

interface PendingActionToolResult {
  status: 'pending_confirmation';
  action: ConsoleAgentPendingAction;
  message: string;
}

function renderAction(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  if (isRecord(value)) {
    if (isRecord(value.error)) {
      const code = typeof value.error.code === 'string' ? value.error.code : 'ERROR';
      const message = typeof value.error.message === 'string' ? value.error.message : '操作失败';
      return [{ type: 'text', text: `错误 [${code}]：${message}` }];
    }
    if (typeof value.message === 'string') {
      return [{ type: 'text', text: value.message }];
    }
  }
  return renderJson(_args, value);
}

const ACTION_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string' },
    action: { type: 'object' },
    message: { type: 'string' },
    error: errorSchema(),
  },
  additionalProperties: true,
} as const;

function pendingResult(
  deps: ConsoleAgentActionToolDeps,
  turn: ConsoleAgentToolTurn,
  toolName: string,
  record: ReturnType<ConsoleAgentActionManager['propose']>,
  message: string,
  targetTail?: string,
): PendingActionToolResult {
  const action = actionToPendingView(record);
  turn.addPendingAction(action);
  recordAudit(deps, turn, toolName, 'ok', {
    ...(targetTail ? { targetTail } : {}),
  });
  turn.recordToolCall({
    name: toolName,
    status: 'pending_confirmation',
    summary: record.id,
  });
  return { status: 'pending_confirmation', action, message };
}

export function buildConsoleAgentActionTools(
  deps: ConsoleAgentActionToolDeps,
): RegisteredTool[] {
  const tools: RegisteredTool[] = [];

  // 1. console_remove_patient_from_agent（提案；不直接删除）
  tools.push({
    name: 'console_remove_patient_from_agent',
    description:
      '申请把一位患者从客户 Agent 移出（软删除患者并停用合成单聊通道，微信好友关系不变、历史保留）。' +
      '这是高危操作：调用只会生成待用户确认的操作，不会立即执行；必须先通过 console_search_patients 找到 patientId，' +
      '工具返回 pending_confirmation 时告知用户需要在界面确认，确认前不得声称已经移出。',
    parameters: CONSOLE_REMOVE_PATIENT_PARAMETERS,
    output: { schema: ACTION_OUTPUT_SCHEMA, render: renderAction },
    timeoutMs: 5_000,
    async execute(args, exec) {
      const turn = resolveTurn(deps, exec);
      const toolName = 'console_remove_patient_from_agent';
      const denied = checkPermission(deps, turn, toolName, 'patient.write');
      if (denied) return denied;
      if (!isRecord(args)) return fail(deps, turn, toolName, 'VALIDATION_FAILED', '参数必须是对象');
      const parsed = requireText(args.patientId, 'patientId', 80);
      if (!parsed.ok) return fail(deps, turn, toolName, 'VALIDATION_FAILED', parsed.message);
      const api = deps.patient();
      if (!api) {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '患者域未就绪，请稍后重试');
      }
      try {
        const patient = api.getPatientAdmin(parsed.value);
        if (!patient || patient.deletedAt !== undefined) {
          return fail(deps, turn, toolName, 'NOT_FOUND', '患者不存在或已移出客户 Agent', {
            targetTail: tail(parsed.value),
          });
        }
        const record = deps.actions.propose({
          tenantId: turn.actor.tenantId,
          accountId: turn.actor.accountId,
          sessionId: turn.sessionId,
          kind: 'remove_patient_from_agent',
          toolName,
          title: `把「${patient.displayName}」移出客户 Agent`,
          summary:
            '移出后不再为他生成草稿；微信好友关系不变，之后可在「微信客户」重新设为客户。历史记录保留。',
          target: { patientId: patient.id, patientName: patient.displayName },
        });
        const message =
          `已生成待确认操作（${record.id}）：将「${patient.displayName}」移出客户 Agent。` +
          '请用户在界面确认后执行；确认前尚未移出。';
        return pendingResult(deps, turn, toolName, record, message, tail(patient.id));
      } catch {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '患者档案查询失败，请稍后重试');
      }
    },
  });

  // 2. console_convert_external_contact（提案；不直接建档）
  tools.push({
    name: 'console_convert_external_contact',
    description:
      '申请把当前账号名下的一位微信客户（外部联系人）设为客户 Agent。' +
      '这是写操作：调用只会生成待用户确认的操作，不会立即建档；必须先通过 console_search_external_contacts 找到 externalUserId，' +
      '工具返回 pending_confirmation 时告知用户需要在界面确认，确认前不得声称已经设为客户。',
    parameters: CONSOLE_CONVERT_CONTACT_PARAMETERS,
    output: { schema: ACTION_OUTPUT_SCHEMA, render: renderAction },
    timeoutMs: 8_000,
    async execute(args, exec) {
      const turn = resolveTurn(deps, exec);
      const toolName = 'console_convert_external_contact';
      const denied = checkPermission(deps, turn, toolName, 'patient.write');
      if (denied) return denied;
      if (!isRecord(args)) return fail(deps, turn, toolName, 'VALIDATION_FAILED', '参数必须是对象');
      const parsed = requireText(args.externalUserId, 'externalUserId', 256);
      if (!parsed.ok) return fail(deps, turn, toolName, 'VALIDATION_FAILED', parsed.message);
      const wecomUserId = turn.actor.wecomUserId?.trim();
      if (!wecomUserId) {
        return fail(
          deps,
          turn,
          toolName,
          'ADVISOR_NOT_BOUND',
          '当前账号未绑定企微身份，无法设为客户',
        );
      }
      const api = deps.patient();
      if (!api) {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '患者域未就绪，请稍后重试');
      }
      const advisor = api
        .listAdvisors()
        .find(
          (item) =>
            item.wecomUserId === wecomUserId &&
            (item.status === undefined || item.status === 'active'),
        );
      if (!advisor) {
        return fail(
          deps,
          turn,
          toolName,
          'ADVISOR_NOT_BOUND',
          '当前企微账号未登记为顾问，无法设为客户',
        );
      }
      const admin = deps.wecomAdmin();
      if (!admin?.listExternalContacts) {
        return fail(
          deps,
          turn,
          toolName,
          'UPSTREAM_UNAVAILABLE',
          '微信客户列表服务未就绪，请稍后重试',
        );
      }
      let contacts: Awaited<ReturnType<NonNullable<typeof admin.listExternalContacts>>>;
      try {
        contacts = await admin.listExternalContacts(wecomUserId);
      } catch {
        contacts = { ok: false, reason: 'API_ERROR' };
      }
      if (!contacts.ok) {
        const mapped: Record<typeof contacts.reason, [string, string]> = {
          NOT_CONFIGURED: ['NOT_CONFIGURED', '微信客户列表未启用：缺少客户联系凭据'],
          FORBIDDEN: ['FORBIDDEN', '当前企微账号没有「客户联系」权限，请管理员检查可见范围'],
          API_ERROR: ['UPSTREAM_UNAVAILABLE', '微信客户列表查询失败，请稍后重试'],
        };
        const [code, message] = mapped[contacts.reason];
        return fail(deps, turn, toolName, code, message);
      }
      const contact = (contacts.items ?? []).find(
        (item) => item.externalUserId === parsed.value,
      );
      if (!contact) {
        return fail(
          deps,
          turn,
          toolName,
          'NOT_CONTACT',
          '这个微信联系人不在你的微信客户列表里，无法设为客户',
          { targetTail: tail(parsed.value) },
        );
      }
      const remark = contact.remark?.trim() || null;
      const contactName = remark ?? (contact.name?.trim() || null);
      const displayName = contactName ?? `外部联系人 ${tail(parsed.value)}`;
      const externalUserIdTail = tail(parsed.value);
      try {
        const record = deps.actions.propose({
          tenantId: turn.actor.tenantId,
          accountId: turn.actor.accountId,
          sessionId: turn.sessionId,
          kind: 'convert_external_contact',
          toolName,
          title: `把「${displayName}」设为客户`,
          summary: '设为客户后，会出现在客户 Agent；之后的新单聊消息会生成回复草稿。',
          target: {
            externalUserIdTail,
            contactName,
            remark,
          },
          payload: { externalUserId: parsed.value },
        });
        const message =
          `已生成待确认操作（${record.id}）：将「${displayName}」设为客户。` +
          '请用户在界面确认后执行；确认前尚未生效。';
        return pendingResult(deps, turn, toolName, record, message, externalUserIdTail);
      } catch {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '创建待确认操作失败，请稍后重试');
      }
    },
  });

  return tools;
}
