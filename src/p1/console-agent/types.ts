/**
 * 控制台管理 Agent（OPS-M1 / #321）类型契约。
 *
 * 管理 Agent 运行在 DSH 内（插件 zhiban-console-agent），与控制台
 * 现有账号体系、权限与审计解耦：控制台路由把当前登录账号投影成
 * ConsoleAgentActor 传入，工具运行时再按 sessionId 找到本轮上下文。
 */

export interface ConsoleAgentActor {
  tenantId: string;
  accountId: string;
  displayName: string;
  role: 'admin' | 'supervisor' | 'viewer';
  /** 复用控制台权限字符串，如 patient.read / patient.write / export */
  permissions: string[];
  /** 当前登录账号绑定的企微 userid；部分工具需要 */
  wecomUserId?: string;
}

export interface ConsoleAgentPageContext {
  /** 当前控制台页面路径，例如 /patients */
  path?: string;
  /** 当前详情页打开的患者 id */
  patientId?: string;
  patientName?: string;
}

export type ConsoleAgentActionKind =
  | 'convert_external_contact'
  | 'remove_patient_from_agent';

export interface ConsoleAgentPendingAction {
  id: string;
  kind: ConsoleAgentActionKind;
  /** 给用户看的一句话，例如：把「雁过留声」移出客户 Agent */
  title: string;
  /** 影响说明 */
  summary: string;
  /** 安全预览字段（姓名、id、尾号等），不含敏感原文 */
  target: Record<string, unknown>;
  expiresAt: number;
}

export type ConsoleAgentTurnStatus = 'completed' | 'timeout' | 'error' | 'empty' | 'busy';

export interface ConsoleAgentTurnResult {
  sessionId: string;
  status: ConsoleAgentTurnStatus;
  reply: string | null;
  pendingActions: ConsoleAgentPendingAction[];
  /** 已脱敏的用户可读说明，不包含原始异常栈/密钥 */
  error?: string;
}

export interface ConsoleAgentMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
}

/** 领域存储里的消息记录（带账号归属，不直接返回给前端） */
export interface ConsoleAgentMessageRecord extends ConsoleAgentMessage {
  tenantId: string;
  accountId: string;
  sessionId?: string;
}

export interface ConsoleAgentSessionRecord {
  tenantId: string;
  accountId: string;
  sessionId: string;
  workspacePath: string;
  createdAt: number;
}

export type ConsoleAgentActionStatus =
  | 'pending'
  | 'executing'
  | 'confirmed'
  | 'cancelled'
  | 'expired'
  | 'failed';

/**
 * 待确认操作记录（OPS-03 会在此基础上实现状态机）。
 * 本文件先固定字段，避免后续工作包改领域表结构。
 */
export interface ConsoleAgentActionRecord {
  id: string;
  tenantId: string;
  accountId: string;
  sessionId: string;
  kind: ConsoleAgentActionKind;
  toolName: string;
  title: string;
  summary: string;
  target: Record<string, unknown>;
  /** 内部执行所需信息（如完整外部 id），不返回给前端、不写日志 */
  payload?: Record<string, unknown>;
  status: ConsoleAgentActionStatus;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number;
  resultMessage?: string;
  errorCode?: string;
}

export interface ConsoleAgentActionResult {
  ok: boolean;
  actionId: string;
  status: 'confirmed' | 'cancelled' | 'expired' | 'conflict' | 'failed' | 'not_pending';
  message: string;
}

export type ConsoleAgentToolCallStatus = 'ok' | 'error' | 'pending_confirmation';

export interface ConsoleAgentToolCallRecord {
  name: string;
  status: ConsoleAgentToolCallStatus;
  summary?: string;
}

/** 工具 handler 在本轮管理回合里能拿到的上下文 */
export interface ConsoleAgentToolTurn {
  sessionId: string;
  actor: ConsoleAgentActor;
  pageContext?: ConsoleAgentPageContext;
  hasPermission(permission: string): boolean;
  /** 登记本轮产生的待确认操作；前端从 turn result 的 pendingActions 取 */
  addPendingAction(action: ConsoleAgentPendingAction): void;
  /** 记录本轮工具调用摘要（不返回前端；供后续排查/审计扩展） */
  recordToolCall(record: ConsoleAgentToolCallRecord): void;
}

/** 工具处理器按 sessionId 找到活跃管理回合；不存在时抛 NO_ACTIVE_ADMIN_TURN */
export interface ConsoleAgentToolRuntime {
  getActiveTurn(sessionId: string): ConsoleAgentToolTurn | undefined;
  requireActiveTurn(sessionId: string): ConsoleAgentToolTurn;
}

export interface ConsoleAgentApi {
  sendMessage(input: {
    actor: ConsoleAgentActor;
    text: string;
    pageContext?: ConsoleAgentPageContext;
  }): Promise<ConsoleAgentTurnResult>;

  /** 最近 N 条消息（默认 30，最多 100）；按时间升序返回 */
  history(input: { actor: ConsoleAgentActor; limit?: number }): Promise<ConsoleAgentMessage[]>;

  /** 清空当前账号聊天记录并重置会话（需写审计由路由/调用方负责） */
  reset(input: { actor: ConsoleAgentActor }): Promise<void>;

  /** 由 OPS-03 实现并挂到同一个服务对象上 */
  confirmAction?(input: {
    actor: ConsoleAgentActor;
    actionId: string;
  }): Promise<ConsoleAgentActionResult>;
  cancelAction?(input: {
    actor: ConsoleAgentActor;
    actionId: string;
  }): Promise<ConsoleAgentActionResult>;

  /** 工具处理器（OPS-02/03）通过它取本轮上下文 */
  toolRuntime?: ConsoleAgentToolRuntime;
}

/** 管理 Agent 控制台审计事件（zhibanConsoleAudit.append 的入参） */
export interface ConsoleAgentAuditEvent {
  tenantId: string;
  actor: { accountId: string; displayName: string; role: string };
  action: string;
  targetType: string;
  targetId: string | null;
  detail?: Record<string, unknown>;
}

export interface ConsoleAgentAuditSink {
  append(event: ConsoleAgentAuditEvent): void;
}
