/**
 * 控制台管理 Agent HTTP 接口（OPS-M1 / #324）。
 *
 * 只做 HTTP 适配、登录账号 → ConsoleAgentActor 投影与权限校验；执行逻辑在
 * zhiban-console-agent 插件（zhibanConsoleAgent 服务）。复用控制台现有
 * Router 鉴权 / 角色权限 / Origin / RateLimit，不引入新认证体系。
 */
import { ConsoleError } from '../../../src/p1/console-error.ts';
import { permissionsFor } from '../../../src/p1/console-types.ts';
import type {
  ConsoleAgentApi,
  ConsoleAgentActor,
  ConsoleAgentPageContext,
} from '../../../src/p1/console-agent/types.ts';
import { jsonResponse } from '../http.ts';
import type { RouteContext, Router } from '../http.ts';
import type { AuthActor } from '../auth.ts';

export interface ConsoleAgentRouteDeps {
  router: Router;
  tenantId: string;
  tenantActor: (rc: RouteContext) => AuthActor;
  getAgent: () => ConsoleAgentApi | undefined;
  /** 复位审计（不含对话正文） */
  audit: (
    actor: AuthActor,
    action: 'console_agent.reset',
    targetId: string | null,
    detail?: Record<string, unknown>,
  ) => void;
  log?: (line: string) => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toAgentActor(actor: AuthActor, tenantId: string): ConsoleAgentActor {
  const role = actor.account.role;
  if (role === 'platform') throw new ConsoleError('NOT_FOUND', '接口不存在');
  return {
    tenantId,
    accountId: actor.account.id,
    displayName: actor.account.displayName,
    role,
    permissions: permissionsFor(role),
    ...(actor.account.wecomUserId ? { wecomUserId: actor.account.wecomUserId } : {}),
  };
}

function requireAgent(deps: ConsoleAgentRouteDeps): ConsoleAgentApi {
  const api = deps.getAgent();
  if (!api) throw new ConsoleError('UPSTREAM_UNAVAILABLE', '管理 Agent 未启用');
  return api;
}

function parsePageContext(raw: unknown): ConsoleAgentPageContext | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    throw new ConsoleError('VALIDATION_FAILED', 'pageContext 必须是对象');
  }
  const context: ConsoleAgentPageContext = {};
  for (const field of ['path', 'patientId', 'patientName'] as const) {
    const value = raw[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      throw new ConsoleError('VALIDATION_FAILED', `pageContext.${field} 必须是字符串`);
    }
    if (value.length > 200) {
      throw new ConsoleError('VALIDATION_FAILED', `pageContext.${field} 最多 200 字`);
    }
    const trimmed = value.trim();
    if (trimmed !== '') context[field] = trimmed;
  }
  return Object.keys(context).length > 0 ? context : undefined;
}

function parseLimit(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new ConsoleError('VALIDATION_FAILED', 'limit 需为 1–100 的整数');
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new ConsoleError('VALIDATION_FAILED', 'limit 需为 1–100 的整数');
  }
  return value;
}

function isActionNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === 'ACTION_NOT_FOUND' || error.message.startsWith('ACTION_NOT_FOUND '))
  );
}

function mapActionError(error: unknown, deps: ConsoleAgentRouteDeps, stage: string): never {
  if (error instanceof ConsoleError) throw error;
  if (isActionNotFound(error)) {
    throw new ConsoleError('NOT_FOUND', '待确认操作不存在');
  }
  const message = error instanceof Error ? error.message : '';
  if (message === 'ACTIONS_UNAVAILABLE') {
    throw new ConsoleError('UPSTREAM_UNAVAILABLE', '管理 Agent 确认服务未就绪');
  }
  deps.log?.(
    `管理 Agent ${stage}失败：${error instanceof Error ? error.name : 'UNKNOWN'}`,
  );
  throw error;
}

export function registerConsoleAgentRoutes(deps: ConsoleAgentRouteDeps): void {
  const { router } = deps;

  // 对话：单次请求-响应；busy/timeout/error/empty 都是 200 业务结果
  router.add(
    'POST',
    '/console-agent/chat',
    async (rc) => {
      const sessionActor = deps.tenantActor(rc);
      const actor = toAgentActor(sessionActor, deps.tenantId);
      const body = await rc.json<Record<string, unknown>>();
      if (!isPlainRecord(body)) {
        throw new ConsoleError('VALIDATION_FAILED', '请求体必须是对象');
      }
      if (typeof body.text !== 'string') {
        throw new ConsoleError('VALIDATION_FAILED', 'text 必须是非空字符串');
      }
      const text = body.text.trim();
      if (text.length < 1 || text.length > 2000) {
        throw new ConsoleError('VALIDATION_FAILED', 'text 需为 1–2000 字');
      }
      const pageContext = parsePageContext(body.pageContext);
      const api = requireAgent(deps);
      try {
        const result = await api.sendMessage({
          actor,
          text,
          ...(pageContext ? { pageContext } : {}),
        });
        jsonResponse(rc.res, 200, result, rc.requestId);
      } catch (error) {
        mapActionError(error, deps, '对话');
      }
    },
    { permission: 'patient.read' },
  );

  // 确认待确认操作
  router.add(
    'POST',
    '/console-agent/actions/:id/confirm',
    async (rc) => {
      const sessionActor = deps.tenantActor(rc);
      const actor = toAgentActor(sessionActor, deps.tenantId);
      const api = requireAgent(deps);
      if (!api.confirmAction) {
        throw new ConsoleError('UPSTREAM_UNAVAILABLE', '管理 Agent 确认服务未就绪');
      }
      const actionId = String(rc.params.id ?? '').trim();
      if (actionId === '') throw new ConsoleError('VALIDATION_FAILED', '缺少操作 id');
      try {
        const result = await api.confirmAction({ actor, actionId });
        jsonResponse(rc.res, 200, result, rc.requestId);
      } catch (error) {
        mapActionError(error, deps, '确认操作');
      }
    },
    { permission: 'patient.write' },
  );

  // 保留/取消待确认操作
  router.add(
    'POST',
    '/console-agent/actions/:id/cancel',
    async (rc) => {
      const sessionActor = deps.tenantActor(rc);
      const actor = toAgentActor(sessionActor, deps.tenantId);
      const api = requireAgent(deps);
      if (!api.cancelAction) {
        throw new ConsoleError('UPSTREAM_UNAVAILABLE', '管理 Agent 确认服务未就绪');
      }
      const actionId = String(rc.params.id ?? '').trim();
      if (actionId === '') throw new ConsoleError('VALIDATION_FAILED', '缺少操作 id');
      try {
        const result = await api.cancelAction({ actor, actionId });
        jsonResponse(rc.res, 200, result, rc.requestId);
      } catch (error) {
        mapActionError(error, deps, '取消操作');
      }
    },
    { permission: 'patient.write' },
  );

  // 当前账号最近历史消息
  router.add(
    'GET',
    '/console-agent/history',
    async (rc) => {
      const sessionActor = deps.tenantActor(rc);
      const actor = toAgentActor(sessionActor, deps.tenantId);
      const limit = parseLimit(rc.query.get('limit'));
      const api = requireAgent(deps);
      try {
        const items = await api.history({
          actor,
          ...(limit !== undefined ? { limit } : {}),
        });
        jsonResponse(rc.res, 200, { items }, rc.requestId);
      } catch (error) {
        mapActionError(error, deps, '历史查询');
      }
    },
    { permission: 'patient.read' },
  );

  // 清空当前账号对话并重置会话
  router.add(
    'POST',
    '/console-agent/reset',
    async (rc) => {
      const sessionActor = deps.tenantActor(rc);
      const actor = toAgentActor(sessionActor, deps.tenantId);
      const api = requireAgent(deps);
      try {
        await api.reset({ actor });
      } catch (error) {
        mapActionError(error, deps, '重置对话');
      }
      deps.audit(sessionActor, 'console_agent.reset', actor.accountId);
      jsonResponse(rc.res, 200, { ok: true }, rc.requestId);
    },
    { permission: 'patient.read' },
  );
}
