/**
 * 管理 Agent 查询与低风险工具集（OPS-M1 / #322）。
 *
 * 工具是纯定义 + 参数校验 + 服务端口调用；服务通过 deps 懒取，便于单测用
 * fake。所有工具执行前必须从 OPS-01 的 toolRuntime 按 sessionId 取活跃管理回合，
 * 无活跃回合抛 NO_ACTIVE_ADMIN_TURN（防止患者/顾问/沙盒 session 误调）。
 */
import type { RegisteredTool } from '../reply-tools.ts';
import type {
  ConsoleAgentAuditEvent,
  ConsoleAgentToolRuntime,
  ConsoleAgentToolTurn,
} from './types.ts';

// ---------- 外部服务最小端口（结构兼容实际插件 API） ----------

export interface ConsoleAgentPatientRecord {
  id: string;
  displayName: string;
  nickname?: string;
  remark?: string;
  tags?: string[];
  status: string;
  consent?: string;
  identityStatus?: 'pending' | 'confirmed';
  advisorId?: string;
  lastActiveAt?: number;
  deletedAt?: number;
}

export interface ConsoleAgentAdvisorRecord {
  id: string;
  name: string;
  wecomUserId?: string;
  status?: string;
}

export interface ConsoleAgentGroupRecord {
  id: string;
  roomId: string;
  name: string;
  status: string;
  advisorId?: string;
  memberCount?: number;
  externalMemberCount?: number;
  kind?: 'dm';
  deletedAt?: number;
}

export interface ConsoleAgentPatientGroup {
  id: string;
  name: string;
  roomId: string;
  kind?: 'dm';
}

export interface ConsoleAgentPatientPort {
  listPatients(): ConsoleAgentPatientRecord[];
  getPatientAdmin(id: string): ConsoleAgentPatientRecord | undefined;
  listAdvisors(): ConsoleAgentAdvisorRecord[];
  listGroups(): ConsoleAgentGroupRecord[];
  getPatientGroups(patientId: string):
    | {
        patient: { id: string; displayName: string };
        groups: ConsoleAgentPatientGroup[];
      }
    | undefined;
}

export interface ConsoleAgentExternalContact {
  externalUserId: string;
  name?: string;
  remark?: string;
  avatar?: string;
}

export type ConsoleAgentExternalContactsResult =
  | { ok: true; items: ConsoleAgentExternalContact[] }
  | { ok: false; reason: 'NOT_CONFIGURED' | 'FORBIDDEN' | 'API_ERROR' };

export interface ConsoleAgentWecomAdminPort {
  listExternalContacts?(wecomUserId: string): Promise<ConsoleAgentExternalContactsResult>;
  scanServiceGroupsNow?(): Promise<{
    listed: number;
    added: number;
    refreshed: number;
    skipped: number;
  }>;
}

export interface ConsoleAgentToolDeps {
  runtime: ConsoleAgentToolRuntime;
  /** 懒取患者域 / 企微管理 API，插件可能晚于本插件加载 */
  patient(): ConsoleAgentPatientPort | undefined;
  wecomAdmin(): ConsoleAgentWecomAdminPort | undefined;
  /** 审计事件回调（OPS-04 接 zhibanConsoleAudit；未安装时可降级） */
  audit?: (event: ConsoleAgentAuditEvent) => void;
}

// ---------- 通用结果 ----------

export interface ConsoleAgentToolErrorResult {
  error: { code: string; message: string };
}

type Validation<T> = { ok: true; value: T } | { ok: false; message: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown, field: string, max: number): Validation<string | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string') {
    return { ok: false, message: `${field} 必须是字符串` };
  }
  const trimmed = value.trim();
  if (trimmed.length > max) return { ok: false, message: `${field} 最多 ${max} 字` };
  return { ok: true, value: trimmed === '' ? undefined : trimmed };
}

const PATIENT_STATUSES = ['serving', 'paused', 'archived'] as const;
const GROUP_STATUSES = ['pending', 'serving', 'collect_only', 'disabled'] as const;

function optionalEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): Validation<T | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    return { ok: false, message: `${field} 必须是 ${allowed.join('/')}` };
  }
  return { ok: true, value: value as T };
}

function optionalLimit(value: unknown, fallback = 20): Validation<number> {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 50) {
    return { ok: false, message: 'limit 需为 1–50 的整数' };
  }
  return { ok: true, value };
}

export function requireText(value: unknown, field: string, max: number): Validation<string> {
  if (typeof value !== 'string') return { ok: false, message: `${field} 必须是非空字符串` };
  const trimmed = value.trim();
  if (trimmed === '') return { ok: false, message: `${field} 不能为空` };
  if (trimmed.length > max) return { ok: false, message: `${field} 最多 ${max} 字` };
  return { ok: true, value: trimmed };
}

function errorResult(code: string, message: string): ConsoleAgentToolErrorResult {
  return { error: { code, message } };
}

function auditActor(turn: ConsoleAgentToolTurn): ConsoleAgentAuditEvent['actor'] {
  return {
    accountId: turn.actor.accountId,
    displayName: turn.actor.displayName,
    role: turn.actor.role,
  };
}

export function recordAudit(
  deps: ConsoleAgentToolDeps,
  turn: ConsoleAgentToolTurn,
  toolName: string,
  outcome: 'ok' | 'error' | 'denied',
  details: { targetTail?: string; code?: string } = {},
): void {
  const detail: Record<string, unknown> = { tool: toolName, outcome };
  if (details.targetTail) detail.targetTail = details.targetTail;
  if (details.code) detail.code = details.code;
  deps.audit?.({
    tenantId: turn.actor.tenantId,
    actor: auditActor(turn),
    action: 'console_agent.tool',
    targetType: 'console_agent_tool',
    targetId: toolName,
    detail,
  });
}

export function fail(
  deps: ConsoleAgentToolDeps,
  turn: ConsoleAgentToolTurn,
  toolName: string,
  code: string,
  message: string,
  options: { denied?: boolean; targetTail?: string } = {},
): ConsoleAgentToolErrorResult {
  recordAudit(deps, turn, toolName, options.denied ? 'denied' : 'error', {
    ...(options.targetTail ? { targetTail: options.targetTail } : {}),
    code,
  });
  turn.recordToolCall({ name: toolName, status: 'error', summary: code });
  return errorResult(code, message);
}

export function ok<T extends Record<string, unknown>>(
  deps: ConsoleAgentToolDeps,
  turn: ConsoleAgentToolTurn,
  toolName: string,
  result: T,
  options: { targetTail?: string; summary?: string } = {},
): T {
  recordAudit(deps, turn, toolName, 'ok', {
    ...(options.targetTail ? { targetTail: options.targetTail } : {}),
  });
  turn.recordToolCall({
    name: toolName,
    status: 'ok',
    ...(options.summary ? { summary: options.summary } : {}),
  });
  return result;
}

export function resolveTurn(deps: ConsoleAgentToolDeps, exec: { agent?: { id: string } }): ConsoleAgentToolTurn {
  const sessionId = exec.agent?.id;
  if (!sessionId) throw new Error('NO_ACTIVE_ADMIN_TURN');
  return deps.runtime.requireActiveTurn(sessionId);
}

export function checkPermission(
  deps: ConsoleAgentToolDeps,
  turn: ConsoleAgentToolTurn,
  toolName: string,
  permission: string,
  targetTail?: string,
): ConsoleAgentToolErrorResult | undefined {
  if (turn.hasPermission(permission)) return undefined;
  return fail(
    deps,
    turn,
    toolName,
    'FORBIDDEN',
    `当前账号没有权限执行该操作（需要 ${permission}）`,
    { denied: true, ...(targetTail ? { targetTail } : {}) },
  );
}

function likeMatch(haystack: string | undefined, needle: string | undefined): boolean {
  if (!needle) return true;
  return (haystack ?? '').toLowerCase().includes(needle.toLowerCase());
}

export function errorSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      code: { type: 'string' },
      message: { type: 'string' },
    },
    required: ['code', 'message'],
    additionalProperties: false,
  };
}

export function renderJson(_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> {
  const record = isRecord(value) ? value : {};
  if (isRecord(record.error)) {
    const code = typeof record.error.code === 'string' ? record.error.code : 'ERROR';
    const message = typeof record.error.message === 'string' ? record.error.message : '操作失败';
    return [{ type: 'text', text: `错误 [${code}]：${message}` }];
  }
  return [{ type: 'text', text: JSON.stringify(value) }];
}

// ---------- 参数 schema ----------

const STATUS_SCHEMA = { type: 'string', enum: [...PATIENT_STATUSES] } as const;
const GROUP_STATUS_SCHEMA = { type: 'string', enum: [...GROUP_STATUSES] } as const;

export const CONSOLE_SEARCH_PATIENTS_PARAMETERS = {
  type: 'object',
  properties: {
    q: { type: 'string', description: '按备注名/群昵称/备注模糊搜索' },
    tag: { type: 'string', description: '按患者标签精确筛选' },
    status: { ...STATUS_SCHEMA, description: '服务状态' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回条数，默认 20' },
  },
  additionalProperties: false,
} as const;

export const CONSOLE_GET_PATIENT_PARAMETERS = {
  type: 'object',
  properties: {
    patientId: { type: 'string', minLength: 1, description: '患者 id，来自 console_search_patients 结果' },
  },
  required: ['patientId'],
  additionalProperties: false,
} as const;

export const CONSOLE_LIST_SERVICE_GROUPS_PARAMETERS = {
  type: 'object',
  properties: {
    status: { ...GROUP_STATUS_SCHEMA, description: '服务群状态' },
    q: { type: 'string', description: '按群名模糊搜索' },
  },
  additionalProperties: false,
} as const;

export const CONSOLE_SEARCH_EXTERNAL_CONTACTS_PARAMETERS = {
  type: 'object',
  properties: {
    q: { type: 'string', description: '按微信昵称/备注模糊搜索' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回条数，默认 20' },
  },
  additionalProperties: false,
} as const;

export const CONSOLE_SCAN_SERVICE_GROUPS_PARAMETERS = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const;

// ---------- 各工具结果类型（导出供后续 OPS-03/前端参考） ----------

export interface SearchPatientsOutput {
  items: Array<{
    patientId: string;
    displayName: string;
    tags: string[];
    status: string;
    advisorId: string | null;
    advisorName: string | null;
    lastActiveAt: number | null;
  }>;
  total: number;
  truncated: boolean;
}

export interface GetPatientOutput {
  patientId: string;
  displayName: string;
  nickname: string | null;
  remark: string | null;
  status: string;
  consent: string;
  identityStatus: 'pending' | 'confirmed';
  tags: string[];
  advisorId: string | null;
  advisorName: string | null;
  groups: Array<{ id: string; name: string }>;
  lastActiveAt: number | null;
}

export interface ListServiceGroupsOutput {
  items: Array<{
    groupId: string;
    roomIdTail: string;
    name: string;
    status: string;
    advisorId: string | null;
    advisorName: string | null;
    memberCount: number;
    externalMemberCount: number;
  }>;
  total: number;
  truncated: boolean;
}

export interface SearchExternalContactsOutput {
  items: Array<{
    externalUserId: string;
    name: string | null;
    remark: string | null;
  }>;
  total: number;
  truncated: boolean;
}

export interface ScanServiceGroupsOutput {
  listed: number;
  added: number;
  refreshed: number;
  skipped: number;
}

export const CONSOLE_AGENT_TOOL_NAMES = [
  'console_search_patients',
  'console_get_patient',
  'console_list_service_groups',
  'console_search_external_contacts',
  'console_scan_service_groups',
] as const;

export function tail(id: string | undefined | null): string {
  if (!id) return '-';
  return id.length <= 6 ? id : `…${id.slice(-6)}`;
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function buildConsoleAgentTools(deps: ConsoleAgentToolDeps): RegisteredTool[] {
  const tools: RegisteredTool[] = [];

  // 1. console_search_patients
  tools.push({
    name: 'console_search_patients',
    description:
      '按关键字/标签/状态搜索客户 Agent 里的患者（不返回健康详情与外部联系人 id）。用于把用户说的姓名定位到 patientId；有多个候选时应让用户确认。',
    parameters: CONSOLE_SEARCH_PATIENTS_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        properties: {
          items: { type: 'array' },
          total: { type: 'integer' },
          truncated: { type: 'boolean' },
          error: errorSchema(),
        },
        additionalProperties: true,
      },
      render: renderJson,
    },
    timeoutMs: 5_000,
    async execute(args, exec) {
      const turn = resolveTurn(deps, exec);
      const toolName = 'console_search_patients';
      const denied = checkPermission(deps, turn, toolName, 'patient.read');
      if (denied) return denied;
      if (!isRecord(args)) return fail(deps, turn, toolName, 'VALIDATION_FAILED', '参数必须是对象');

      const q = optionalText(args.q, 'q', 100);
      const tag = optionalText(args.tag, 'tag', 100);
      const status = optionalEnum(args.status, 'status', PATIENT_STATUSES);
      const limit = optionalLimit(args.limit, 20);
      for (const checked of [q, tag, status, limit]) {
        if (!checked.ok) {
          return fail(deps, turn, toolName, 'VALIDATION_FAILED', checked.message);
        }
      }
      if (!q.ok || !tag.ok || !status.ok || !limit.ok) {
        return fail(deps, turn, toolName, 'VALIDATION_FAILED', '参数校验失败');
      }
      const api = deps.patient();
      if (!api) {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '患者域未就绪，请稍后重试');
      }
      try {
        const patients = api.listPatients();
        const advisors = new Map(api.listAdvisors().map((item) => [item.id, item.name]));
        const filtered = patients
          .filter((patient) => patient.deletedAt === undefined)
          .filter((patient) => !status.value || patient.status === status.value)
          .filter((patient) => !tag.value || (patient.tags ?? []).includes(tag.value))
          .filter(
            (patient) =>
              !q.value ||
              [patient.displayName, patient.nickname, patient.remark].some((text) =>
                likeMatch(text, q.value),
              ),
          );
        const total = filtered.length;
        const items = filtered.slice(0, limit.value).map((patient) => ({
          patientId: patient.id,
          displayName: patient.displayName,
          tags: [...(patient.tags ?? [])],
          status: patient.status,
          advisorId: patient.advisorId ?? null,
          advisorName: patient.advisorId ? (advisors.get(patient.advisorId) ?? null) : null,
          lastActiveAt: patient.lastActiveAt ?? null,
        }));
        return ok(deps, turn, toolName, {
          items,
          total,
          truncated: total > limit.value,
        } satisfies SearchPatientsOutput, { summary: `items=${items.length}` });
      } catch {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '患者列表查询失败，请稍后重试');
      }
    },
  });

  // 2. console_get_patient
  tools.push({
    name: 'console_get_patient',
    description:
      '读取一位患者的客户 Agent 档案摘要（状态、同意、身份、标签、顾问、绑定服务群）。patientId 必须来自 console_search_patients 的结果，不要猜。',
    parameters: CONSOLE_GET_PATIENT_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        properties: {
          patientId: { type: 'string' },
          displayName: { type: 'string' },
          nickname: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          remark: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          status: { type: 'string' },
          consent: { type: 'string' },
          identityStatus: { type: 'string' },
          tags: { type: 'array' },
          advisorId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          advisorName: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          groups: { type: 'array' },
          lastActiveAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
          error: errorSchema(),
        },
        additionalProperties: true,
      },
      render: renderJson,
    },
    timeoutMs: 5_000,
    async execute(args, exec) {
      const turn = resolveTurn(deps, exec);
      const toolName = 'console_get_patient';
      const denied = checkPermission(deps, turn, toolName, 'patient.read');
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
        const advisors = new Map(api.listAdvisors().map((item) => [item.id, item.name]));
        const groupInfo = api.getPatientGroups(patient.id);
        const groups = (groupInfo?.groups ?? [])
          .filter((group) => group.kind !== 'dm')
          .map((group) => ({ id: group.id, name: group.name }));
        return ok(
          deps,
          turn,
          toolName,
          {
            patientId: patient.id,
            displayName: patient.displayName,
            nickname: patient.nickname ?? null,
            remark: patient.remark ?? null,
            status: patient.status,
            consent: patient.consent ?? 'unknown',
            identityStatus: patient.identityStatus ?? 'pending',
            tags: [...(patient.tags ?? [])],
            advisorId: patient.advisorId ?? null,
            advisorName: patient.advisorId ? (advisors.get(patient.advisorId) ?? null) : null,
            groups,
            lastActiveAt: patient.lastActiveAt ?? null,
          } satisfies GetPatientOutput,
          { targetTail: tail(patient.id), summary: `groups=${groups.length}` },
        );
      } catch {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '患者档案查询失败，请稍后重试');
      }
    },
  });

  // 3. console_list_service_groups
  tools.push({
    name: 'console_list_service_groups',
    description:
      '列出已登记的服务群及状态/顾问/成员数（不返回完整 roomId、不返回单聊合成通道）。可按状态或群名筛选。',
    parameters: CONSOLE_LIST_SERVICE_GROUPS_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        properties: {
          items: { type: 'array' },
          total: { type: 'integer' },
          truncated: { type: 'boolean' },
          error: errorSchema(),
        },
        additionalProperties: true,
      },
      render: renderJson,
    },
    timeoutMs: 5_000,
    async execute(args, exec) {
      const turn = resolveTurn(deps, exec);
      const toolName = 'console_list_service_groups';
      const denied = checkPermission(deps, turn, toolName, 'patient.read');
      if (denied) return denied;
      if (!isRecord(args)) return fail(deps, turn, toolName, 'VALIDATION_FAILED', '参数必须是对象');
      const status = optionalEnum(args.status, 'status', GROUP_STATUSES);
      const q = optionalText(args.q, 'q', 100);
      if (!status.ok) return fail(deps, turn, toolName, 'VALIDATION_FAILED', status.message);
      if (!q.ok) return fail(deps, turn, toolName, 'VALIDATION_FAILED', q.message);
      const api = deps.patient();
      if (!api) {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '患者域未就绪，请稍后重试');
      }
      try {
        const advisors = new Map(api.listAdvisors().map((item) => [item.id, item.name]));
        const filtered = api
          .listGroups()
          .filter((group) => group.deletedAt === undefined && group.kind !== 'dm')
          .filter((group) => !status.value || group.status === status.value)
          .filter((group) => likeMatch(group.name, q.value));
        const total = filtered.length;
        const items = filtered.slice(0, 50).map((group) => ({
          groupId: group.id,
          roomIdTail: tail(group.roomId),
          name: group.name,
          status: group.status,
          advisorId: group.advisorId ?? null,
          advisorName: group.advisorId ? (advisors.get(group.advisorId) ?? null) : null,
          memberCount: group.memberCount ?? 0,
          externalMemberCount: group.externalMemberCount ?? 0,
        }));
        return ok(
          deps,
          turn,
          toolName,
          { items, total, truncated: total > 50 } satisfies ListServiceGroupsOutput,
          { summary: `items=${items.length}` },
        );
      } catch {
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '服务群列表查询失败，请稍后重试');
      }
    },
  });

  // 4. console_search_external_contacts
  tools.push({
    name: 'console_search_external_contacts',
    description:
      '查询当前账号（企微成员）名下的个人微信客户（外部联系人），返回 externalUserId 供后续设为客户使用。未绑定企微身份或客户联系权限不足时会报错。',
    parameters: CONSOLE_SEARCH_EXTERNAL_CONTACTS_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        properties: {
          items: { type: 'array' },
          total: { type: 'integer' },
          truncated: { type: 'boolean' },
          error: errorSchema(),
        },
        additionalProperties: true,
      },
      render: renderJson,
    },
    timeoutMs: 8_000,
    async execute(args, exec) {
      const turn = resolveTurn(deps, exec);
      const toolName = 'console_search_external_contacts';
      const denied = checkPermission(deps, turn, toolName, 'patient.read');
      if (denied) return denied;
      if (!isRecord(args)) return fail(deps, turn, toolName, 'VALIDATION_FAILED', '参数必须是对象');
      const q = optionalText(args.q, 'q', 100);
      const limit = optionalLimit(args.limit, 20);
      if (!q.ok) return fail(deps, turn, toolName, 'VALIDATION_FAILED', q.message);
      if (!limit.ok) return fail(deps, turn, toolName, 'VALIDATION_FAILED', limit.message);
      const wecomUserId = turn.actor.wecomUserId?.trim();
      if (!wecomUserId) {
        return fail(
          deps,
          turn,
          toolName,
          'ADVISOR_NOT_BOUND',
          '当前账号未绑定企微身份，无法查询微信客户',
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
      let contacts: ConsoleAgentExternalContactsResult;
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
      const raw = contacts.items ?? [];
      const filtered = raw.filter(
        (item) => likeMatch(item.name, q.value) || likeMatch(item.remark, q.value),
      );
      const total = filtered.length;
      const items = filtered.slice(0, limit.value).map((item) => ({
        externalUserId: item.externalUserId,
        name: item.name ?? null,
        remark: item.remark ?? null,
      }));
      return ok(
        deps,
        turn,
        toolName,
        { items, total, truncated: total > limit.value } satisfies SearchExternalContactsOutput,
        { summary: `items=${items.length}` },
      );
    },
  });

  // 5. console_scan_service_groups
  tools.push({
    name: 'console_scan_service_groups',
    description:
      '立即触发一轮客户群自动发现（不等后台 5 分钟定时器），返回列出/新增/刷新/跳过的统计。只做发现登记，不会自动开始服务。',
    parameters: CONSOLE_SCAN_SERVICE_GROUPS_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        properties: {
          listed: { type: 'integer' },
          added: { type: 'integer' },
          refreshed: { type: 'integer' },
          skipped: { type: 'integer' },
          error: errorSchema(),
        },
        additionalProperties: true,
      },
      render: renderJson,
    },
    timeoutMs: 8_000,
    async execute(args, exec) {
      const turn = resolveTurn(deps, exec);
      const toolName = 'console_scan_service_groups';
      const denied = checkPermission(deps, turn, toolName, 'patient.write');
      if (denied) return denied;
      if (args !== undefined && args !== null && !isRecord(args)) {
        return fail(deps, turn, toolName, 'VALIDATION_FAILED', '参数必须是对象');
      }
      const admin = deps.wecomAdmin();
      if (!admin?.scanServiceGroupsNow) {
        return fail(
          deps,
          turn,
          toolName,
          'UPSTREAM_UNAVAILABLE',
          '服务群自动发现未启用或企微插件未就绪',
        );
      }
      try {
        const result = await admin.scanServiceGroupsNow();
        const listed = countOf(result?.listed);
        const added = countOf(result?.added);
        const refreshed = countOf(result?.refreshed);
        const skipped = countOf(result?.skipped);
        return ok(
          deps,
          turn,
          toolName,
          { listed, added, refreshed, skipped } satisfies ScanServiceGroupsOutput,
          { summary: `added=${added}` },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message === 'DISCOVERY_UNAVAILABLE') {
          return fail(
            deps,
            turn,
            toolName,
            'UPSTREAM_UNAVAILABLE',
            '服务群自动发现未启用（缺少客户联系凭据或配置已关闭）',
          );
        }
        return fail(deps, turn, toolName, 'UPSTREAM_UNAVAILABLE', '服务群扫描失败，请稍后重试');
      }
    },
  });

  return tools;
}
