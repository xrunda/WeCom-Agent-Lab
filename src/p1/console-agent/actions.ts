/**
 * 管理 Agent 高危操作确认状态机（OPS-M1 / #323）。
 *
 * 工具调用只创建 pending action，不直接改业务数据；用户在控制台确认后由
 * confirm() 重新校验权限/目标状态再执行。状态流转：
 *   pending → executing → confirmed | failed
 *   pending → cancelled | expired
 * 所有读写按 tenantId + accountId 隔离；过期惰性判断，无后台定时器。
 */
import { tailId } from '../../c2/redact.ts';
import { newId } from '../ids.ts';
import type {
  ConsoleAgentActionKind,
  ConsoleAgentActionRecord,
  ConsoleAgentActionResult,
  ConsoleAgentActor,
  ConsoleAgentAuditEvent,
  ConsoleAgentPendingAction,
} from './types.ts';
import type {
  ConsoleAgentExternalContact,
  ConsoleAgentPatientPort,
  ConsoleAgentPatientRecord,
  ConsoleAgentWecomAdminPort,
} from './tools.ts';

export interface ConsoleAgentPatientActionPort extends ConsoleAgentPatientPort {
  removePatientFromAgent(patientId: string): ConsoleAgentPatientRecord;
  convertExternalContact(input: {
    externalUserId: string;
    advisorId?: string;
    nickname?: string;
    remark?: string;
    avatar?: string;
  }): { patient: ConsoleAgentPatientRecord; created: boolean };
}

export interface ConsoleAgentActionStorePort {
  getAction(id: string): ConsoleAgentActionRecord | undefined;
  saveAction(record: ConsoleAgentActionRecord): void;
}

export interface ConsoleAgentActionManagerOptions {
  store: ConsoleAgentActionStorePort;
  patient(): ConsoleAgentPatientActionPort | undefined;
  wecomAdmin(): ConsoleAgentWecomAdminPort | undefined;
  audit?: (event: ConsoleAgentAuditEvent) => void;
  /** 执行成功后把结果注入 DSH 会话（不唤醒新回合）；失败只记日志 */
  notifySession?: (sessionId: string, text: string) => Promise<void> | void;
  now: () => number;
  actionTtlMs: number;
  logger?: (line: string) => void;
  /** 测试可覆盖 action id 生成；默认 newId('act') */
  idFactory?: (prefix: string) => string;
}

export interface ConsoleAgentActionProposalInput {
  tenantId: string;
  accountId: string;
  sessionId: string;
  kind: ConsoleAgentActionKind;
  toolName: string;
  title: string;
  summary: string;
  target: Record<string, unknown>;
  payload?: Record<string, unknown>;
}

/** pending action 返回给前端/工具结果的视图：绝不包含 payload 与完整外部 id */
export function actionToPendingView(record: ConsoleAgentActionRecord): ConsoleAgentPendingAction {
  return {
    id: record.id,
    kind: record.kind,
    title: record.title,
    summary: record.summary,
    target: structuredClone(record.target),
    expiresAt: record.expiresAt,
  };
}

function targetTailOf(record: ConsoleAgentActionRecord): string | undefined {
  if (record.kind === 'remove_patient_from_agent') {
    const patientId = record.target.patientId;
    return typeof patientId === 'string' ? tailId(patientId) : undefined;
  }
  const externalTail = record.target.externalUserIdTail;
  if (typeof externalTail === 'string') return externalTail;
  const full = record.payload?.externalUserId;
  return typeof full === 'string' ? tailId(full) : undefined;
}

export class ConsoleAgentActionManager {
  private readonly options: ConsoleAgentActionManagerOptions;

  constructor(options: ConsoleAgentActionManagerOptions) {
    this.options = options;
  }

  private log(line: string): void {
    this.options.logger?.(line);
  }

  private audit(
    actor: ConsoleAgentActor,
    record: ConsoleAgentActionRecord,
    outcome: 'confirmed' | 'cancelled' | 'expired' | 'failed' | 'conflict' | 'denied',
  ): void {
    const detail: Record<string, unknown> = {
      actionId: record.id,
      kind: record.kind,
      outcome,
    };
    const targetTail = targetTailOf(record);
    if (targetTail && targetTail !== '-') detail.targetTail = targetTail;
    this.options.audit?.({
      tenantId: record.tenantId,
      actor: {
        accountId: actor.accountId,
        displayName: actor.displayName,
        role: actor.role,
      },
      action: 'console_agent.action',
      targetType: 'console_agent_action',
      targetId: record.id,
      detail,
    });
  }

  /** 工具调用阶段：只登记 pending 记录，不执行任何业务写操作 */
  propose(input: ConsoleAgentActionProposalInput): ConsoleAgentActionRecord {
    const now = this.options.now();
    const id = this.options.idFactory
      ? this.options.idFactory('act')
      : newId('act', now);
    const record: ConsoleAgentActionRecord = {
      id,
      tenantId: input.tenantId,
      accountId: input.accountId,
      sessionId: input.sessionId,
      kind: input.kind,
      toolName: input.toolName,
      title: input.title,
      summary: input.summary,
      target: structuredClone(input.target),
      ...(input.payload ? { payload: structuredClone(input.payload) } : {}),
      status: 'pending',
      createdAt: now,
      expiresAt: now + this.options.actionTtlMs,
    };
    this.options.store.saveAction(record);
    return record;
  }

  private lookup(actor: ConsoleAgentActor, actionId: string): ConsoleAgentActionRecord {
    const record = this.options.store.getAction(actionId);
    if (
      !record ||
      record.tenantId !== actor.tenantId ||
      record.accountId !== actor.accountId
    ) {
      throw new Error('ACTION_NOT_FOUND');
    }
    return record;
  }

  private expireIfNeeded(
    actor: ConsoleAgentActor,
    record: ConsoleAgentActionRecord,
    now: number,
  ): ConsoleAgentActionResult | undefined {
    if (record.status !== 'pending' || now <= record.expiresAt) return undefined;
    record.status = 'expired';
    record.resolvedAt = now;
    record.resultMessage = '操作已过期，请重新发起';
    this.options.store.saveAction(record);
    this.audit(actor, record, 'expired');
    return {
      ok: false,
      actionId: record.id,
      status: 'expired',
      message: '操作已过期，请重新发起',
    };
  }

  private async finishSuccess(
    actor: ConsoleAgentActor,
    record: ConsoleAgentActionRecord,
    now: number,
    message: string,
  ): Promise<ConsoleAgentActionResult> {
    record.status = 'confirmed';
    record.resolvedAt = now;
    record.resultMessage = message;
    delete record.errorCode;
    this.options.store.saveAction(record);
    this.audit(actor, record, 'confirmed');
    if (this.options.notifySession) {
      try {
        await this.options.notifySession(
          record.sessionId,
          `[系统通知] 用户已确认并执行：${record.kind}；结果：成功`,
        );
      } catch (error) {
        this.log(
          `注入系统通知失败 action=${tailId(record.id)}：` +
            `${error instanceof Error ? error.name : 'UNKNOWN'}`,
        );
      }
    }
    return { ok: true, actionId: record.id, status: 'confirmed', message };
  }

  private finishFailure(
    actor: ConsoleAgentActor,
    record: ConsoleAgentActionRecord,
    now: number,
    resultStatus: 'failed' | 'conflict',
    errorCode: string,
    message: string,
  ): ConsoleAgentActionResult {
    record.status = 'failed';
    record.resolvedAt = now;
    record.errorCode = errorCode;
    record.resultMessage = message;
    this.options.store.saveAction(record);
    this.audit(actor, record, resultStatus === 'conflict' ? 'conflict' : 'failed');
    return { ok: false, actionId: record.id, status: resultStatus, message };
  }

  async confirm(actor: ConsoleAgentActor, actionId: string): Promise<ConsoleAgentActionResult> {
    const record = this.lookup(actor, actionId);
    if (!actor.permissions.includes('patient.write')) {
      this.audit(actor, record, 'denied');
      return {
        ok: false,
        actionId: record.id,
        status: 'failed',
        message: '当前账号没有权限执行该操作',
      };
    }
    const now = this.options.now();
    const expired = this.expireIfNeeded(actor, record, now);
    if (expired) return expired;
    if (record.status !== 'pending') {
      return {
        ok: false,
        actionId: record.id,
        status: 'not_pending',
        message: '该操作已处理或正在执行',
      };
    }

    // 同步落 executing，防止并发二次确认重复执行副作用
    record.status = 'executing';
    record.resolvedAt = now;
    this.options.store.saveAction(record);

    try {
      if (record.kind === 'remove_patient_from_agent') {
        return await this.executeRemove(actor, record, now);
      }
      if (record.kind === 'convert_external_contact') {
        return await this.executeConvert(actor, record, now);
      }
      return this.finishFailure(actor, record, now, 'failed', 'INVALID_ACTION', '操作类型无效');
    } catch (error) {
      this.log(
        `确认操作失败 action=${tailId(record.id)}：` +
          `${error instanceof Error ? error.name : 'UNKNOWN'}`,
      );
      return this.finishFailure(
        actor,
        record,
        now,
        'failed',
        'EXECUTION_FAILED',
        '操作执行失败，请稍后重试',
      );
    }
  }

  private async executeRemove(
    actor: ConsoleAgentActor,
    record: ConsoleAgentActionRecord,
    now: number,
  ): Promise<ConsoleAgentActionResult> {
    const patientApi = this.options.patient();
    if (!patientApi) {
      return this.finishFailure(
        actor,
        record,
        now,
        'failed',
        'UPSTREAM_UNAVAILABLE',
        '患者域未就绪，请稍后重试',
      );
    }
    const patientId =
      typeof record.target.patientId === 'string' ? record.target.patientId : '';
    const expectedName =
      typeof record.target.patientName === 'string' ? record.target.patientName : '';
    if (patientId === '') {
      return this.finishFailure(actor, record, now, 'failed', 'INVALID_ACTION', '操作缺少目标患者');
    }
    const current = patientApi.getPatientAdmin(patientId);
    if (!current || current.deletedAt !== undefined) {
      return this.finishFailure(
        actor,
        record,
        now,
        'conflict',
        'PATIENT_GONE',
        '客户状态已变化，请重新发起',
      );
    }
    if (current.displayName !== expectedName) {
      return this.finishFailure(
        actor,
        record,
        now,
        'conflict',
        'TARGET_CHANGED',
        '客户信息已变化，请重新发起',
      );
    }
    const removed = patientApi.removePatientFromAgent(patientId);
    const name = removed.displayName || current.displayName;
    return this.finishSuccess(
      actor,
      record,
      now,
      `已从客户 Agent 移除「${name}」，历史记录保留`,
    );
  }

  private async executeConvert(
    actor: ConsoleAgentActor,
    record: ConsoleAgentActionRecord,
    now: number,
  ): Promise<ConsoleAgentActionResult> {
    const patientApi = this.options.patient();
    if (!patientApi) {
      return this.finishFailure(
        actor,
        record,
        now,
        'failed',
        'UPSTREAM_UNAVAILABLE',
        '患者域未就绪，请稍后重试',
      );
    }
    const externalUserId =
      typeof record.payload?.externalUserId === 'string' ? record.payload.externalUserId : '';
    if (externalUserId === '') {
      return this.finishFailure(actor, record, now, 'failed', 'INVALID_ACTION', '操作缺少微信联系人');
    }
    const wecomUserId = actor.wecomUserId?.trim();
    if (!wecomUserId) {
      return this.finishFailure(
        actor,
        record,
        now,
        'failed',
        'ADVISOR_NOT_BOUND',
        '当前账号未绑定企微身份，无法设为客户',
      );
    }
    const advisor = patientApi
      .listAdvisors()
      .find(
        (item) =>
          item.wecomUserId === wecomUserId &&
          (item.status === undefined || item.status === 'active'),
      );
    if (!advisor) {
      return this.finishFailure(
        actor,
        record,
        now,
        'failed',
        'ADVISOR_NOT_BOUND',
        '当前企微账号未登记为顾问，无法设为客户',
      );
    }
    const admin = this.options.wecomAdmin();
    if (!admin?.listExternalContacts) {
      return this.finishFailure(
        actor,
        record,
        now,
        'failed',
        'UPSTREAM_UNAVAILABLE',
        '微信客户列表服务未就绪，请稍后重试',
      );
    }
    let contacts: Awaited<ReturnType<NonNullable<ConsoleAgentWecomAdminPort['listExternalContacts']>>>;
    try {
      contacts = await admin.listExternalContacts(wecomUserId);
    } catch {
      contacts = { ok: false, reason: 'API_ERROR' };
    }
    if (!contacts.ok) {
      const messages: Record<typeof contacts.reason, [string, string]> = {
        NOT_CONFIGURED: ['NOT_CONFIGURED', '微信客户列表未启用：缺少客户联系凭据'],
        FORBIDDEN: ['FORBIDDEN', '当前企微账号没有「客户联系」权限，请管理员检查可见范围'],
        API_ERROR: ['UPSTREAM_UNAVAILABLE', '微信客户列表查询失败，请稍后重试'],
      };
      const [code, message] = messages[contacts.reason];
      return this.finishFailure(actor, record, now, 'failed', code, message);
    }
    const contact: ConsoleAgentExternalContact | undefined = (contacts.items ?? []).find(
      (item) => item.externalUserId === externalUserId,
    );
    if (!contact) {
      return this.finishFailure(
        actor,
        record,
        now,
        'conflict',
        'NOT_CONTACT',
        '该微信客户已不在你的客户列表里，请重新发起',
      );
    }
    const converted = patientApi.convertExternalContact({
      externalUserId,
      advisorId: advisor.id,
      ...(contact.name ? { nickname: contact.name } : {}),
      ...(contact.remark ? { remark: contact.remark } : {}),
      ...(contact.avatar ? { avatar: contact.avatar } : {}),
    });
    const message = converted.created
      ? `已设为客户「${converted.patient.displayName}」`
      : `该微信联系人已是客户「${converted.patient.displayName}」`;
    return this.finishSuccess(actor, record, now, message);
  }

  async cancel(actor: ConsoleAgentActor, actionId: string): Promise<ConsoleAgentActionResult> {
    const record = this.lookup(actor, actionId);
    const now = this.options.now();
    const expired = this.expireIfNeeded(actor, record, now);
    if (expired) return expired;
    if (record.status !== 'pending') {
      return {
        ok: false,
        actionId: record.id,
        status: 'not_pending',
        message: '该操作已处理或正在执行',
      };
    }
    record.status = 'cancelled';
    record.resolvedAt = now;
    record.resultMessage = '已保留，未执行操作';
    this.options.store.saveAction(record);
    this.audit(actor, record, 'cancelled');
    return {
      ok: true,
      actionId: record.id,
      status: 'cancelled',
      message: '已保留，未执行操作',
    };
  }
}
