/**
 * #41 / #39 / #40 / #59 插件装配单测：用假 DSH 上下文验证路由端到端。
 *
 * 不启动真实宿主、不连接企微；存储用内存领域表，患者 Agent 与企微只读入口用假实现。
 * PDF 断言依赖部署机上的中文字体：没有字体时只验证 502 降级，不伪造成功。
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { apply } from '../plugins/zhiban-console/index.ts';
import type { DshConsoleContext } from '../plugins/zhiban-console/index.ts';
import { CaptchaService } from '../src/p1/captcha.ts';
import { resolvePdfFont } from '../plugins/zhiban-console/pdf.ts';
import type { EvidenceDraftSource } from '../src/p1/evidence.ts';
import { permissionsFor } from '../src/p1/console-types.ts';
import { GuardService } from '../src/p1/guard.ts';
import type {
  GuardAlertRecord,
  RiskRuleCreateInput,
  RiskRuleRecord,
  RiskRuleUpdateInput,
} from '../src/p1/guard.ts';
import { KnowledgeService } from '../src/p1/knowledge.ts';
import type {
  KnowledgeCreateInput,
  KnowledgeQuery,
  KnowledgeRecord,
  KnowledgeUpdateInput,
} from '../src/p1/knowledge.ts';
import type { MemoryRecord } from '../src/p1/memory.ts';
import type { AdvisorRecord, ConsentStatus, Patient } from '../src/p1/types.ts';
import type { Draft } from '../src/c2/types.ts';
import type { MealLogRecord } from '../src/p1/vision.ts';
import {
  applyChronicPatch,
  emptyChronicProfile,
  type ChronicActor,
  type ChronicProfile,
  type ChronicProfilePatch,
} from '../src/p1/chronic.ts';

const ADMIN_PASSWORD = 'AdminPass123';
const PLATFORM_PASSWORD = 'PlatformPass123';

class FakeTable {
  readonly map = new Map<string, unknown>();

  entries(): IterableIterator<[string, unknown]> {
    return this.map.entries();
  }

  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
}

class FakeDomain {
  readonly tables = new Map<string, FakeTable>();

  table(name: string): FakeTable {
    let found = this.tables.get(name);
    if (!found) {
      found = new FakeTable();
      this.tables.set(name, found);
    }
    return found;
  }

  async close(): Promise<void> {}
}

class FakeBodyRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  socket = { remoteAddress: '203.0.113.10' };
  private readonly body: Buffer;
  private readonly listeners = new Map<string, Array<(...args: never[]) => void>>();

  constructor(init: {
    method: string;
    url: string;
    headers?: Record<string, string | string[] | undefined>;
    body?: Buffer;
  }) {
    this.method = init.method;
    this.url = init.url;
    this.headers = init.headers ?? {};
    this.body = init.body ?? Buffer.alloc(0);
  }

  on(event: string, listener: (...args: never[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    if (event === 'end') {
      queueMicrotask(() => {
        this.emit('data', this.body);
        this.emit('end');
      });
    }
    return this;
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      (listener as (...values: unknown[]) => void)(...args);
    }
  }
}

class FakeWebResponse {
  status = 0;
  headers: Record<string, string | number> = {};
  body = '';
  /** 二进制响应（图片等）原样保留，供断言字节 */
  readonly chunks: Buffer[] = [];
  headersSent = false;
  readonly done: Promise<void>;
  private resolveDone!: () => void;

  constructor() {
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
  }

  writeHead(status: number, headers: Record<string, string | number>): this {
    this.status = status;
    this.headers = { ...this.headers, ...headers };
    this.headersSent = true;
    return this;
  }

  write(chunk: string | Buffer): boolean {
    this.body += chunk.toString();
    if (typeof chunk !== 'string') this.chunks.push(chunk);
    return true;
  }

  end(chunk?: string | Buffer): this {
    if (chunk) this.write(chunk);
    this.headersSent = true;
    this.resolveDone();
    return this;
  }

  on(): this {
    return this;
  }

  json(): Record<string, unknown> {
    return JSON.parse(this.body) as Record<string, unknown>;
  }

  bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

interface FakeRoute {
  kind: 'exact' | 'prefix';
  path: string;
  handler: (req: FakeBodyRequest, res: FakeWebResponse) => unknown;
}

interface PatientApi {
  applySettings(patch: Record<string, unknown>): void;
  /** Agent 设定页展示的系统提示词 */
  systemPrompt?(): string;
  sandboxEnsure(patient: unknown): Promise<string>;
  sandboxReset(patient: unknown): Promise<string>;
  sandboxTurn(input: unknown): Promise<void>;
  sandboxInjectContext(sessionId: string, text: string): Promise<void>;
  getPatient(id: string): { id: string; displayName: string } | undefined;
  /** #59：数据安全页 / 服务记录导出 */
  consentStats?(): { agreed: number; unknown: number; disagreed: number; total: number };
  /** #55：饮食记录 */
  listMealLogs?(patientId: string): MealLogRecord[];
  getChronicProfile?(patientId: string): ChronicProfile;
  updateChronicProfile?(
    patientId: string,
    patch: ChronicProfilePatch,
    actor: ChronicActor,
  ): ChronicProfile;
  getPatientGroups?(id: string):
    | {
        patient: { id: string; displayName: string };
        groups: Array<{ id: string; name: string; roomId: string }>;
      }
    | undefined;
  /** #60 上线：群列表与状态更新 */
  listGroups?(): FakeGroup[];
  updateGroup?(
    groupId: string,
    patch: { name?: string; status?: string; advisorId?: string },
  ): FakeGroup;
  /** 确认 / 改绑患者身份 */
  setPatientIdentity?(
    groupId: string,
    patientId: string,
    externalUserId: string,
    opts?: { displayName?: string },
  ): Patient;
  /** 服务群成员列表（用于「设为患者」选择） */
  listGroupMembers?(groupId: string): Array<{
    id: string;
    externalUserId?: string;
    externalUserIdTail?: string;
    displayName: string;
    isExternal: boolean;
    role: string;
    consent: string;
  }>;
}

interface FakeGroup {
  id: string;
  roomId: string;
  name: string;
  nameSource: string;
  status: 'pending' | 'serving' | 'collect_only' | 'disabled';
  advisorId?: string;
  patientIds: string[];
  memberCount: number;
  externalMemberCount: number;
  consent: { agreed: number; unknown: number; disagreed: number };
  lastActiveAt?: number;
  demo: boolean;
  createdAt: number;
  updatedAt: number;
}

class FakeConsoleContext {
  readonly provided = new Map<string, unknown>();
  readonly listeners = new Map<string, Set<(data: unknown) => void>>();
  readonly logger = { info: (_line: string): void => undefined };
  readonly domain = new FakeDomain();
  readonly appliedSettings: Array<Record<string, unknown>> = [];
  readonly turns: unknown[] = [];
  route?: FakeRoute;
  effectFn?: () => unknown;
  cleanup?: () => Promise<void>;

  effect(fn: () => unknown): void {
    this.effectFn = fn;
  }

  emit(): void {
    // 控制台自己不经 ctx.emit 广播
  }

  provide(name: string, value: unknown): void {
    this.provided.set(name, value);
  }

  get<T = unknown>(name: string): T | undefined {
    return this.provided.get(name) as T | undefined;
  }

  on(type: string, listener: (data: unknown) => void): () => boolean {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
    return () => set.delete(listener);
  }

  emitTo(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(data);
  }

  readonly storageDomain = {
    open: async (): Promise<FakeDomain> => this.domain,
  };

  readonly webServer = {
    register: (route: FakeRoute): (() => void) => {
      this.route = route;
      return () => {
        this.route = undefined;
      };
    },
  };

  patientApi: PatientApi = {
    applySettings: (patch) => this.appliedSettings.push(patch),
    systemPrompt: () => '你是「小安」。【说话方式】\n- 像语音转文字。',
    sandboxEnsure: async () => 'sess_sandbox_1',
    sandboxReset: async () => 'sess_sandbox_2',
    sandboxTurn: async (input) => {
      this.turns.push(input);
    },
    sandboxInjectContext: async () => undefined,
    getPatient: () => undefined,
  };

  async start(): Promise<void> {
    const cleanup = await this.effectFn?.();
    if (typeof cleanup === 'function') {
      this.cleanup = cleanup as () => Promise<void>;
    }
  }
}

function config(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'tn_test',
    tenant: { name: '安康健康管理中心', agentName: '小安' },
    admin: { username: 'admin', displayName: '林主管', password: ADMIN_PASSWORD },
    platform: { username: 'platform', displayName: '平台运营', password: PLATFORM_PASSWORD },
    cookieSecure: false,
    allowedOrigins: ['https://console.example.com'],
    // 绝大多数用例只验证登录以外的路由；验证码另有用例显式开启。
    captcha: { enabled: false },
    ...overrides,
  };
}

async function start(
  overrides: Record<string, unknown> = {},
  setup?: (ctx: FakeConsoleContext) => void,
) {
  const ctx = new FakeConsoleContext();
  ctx.provide('zhibanPatient', ctx.patientApi);
  apply(ctx as unknown as DshConsoleContext, config(overrides));
  setup?.(ctx);
  await ctx.start();
  assert.ok(ctx.route);

  const call = async (
    method: string,
    path: string,
    options: {
      body?: unknown;
      cookie?: string;
      headers?: Record<string, string>;
      rawBody?: Buffer;
    } = {},
  ) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.cookie) headers.cookie = options.cookie;
    let body: Buffer | undefined;
    if (options.rawBody) {
      body = options.rawBody;
    } else if (options.body !== undefined) {
      body = Buffer.from(JSON.stringify(options.body));
      headers['content-type'] = 'application/json';
    }
    const req = new FakeBodyRequest({ method, url: path, headers, body });
    const res = new FakeWebResponse();
    ctx.route!.handler(req, res);
    await res.done;
    return res;
  };

  return { ctx, call };
}

/** 从 Set-Cookie 里取出可直接回传的 Cookie 头 */
function cookieOf(res: FakeWebResponse): string {
  const raw = String(res.headers['set-cookie'] ?? '');
  assert.ok(raw.includes('HttpOnly'));
  assert.ok(raw.includes('SameSite=Lax'));
  assert.ok(raw.includes('Max-Age=604800'));
  return raw.split(';')[0]!;
}

async function login(call: Awaited<ReturnType<typeof start>>['call'], username: string, password: string) {
  const res = await call('POST', '/zhiban/api/auth/login', { body: { username, password } });
  assert.equal(res.status, 200);
  return { res, cookie: cookieOf(res) };
}

test('登录 → 会话 → 租户读取/修改（保存即生效到患者运行时）', async () => {
  const { ctx, call } = await start();

  const unauthenticated = await call('GET', '/zhiban/api/auth/session');
  assert.equal(unauthenticated.status, 401);

  const bad = await call('POST', '/zhiban/api/auth/login', {
    body: { username: 'admin', password: 'WrongPass123' },
  });
  assert.equal(bad.status, 401);
  assert.equal((bad.json() as { error: { code: string } }).error.code, 'INVALID_CREDENTIALS');

  const { res, cookie } = await login(call, 'admin', ADMIN_PASSWORD);
  const loginBody = res.json() as { account: Record<string, unknown>; tenant: Record<string, unknown> };
  assert.equal(loginBody.account.role, 'admin');
  assert.equal('passwordHash' in loginBody.account, false);
  assert.equal(loginBody.tenant.id, 'tn_test');

  const session = await call('GET', '/zhiban/api/auth/session', { cookie });
  assert.equal(session.status, 200);
  const sessionBody = session.json() as { permissions: string[]; tenant: { name: string } };
  assert.equal(sessionBody.tenant.name, '安康健康管理中心');
  assert.ok(sessionBody.permissions.includes('tenant.write'));

  const patched = await call('PATCH', '/zhiban/api/tenant', {
    cookie,
    body: { agentName: '小新', tone: '耐心、简短', settings: { writeMinutesPerDraft: 5 } },
  });
  assert.equal(patched.status, 200);
  const tenant = patched.json() as {
    agentName: string;
    tone: string;
    settings: { writeMinutesPerDraft: number };
  };
  assert.equal(tenant.agentName, '小新');
  assert.equal(tenant.tone, '耐心、简短');
  assert.equal(tenant.settings.writeMinutesPerDraft, 5);
  assert.deepEqual(ctx.appliedSettings.at(-1), {
    agentName: '小新',
    patientTerm: '患者',
    tone: '耐心、简短',
  });

  const audited = await call('GET', '/zhiban/api/audit?action=tenant.update', { cookie });
  assert.equal(audited.status, 200);
  assert.equal((audited.json() as { total: number }).total, 1);

  // Agent 设定页要能看到当前注入的提示词（只读）
  const prompt = await call('GET', '/zhiban/api/settings/agent/prompt', { cookie });
  assert.equal(prompt.status, 200);
  const promptBody = prompt.json() as { prompt: string };
  assert.match(promptBody.prompt, /【说话方式】/);

  const unauthorized = await call('GET', '/zhiban/api/settings/agent/prompt');
  assert.equal(unauthorized.status, 401);
});

test('#60 群管理：列表过滤/排序、状态更新、审计与写权限', async () => {
  const { ctx, call } = await start();
  const base = {
    roomId: 'wr_demo_1',
    nameSource: 'config',
    advisorId: 'adv_1',
    patientIds: ['pat_1'],
    memberCount: 2,
    externalMemberCount: 1,
    consent: { agreed: 1, unknown: 0, disagreed: 0 },
    demo: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
  const groups: FakeGroup[] = [
    { ...base, id: 'grp_1', name: '陈嘉禾', status: 'pending', lastActiveAt: 2_000 },
    {
      ...base,
      id: 'grp_2',
      roomId: 'wr_demo_2',
      name: '周敏',
      status: 'serving',
      lastActiveAt: 1_000,
    },
  ];
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  ctx.patientApi.listGroups = () => groups;
  ctx.patientApi.updateGroup = (groupId, patch) => {
    updates.push({ id: groupId, patch });
    const group = groups.find((item) => item.id === groupId);
    assert.ok(group);
    if (patch.name !== undefined) group.name = patch.name;
    if (patch.status !== undefined) group.status = patch.status as FakeGroup['status'];
    if (patch.advisorId !== undefined) group.advisorId = patch.advisorId;
    group.updatedAt += 1;
    return group;
  };
  // #106：服务状态变更应同步到企微存档白名单
  const serviceCalls: Array<{ action: string; roomId: string }> = [];
  ctx.provide('zhibanWecomAdmin', {
    releaseQueue: async () => ({ releasedDraftId: 'draft_0', nextDraftId: null }),
    restoreAdvisor: () => ({
      id: 'adv_1',
      name: '顾问',
      status: 'active',
      consecutiveMisroutes: 0,
    }),
    activateServiceGroup: ({ roomId }: { roomId: string }) => {
      serviceCalls.push({ action: 'activate', roomId });
      return { roomId, name: '群', allowed: true };
    },
    deactivateServiceGroup: (roomId: string) => {
      serviceCalls.push({ action: 'deactivate', roomId });
      return { roomId, allowed: false };
    },
  });

  const admin = await login(call, 'admin', ADMIN_PASSWORD);
  const pending = await call('GET', '/zhiban/api/groups?status=pending', { cookie: admin.cookie });
  assert.equal(pending.status, 200);
  const pendingBody = pending.json() as { items: FakeGroup[]; total: number };
  assert.equal(pendingBody.total, 1);
  assert.equal(pendingBody.items[0]!.name, '陈嘉禾');

  const sorted = await call('GET', '/zhiban/api/groups?sort=name', { cookie: admin.cookie });
  assert.equal(sorted.status, 200);
  assert.deepEqual(
    (sorted.json() as { items: FakeGroup[] }).items.map((item) => item.name),
    ['陈嘉禾', '周敏'],
  );

  const badSort = await call('GET', '/zhiban/api/groups?sort=password', { cookie: admin.cookie });
  assert.equal(badSort.status, 422);

  const patched = await call('PATCH', '/zhiban/api/groups/grp_1', {
    cookie: admin.cookie,
    body: { status: 'serving', name: '陈嘉禾（演示）' },
  });
  assert.equal(patched.status, 200);
  const patchedBody = patched.json() as unknown as FakeGroup;
  assert.equal(patchedBody.status, 'serving');
  assert.equal(patchedBody.name, '陈嘉禾（演示）');
  assert.deepEqual(updates[0], {
    id: 'grp_1',
    patch: { name: '陈嘉禾（演示）', status: 'serving' },
  });
  assert.deepEqual(serviceCalls, [{ action: 'activate', roomId: 'wr_demo_1' }]);

  const stopped = await call('PATCH', '/zhiban/api/groups/grp_2', {
    cookie: admin.cookie,
    body: { status: 'disabled' },
  });
  assert.equal(stopped.status, 200);
  assert.deepEqual(serviceCalls.at(-1), { action: 'deactivate', roomId: 'wr_demo_2' });

  const audit = await call('GET', '/zhiban/api/audit?action=group.update', { cookie: admin.cookie });
  assert.equal((audit.json() as { total: number }).total, 2);

  const badStatus = await call('PATCH', '/zhiban/api/groups/grp_1', {
    cookie: admin.cookie,
    body: { status: 'sleeping' },
  });
  assert.equal(badStatus.status, 422);

  const created = await call('POST', '/zhiban/api/accounts', {
    cookie: admin.cookie,
    body: {
      username: 'viewer.groups',
      displayName: '只读二号',
      role: 'viewer',
      password: 'ViewerPass456',
    },
  });
  assert.equal(created.status, 201);
  const viewer = await login(call, 'viewer.groups', 'ViewerPass456');
  const readable = await call('GET', '/zhiban/api/groups', { cookie: viewer.cookie });
  assert.equal(readable.status, 200);
  const forbidden = await call('PATCH', '/zhiban/api/groups/grp_1', {
    cookie: viewer.cookie,
    body: { status: 'serving' },
  });
  assert.equal(forbidden.status, 403);
});

test('非法 Origin 被拒；白名单来源与无 Origin 放行', async () => {
  const { call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const evil = await call('PATCH', '/zhiban/api/tenant', {
    cookie,
    headers: { origin: 'https://evil.example.com' },
    body: { tone: '正常' },
  });
  assert.equal(evil.status, 403);

  const allowed = await call('PATCH', '/zhiban/api/tenant', {
    cookie,
    headers: { origin: 'https://console.example.com', host: 'console.example.com' },
    body: { tone: '正常' },
  });
  assert.equal(allowed.status, 200);

  const sameOrigin = await call('POST', '/zhiban/api/auth/logout', {
    cookie,
    headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
  });
  assert.equal(sameOrigin.status, 204);
  assert.match(String(sameOrigin.headers['set-cookie']), /Max-Age=0/);

  const expired = await call('GET', '/zhiban/api/auth/session', { cookie });
  assert.equal(expired.status, 401);
});

test('账号管理：创建只读账号，权限矩阵限制写操作，密码不泄漏', async () => {
  const { call } = await start();
  const admin = await login(call, 'admin', ADMIN_PASSWORD);

  const created = await call('POST', '/zhiban/api/accounts', {
    cookie: admin.cookie,
    body: {
      username: 'viewer.one',
      displayName: '只读一号',
      role: 'viewer',
      password: 'ViewerPass123',
    },
  });
  assert.equal(created.status, 201);
  const createdBody = created.json() as Record<string, unknown>;
  assert.equal(createdBody.username, 'viewer.one');
  assert.equal('passwordHash' in createdBody, false);

  const matrix = await call('GET', '/zhiban/api/accounts/permission-matrix', {
    cookie: admin.cookie,
  });
  assert.equal(matrix.status, 200);
  const matrixBody = matrix.json() as { roles: Array<{ role: string; permissions: string[] }> };
  assert.deepEqual(matrixBody.roles.map((role) => role.role), ['admin', 'supervisor', 'viewer']);

  const viewer = await login(call, 'viewer.one', 'ViewerPass123');
  const forbidden = await call('PATCH', '/zhiban/api/tenant', {
    cookie: viewer.cookie,
    body: { tone: '越权' },
  });
  assert.equal(forbidden.status, 403);

  const canReadAlerts = await call('GET', '/zhiban/api/alerts', { cookie: viewer.cookie });
  assert.equal(canReadAlerts.status, 200);

  const list = await call('GET', '/zhiban/api/accounts', { cookie: admin.cookie });
  assert.equal(list.status, 200);
  const listBody = list.json() as { total: number; items: Array<Record<string, unknown>> };
  assert.equal(listBody.total, 2);
  assert.equal(listBody.items.some((item) => 'passwordHash' in item), false);
});

test('平台账号访问租户接口一律 404', async () => {
  const { call } = await start();
  const platform = await login(call, 'platform', PLATFORM_PASSWORD);
  for (const path of ['/zhiban/api/tenant', '/zhiban/api/alerts', '/zhiban/api/audit']) {
    const res = await call('GET', path, { cookie: platform.cookie });
    assert.equal(res.status, 404, path);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'NOT_FOUND');
  }
});

test('告警事件入库、列表、详情、处理；重复处理 409，已解决计数扣除', async () => {
  const { ctx, call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  ctx.emitTo('alert.created', {
    kind: 'MISROUTE',
    message: '发错群',
    advisorId: 'adv_1',
    draftId: 'draft_1',
  });
  ctx.emitTo('alert.created', { kind: 'UNKNOWN' });

  const list = await call('GET', '/zhiban/api/alerts', { cookie });
  assert.equal(list.status, 200);
  const listBody = list.json() as { total: number; items: Array<{ id: string; kind: string }> };
  assert.equal(listBody.total, 1);
  assert.equal(listBody.items[0]!.kind, 'misroute');
  const alertId = listBody.items[0]!.id;

  const count = await call('GET', '/zhiban/api/alerts/unresolved-count', { cookie });
  assert.deepEqual(count.json(), { open: 1, acknowledged: 0, total: 1 });

  const detail = await call('GET', `/zhiban/api/alerts/${alertId}`, { cookie });
  assert.equal(detail.status, 200);
  const detailBody = detail.json() as { alert: { id: string }; draft: unknown; advisor: unknown };
  assert.equal(detailBody.alert.id, alertId);
  assert.equal(detailBody.draft, null);
  assert.equal(detailBody.advisor, null);

  const resolved = await call('POST', `/zhiban/api/alerts/${alertId}/resolve`, {
    cookie,
    body: { note: '已与顾问确认' },
  });
  assert.equal(resolved.status, 200);
  assert.equal((resolved.json() as { status: string }).status, 'resolved');

  const again = await call('POST', `/zhiban/api/alerts/${alertId}/resolve`, {
    cookie,
    body: { note: '重复' },
  });
  assert.equal(again.status, 409);

  const after = await call('GET', '/zhiban/api/alerts/unresolved-count', { cookie });
  assert.deepEqual(after.json(), { open: 0, acknowledged: 0, total: 0 });
});

test('告警列表与未解决计数支持按来源筛选：角标只算员工群发言', async () => {
  const { ctx, call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  ctx.emitTo('alert.created', { kind: 'remind' });
  ctx.emitTo('alert.created', {
    kind: 'redline',
    source: 'staff',
    title: '员工发言命中红线',
    advisorId: 'adv_1',
  });

  const staff = await call('GET', '/zhiban/api/alerts?source=staff', { cookie });
  assert.equal(staff.status, 200);
  const staffBody = staff.json() as { total: number; items: Array<{ source?: string }> };
  assert.equal(staffBody.total, 1);
  assert.equal(staffBody.items[0]!.source, 'staff');

  const staffCount = await call('GET', '/zhiban/api/alerts/unresolved-count?source=staff', {
    cookie,
  });
  assert.deepEqual(staffCount.json(), { open: 1, acknowledged: 0, total: 1 });

  const allCount = await call('GET', '/zhiban/api/alerts/unresolved-count', { cookie });
  assert.deepEqual(allCount.json(), { open: 2, acknowledged: 0, total: 2 });

  // 拼错的 source 不改变筛选条件，仍返回全部
  const bogus = await call('GET', '/zhiban/api/alerts?source=bogus', { cookie });
  assert.equal((bogus.json() as { total: number }).total, 2);
});

test('Idempotency-Key 使重复的写操作返回缓存结果', async () => {
  const { ctx, call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);
  ctx.emitTo('alert.created', { kind: 'remind' });
  const list = await call('GET', '/zhiban/api/alerts', { cookie });
  const alertId = (list.json() as { items: Array<{ id: string }> }).items[0]!.id;

  const headers = { 'idempotency-key': 'test-key-1' };
  const first = await call('POST', `/zhiban/api/alerts/${alertId}/resolve`, {
    cookie,
    headers,
    body: { note: '处理完成' },
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers['x-idempotent-replay'], undefined);

  const second = await call('POST', `/zhiban/api/alerts/${alertId}/resolve`, {
    cookie,
    headers,
    body: { note: '处理完成' },
  });
  assert.equal(second.status, 200);
  assert.equal(second.headers['x-idempotent-replay'], 'true');
  assert.deepEqual(second.json(), first.json());
});

test('沙盒：建会话、发消息、sink 草稿、四种动作与状态', async () => {
  const { ctx, call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const created = await call('POST', '/zhiban/api/sandbox/session', { cookie });
  assert.equal(created.status, 200);
  const view = created.json() as {
    session: { id: string; patient: { id: string } };
    quota: { usedToday: number };
  };
  assert.match(view.session.patient.id, /^pat_sandbox_/);

  const posted = await call('POST', '/zhiban/api/sandbox/messages', {
    cookie,
    body: { kind: 'text', text: '我对海鲜过敏' },
  });
  assert.equal(posted.status, 202);
  assert.equal((posted.json() as { quota: { usedToday: number } }).quota.usedToday, 1);

  // 患者运行时把草稿交回控制台的 sink
  const sink = ctx.provided.get('zhibanSandboxSink') as {
    enqueueDraft(input: Record<string, unknown>): { draftId: string; version: number };
  };
  const draft = sink.enqueueDraft({
    sessionId: 'sess_sandbox_1',
    patientId: view.session.patient.id,
    groupId: 'grp_sandbox_acc_1',
    groupName: '体验客户群',
    body: '晚餐避开海鲜。',
    inboundSummary: '患者对海鲜过敏',
    riskLevel: 'low',
    fallback: false,
  });
  assert.match(draft.draftId, /^draft_sbx_/);

  const state = await call('GET', '/zhiban/api/sandbox/state', { cookie });
  assert.equal(state.status, 200);
  const stateBody = state.json() as { messages: unknown[]; drafts: Array<{ id: string; status: string }> };
  assert.equal(stateBody.messages.length, 1);
  assert.equal(stateBody.drafts.length, 1);
  assert.equal(stateBody.drafts[0]!.status, 'PUSHED');

  const action = await call('POST', `/zhiban/api/sandbox/drafts/${draft.draftId}/actions`, {
    cookie,
    body: { action: 'send_original' },
  });
  assert.equal(action.status, 200);
  assert.equal((action.json() as { outcome: string }).outcome, 'verified');

  const reset = await call('POST', '/zhiban/api/sandbox/session/reset', { cookie });
  assert.equal(reset.status, 200);
  assert.equal((reset.json() as { quota: { usedToday: number } }).quota.usedToday, 1);

  const afterReset = await call('GET', '/zhiban/api/sandbox/state', { cookie });
  assert.equal((afterReset.json() as { messages: unknown[] }).messages.length, 0);
});

test('审计 CSV 导出带 BOM 与表头，并记录导出动作', async () => {
  const { call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const csv = await call('GET', '/zhiban/api/audit/export.csv?result=success', { cookie });
  assert.equal(csv.status, 200);
  assert.match(String(csv.headers['content-type']), /^text\/csv/);
  assert.match(String(csv.headers['content-disposition']), /attachment/);
  assert.equal(csv.body.startsWith('﻿'), true);
  assert.match(csv.body, /id,tenantId,actorType,actorId,actorName,action/);
  assert.equal(csv.body.includes('auth.login'), true);

  const audits = await call('GET', '/zhiban/api/audit?action=audit.export', { cookie });
  assert.equal((audits.json() as { total: number }).total, 1);
});

test('未知路径 404、错误方法 405；卸载时释放路由', async () => {
  const { ctx, call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const missing = await call('GET', '/zhiban/api/nope', { cookie });
  assert.equal(missing.status, 404);
  const wrongMethod = await call('DELETE', '/zhiban/api/tenant', { cookie });
  assert.equal(wrongMethod.status, 405);

  await ctx.cleanup?.();
});

// ---------- #59 数据与安全 / 证据链导出 ----------

function draftSource(overrides: Partial<EvidenceDraftSource> = {}): EvidenceDraftSource {
  return {
    id: 'draft_1',
    advisorId: 'adv_1',
    advisorName: '陈顾问',
    groupRoomId: 'room_1',
    groupName: '康养服务群',
    customerName: '张女士',
    inboundSummary: '客户询问晚餐怎么吃',
    inboundMessageIds: ['m_in_1'],
    mediaIds: [],
    body: '晚餐清淡一点，避开海鲜。',
    version: 2,
    revisions: [
      { version: 1, body: '晚餐清淡一点。', createdBy: 'agent', createdAt: 1_700_000_000_000 },
      {
        version: 2,
        body: '晚餐清淡一点，避开海鲜。',
        instruction: '加上忌口提醒',
        createdBy: 'staff',
        createdAt: 1_700_000_100_000,
      },
    ],
    status: 'VERIFIED',
    riskLevel: 'low',
    sentVersion: 2,
    verification: {
      outcome: 'VERIFIED',
      matchedMsgId: 'm_sent_1',
      matchedRoomId: 'room_1',
      similarity: 1,
      checkedAt: 1_700_000_200_000,
    },
    ackAction: 'sent',
    ackAt: 1_700_000_200_000,
    createdAt: 1_700_000_000_000,
    pushedAt: 1_700_000_050_000,
    citedMemoryIds: [],
    citedKnowledgeIds: ['kb_1'],
    inbound: [
      {
        msgid: 'm_in_1',
        from: 'wx_customer',
        text: '晚上能吃海鲜吗？',
        msgtime: 1_700_000_000_000,
      },
    ],
    sent: { msgid: 'm_sent_1', text: '晚餐清淡一点，避开海鲜。', msgtime: 1_700_000_200_000 },
    ...overrides,
  };
}

function installEvidencePorts(ctx: FakeConsoleContext): void {
  ctx.provide('zhibanWecomAdmin', {
    async getDraftEvidence(draftId: string) {
      return draftId === 'draft_1' ? draftSource() : undefined;
    },
    async listDraftsByRooms() {
      return [draftSource()];
    },
  });
  ctx.patientApi.consentStats = () => ({ agreed: 2, unknown: 1, disagreed: 0, total: 3 });
  ctx.patientApi.getPatientGroups = (id) =>
    id === 'pat_1'
      ? {
          patient: { id: 'pat_1', displayName: '张女士' },
          groups: [{ id: 'grp_1', name: '康养服务群', roomId: 'room_1' }],
        }
      : undefined;
}

test('数据与安全页：部署事实、留存口径、同意统计、角色与导出计数来自实时数据', async () => {
  const { ctx, call } = await start();
  installEvidencePorts(ctx);
  const admin = await login(call, 'admin', ADMIN_PASSWORD);

  const forbidden = await call('GET', '/zhiban/api/settings/security');
  assert.equal(forbidden.status, 401);

  const res = await call('GET', '/zhiban/api/settings/security', { cookie: admin.cookie });
  assert.equal(res.status, 200);
  const body = res.json() as {
    deployment: {
      dataRegion: string;
      modelRegion: string;
      modelService: string;
      transport: string;
      dataStores: string[];
    };
    retention: { notice: string; autoDelete: boolean };
    consent: { agreed: number; unknown: number; disagreed: number; total: number };
    access: { roles: Array<{ role: string; permissions: string[] }> };
    audit: { events30d: number; exports30d: number; lastExportAt: number | null };
    pdf: { fontConfigured: boolean };
  };
  assert.equal(body.deployment.dataRegion, '中国大陆境内');
  assert.equal(body.deployment.modelService, 'DeepSeek（境内）');
  assert.match(body.deployment.transport, /HTTP/); // 测试配置 cookieSecure:false
  assert.ok(body.deployment.dataStores.length >= 2);
  assert.equal(body.retention.notice, '按合同约定；当前演示环境不自动删除');
  assert.equal(body.retention.autoDelete, false);
  assert.deepEqual(body.consent, { agreed: 2, unknown: 1, disagreed: 0, total: 3 });
  assert.deepEqual(
    body.access.roles.map((role) => role.role),
    ['admin', 'supervisor', 'viewer'],
  );
  assert.equal(body.access.roles.find((role) => role.role === 'viewer')!.permissions.includes('export'), false);
  assert.equal(body.audit.exports30d, 0);
  assert.equal(body.pdf.fontConfigured, resolvePdfFont({}) !== undefined);

  // 只读账号可看页面，但不能导出
  const created = await call('POST', '/zhiban/api/accounts', {
    cookie: admin.cookie,
    body: { username: 'viewer.sec', displayName: '只读二号', role: 'viewer', password: 'ViewerPass123' },
  });
  assert.equal(created.status, 201);
  const viewer = await login(call, 'viewer.sec', 'ViewerPass123');
  const viewerOverview = await call('GET', '/zhiban/api/settings/security', { cookie: viewer.cookie });
  assert.equal(viewerOverview.status, 200);

  const viewerExport = await call('GET', '/zhiban/api/drafts/draft_1/evidence.pdf', {
    cookie: viewer.cookie,
  });
  assert.equal(viewerExport.status, 403);
});

test('证据链 PDF：权限、404、字体缺失降级与导出审计', async () => {
  const { ctx, call } = await start();
  installEvidencePorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const unauth = await call('GET', '/zhiban/api/drafts/draft_1/evidence.pdf');
  assert.equal(unauth.status, 401);

  const unknown = await call('GET', '/zhiban/api/drafts/draft_404/evidence.pdf', { cookie });
  assert.equal(unknown.status, 404);
  assert.equal((unknown.json() as { error: { code: string } }).error.code, 'NOT_FOUND');

  const font = resolvePdfFont({});
  const pdf = await call('GET', '/zhiban/api/drafts/draft_1/evidence.pdf', { cookie });
  if (!font) {
    assert.equal(pdf.status, 502);
    assert.equal((pdf.json() as { error: { code: string } }).error.code, 'UPSTREAM_UNAVAILABLE');
  } else {
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    assert.match(String(pdf.headers['content-disposition']), /filename="evidence-draft_1\.pdf"/);
    assert.match(pdf.body, /^%PDF-1\./);
  }

  const audit = await call('GET', '/zhiban/api/audit?action=evidence.export', { cookie });
  assert.equal((audit.json() as { total: number }).total, font ? 1 : 0);
});

test('证据链 PDF：企微插件未就绪时返回 502，不产生审计', async () => {
  const { call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const res = await call('GET', '/zhiban/api/drafts/draft_1/evidence.pdf', { cookie });
  assert.equal(res.status, 502);
  assert.equal((res.json() as { error: { code: string } }).error.code, 'UPSTREAM_UNAVAILABLE');
  const audit = await call('GET', '/zhiban/api/audit?action=evidence.export', { cookie });
  assert.equal((audit.json() as { total: number }).total, 0);
});

test('患者服务记录 PDF：时间范围校验、404、导出审计与文件名', async () => {
  const { ctx, call } = await start();
  installEvidencePorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const unknown = await call('GET', '/zhiban/api/patients/pat_404/records.pdf', { cookie });
  assert.equal(unknown.status, 404);

  const invalid = await call('GET', '/zhiban/api/patients/pat_1/records.pdf?from=2000&to=1000', {
    cookie,
  });
  assert.equal(invalid.status, 422);
  assert.equal((invalid.json() as { error: { code: string } }).error.code, 'VALIDATION_FAILED');

  const font = resolvePdfFont({});
  const pdf = await call('GET', '/zhiban/api/patients/pat_1/records.pdf', { cookie });
  if (!font) {
    assert.equal(pdf.status, 502);
  } else {
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    assert.match(String(pdf.headers['content-disposition']), /filename="records-pat_1\.pdf"/);
    assert.match(pdf.body, /^%PDF-1\./);
  }

  const audit = await call('GET', '/zhiban/api/audit?action=records.export', { cookie });
  assert.equal((audit.json() as { total: number }).total, font ? 1 : 0);
});

test('#55 饮食记录：按患者读取、时间过滤、分页，照片经鉴权接口回读且不暴露服务器路径', async () => {
  const { ctx, call } = await start();
  ctx.patientApi.getPatient = (id) =>
    id === 'pat_1' ? { id: 'pat_1', displayName: '张女士' } : undefined;
  // 存档里扩展名不可信：真实文件是 PNG，路径故意写成 .jpg
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x01, 0x02, 0x03, 0x04]),
  ]);
  const photoDir = await mkdtemp(join(tmpdir(), 'zhiban-meal-'));
  const photoPath = join(photoDir, 'dinner.jpg');
  await writeFile(photoPath, png);
  // 同一餐的多张原图（如煎饼 + 可乐）：第二条照片走 ?index=1 回读
  const colaPath = join(photoDir, 'cola.jpg');
  const colaPng = Buffer.concat([png, Buffer.from([0x05, 0x06])]);
  await writeFile(colaPath, colaPng);

  const records: MealLogRecord[] = [
    {
      id: 'meal_2',
      tenantId: 'tn_test',
      patientId: 'pat_1',
      groupId: 'grp_1',
      messageId: 'msg_2',
      mediaPath: photoPath,
      mediaPaths: [photoPath, colaPath],
      mealType: 'dinner',
      foods: [{ name: '清蒸鲈鱼', portion: '约 150g' }],
      confidence: 0.9,
      sandbox: false,
      createdAt: 1_700_000_200_000,
    },
    {
      id: 'meal_1',
      tenantId: 'tn_test',
      patientId: 'pat_1',
      groupId: 'grp_1',
      mealType: 'lunch',
      foods: [{ name: '番茄炒蛋' }],
      confidence: 0.7,
      sandbox: false,
      createdAt: 1_700_000_000_000,
    },
  ];
  ctx.patientApi.listMealLogs = (patientId) =>
    patientId === 'pat_1' ? records : [];
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const all = await call('GET', '/zhiban/api/patients/pat_1/meal-logs', { cookie });
  assert.equal(all.status, 200);
  const body = all.json() as { items: Array<Record<string, unknown>>; total: number };
  assert.equal(body.total, 2);
  assert.equal(body.items[0]!.id, 'meal_2');
  assert.equal(body.items[0]!.photoUrl, '/zhiban/api/patients/pat_1/meal-logs/meal_2/photo');
  assert.deepEqual(body.items[0]!.photoUrls, [
    '/zhiban/api/patients/pat_1/meal-logs/meal_2/photo',
    '/zhiban/api/patients/pat_1/meal-logs/meal_2/photo?index=1',
  ]);
  assert.equal(body.items[1]!.photoUrl, null);
  assert.deepEqual(body.items[1]!.photoUrls, []);
  assert.equal(JSON.stringify(body).includes(photoDir), false);
  assert.equal(JSON.stringify(body).includes('.jpg'), false);

  const photo = await call('GET', '/zhiban/api/patients/pat_1/meal-logs/meal_2/photo', { cookie });
  assert.equal(photo.status, 200);
  assert.equal(photo.headers['content-type'], 'image/png');
  assert.deepEqual(photo.bytes(), png);

  // 多图记录：index=1 返回第二张，越界 / 非法下标一律 404，不拼路径探测
  const colaPhoto = await call(
    'GET',
    '/zhiban/api/patients/pat_1/meal-logs/meal_2/photo?index=1',
    { cookie },
  );
  assert.equal(colaPhoto.status, 200);
  assert.deepEqual(colaPhoto.bytes(), colaPng);
  const outOfRange = await call(
    'GET',
    '/zhiban/api/patients/pat_1/meal-logs/meal_2/photo?index=2',
    { cookie },
  );
  assert.equal(outOfRange.status, 404);
  const badIndex = await call(
    'GET',
    '/zhiban/api/patients/pat_1/meal-logs/meal_2/photo?index=../secret',
    { cookie },
  );
  assert.equal(badIndex.status, 404);

  // 没有原图或日志不存在的记录返回 404，不拼路径探测
  const noPhoto = await call('GET', '/zhiban/api/patients/pat_1/meal-logs/meal_1/photo', {
    cookie,
  });
  assert.equal(noPhoto.status, 404);
  const unknownPhoto = await call('GET', '/zhiban/api/patients/pat_1/meal-logs/meal_404/photo', {
    cookie,
  });
  assert.equal(unknownPhoto.status, 404);

  const ranged = await call(
    'GET',
    '/zhiban/api/patients/pat_1/meal-logs?from=1700000100000&to=1700000300000&page=1&pageSize=10',
    { cookie },
  );
  assert.equal(ranged.status, 200);
  const rangedBody = ranged.json() as { items: Array<Record<string, unknown>>; total: number };
  assert.equal(rangedBody.total, 1);
  assert.equal(rangedBody.items[0]!.mealType, 'dinner');

  const missing = await call('GET', '/zhiban/api/patients/pat_404/meal-logs', { cookie });
  assert.equal(missing.status, 404);
});

// ---------- 真实数据回填：工作台 / 患者 / 顾问 / 服务流（P1-api §4–§8） ----------

function realPatient(overrides: Partial<Patient> = {}): Patient {
  const at = Date.now() - 5 * 60_000;
  return {
    id: 'pat_1',
    tenantId: 'tn_test',
    displayName: '汪女士',
    externalUserId: 'wm_test_1',
    tags: [],
    advisorId: 'adv_1',
    consent: 'agreed',
    status: 'serving',
    demo: false,
    accompaniedSince: at,
    lastActiveAt: at,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function realAdvisor(overrides: Partial<AdvisorRecord> = {}): AdvisorRecord {
  const at = Date.now() - 5 * 60_000;
  return {
    id: 'adv_1',
    tenantId: 'tn_test',
    wecomUserId: 'LiGuang',
    name: '李广',
    status: 'active',
    chatBound: true,
    consecutiveMisroutes: 0,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function realDraft(overrides: Partial<Draft> = {}): Draft {
  const at = Date.now() - 5 * 60_000;
  return {
    id: 'draft_1',
    advisorId: 'adv_1',
    groupRoomId: 'room_1',
    groupName: '客户-汪女士',
    customerId: 'wm_test_1',
    customerName: '汪女士',
    lastInboundAt: at,
    inboundMessageId: 'm_1',
    inboundMessageIds: ['m_1'],
    inboundSummary: '客户问晚餐怎么吃',
    body: '晚餐清淡一点。',
    ruleIds: [],
    riskLevel: 'low',
    status: 'QUEUED',
    version: 1,
    revisions: [{ version: 1, body: '晚餐清淡一点。', createdBy: 'agent', createdAt: at }],
    source: 'inbound',
    fallback: false,
    citedMemoryIds: [],
    citedKnowledgeIds: [],
    createdAt: at,
    queuedAt: at,
    nextAttemptAt: at,
    pushAttempts: 1,
    verifyAttempts: 0,
    ...overrides,
  };
}

function installRealDataPorts(ctx: FakeConsoleContext): {
  patients: Patient[];
  advisor: AdvisorRecord;
  drafts: Draft[];
  paused: string[];
  memories: MemoryRecord[];
} {
  const patients = [
    realPatient(),
    realPatient({
      id: 'pat_2',
      displayName: '示例患者',
      externalUserId: 'wm_demo_2',
      demo: true,
    }),
  ];
  const advisor = realAdvisor();
  const memories: MemoryRecord[] = [
    {
      id: 'mem_1',
      tenantId: 'tn_test',
      patientId: 'pat_1',
      category: 'preference',
      content: '晚餐不吃海鲜',
      subject: 'self',
      createdBy: 'agent',
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
      sandbox: false,
    },
  ];
  const drafts = [
    realDraft({
      id: 'draft_1',
      status: 'VERIFIED',
      version: 2,
      revisions: [
        { version: 1, body: '晚餐清淡一点。', createdBy: 'agent', createdAt: Date.now() - 5 * 60_000 },
        {
          version: 2,
          body: '晚餐清淡一点，避开海鲜。',
          instruction: '加上忌口提醒',
          createdBy: 'staff',
          createdAt: Date.now() - 4 * 60_000,
        },
      ],
      sentVersion: 2,
      ackAction: 'sent',
      ackAt: Date.now() - 3 * 60_000,
      verification: {
        outcome: 'VERIFIED',
        matchedMsgId: 'm_sent_1',
        matchedRoomId: 'room_1',
        similarity: 1,
        checkedAt: Date.now() - 2 * 60_000,
      },
      citedMemoryIds: ['mem_1'],
      citedKnowledgeIds: ['kb_1'],
      mediaIds: ['/var/lib/zhiban/archive/media/meal.jpg'],
      mediaKinds: ['meal'],
    }),
    realDraft({
      id: 'draft_2',
      customerId: 'wm_other',
      customerName: '另一位客户',
      lastInboundAt: Date.now() - 7 * 60_000,
      createdAt: Date.now() - 6 * 60_000,
      status: 'VERIFIED',
      ackAction: 'sent',
      ackAt: Date.now() - 3 * 60_000,
      verification: {
        outcome: 'VERIFIED',
        matchedMsgId: 'm_sent_2',
        matchedRoomId: 'room_1',
        similarity: 1,
        checkedAt: Date.now() - 2 * 60_000,
      },
    }),
    realDraft({ id: 'draft_3', status: 'SKIPPED', ackAction: 'skipped', createdAt: Date.now() - 7 * 60_000 }),
    realDraft({ id: 'draft_4', status: 'QUEUED', createdAt: Date.now() - 8 * 60_000 }),
  ];
  const paused: string[] = [];
  const chronicProfiles = new Map<string, ChronicProfile>();

  Object.assign(ctx.patientApi, {
    listPatients: () => patients,
    getPatientAdmin: (id: string) => patients.find((patient) => patient.id === id),
    listAdvisors: () => [advisor],
    getAdvisor: (id: string) => (id === advisor.id ? advisor : undefined),
    getPatientBindings: (id: string) =>
      id === 'pat_1' ? [{ groupId: 'grp_1', isPrimary: true }] : [],
    updatePatient: (id: string, patch: Partial<Patient>) => {
      const index = patients.findIndex((patient) => patient.id === id);
      patients[index] = { ...patients[index]!, ...patch, updatedAt: Date.now() };
      return patients[index]!;
    },
    updateAdvisor: (id: string, patch: Partial<AdvisorRecord>) => {
      if (id !== advisor.id) throw new Error('ADVISOR_NOT_FOUND');
      Object.assign(advisor, patch, { updatedAt: Date.now() });
      return advisor;
    },
    createPatient: (input: {
      displayName: string;
      externalUserId?: string;
      tags?: string[];
      advisorId?: string;
      consent?: ConsentStatus;
    }) => {
      const created = realPatient({
        id: `pat_new_${patients.length + 1}`,
        displayName: input.displayName,
        externalUserId: input.externalUserId,
        advisorId: input.advisorId,
        demo: false,
        tags: input.tags ?? [],
        consent: input.consent ?? 'unknown',
      });
      patients.push(created);
      return created;
    },
    bindPatient: (groupId: string, patientId: string, isPrimary = false) => ({
      id: `gbd_${patients.length}_${groupId}`,
      tenantId: 'tn_test',
      groupId,
      patientId,
      isPrimary,
      createdAt: Date.now(),
    }),
    listGroups: () => [
      {
        id: 'grp_1',
        roomId: 'room_1',
        name: '客户-汪女士',
        nameSource: 'manual',
        status: 'serving',
        advisorId: 'adv_1',
        memberCount: 3,
        externalMemberCount: 1,
        demo: false,
        createdAt: Date.now() - 86_400_000,
        updatedAt: Date.now() - 86_400_000,
      },
    ],
    listGroupMembers: (groupId: string) => {
      if (groupId !== 'grp_1') throw new Error('GROUP_NOT_FOUND');
      return [
        {
          id: 'gm_1',
          externalUserId: 'wm_test_1',
          externalUserIdTail: '…test_1',
          displayName: '汪女士',
          isExternal: true,
          role: 'self',
          consent: 'agreed',
        },
        {
          id: 'gm_2',
          externalUserId: 'wm_family_1',
          externalUserIdTail: '…ily_1',
          displayName: '家人小张',
          isExternal: true,
          role: 'family',
          consent: 'unknown',
        },
        {
          id: 'gm_3',
          staffUserId: 'LiGuang',
          displayName: '李光',
          isExternal: false,
          role: 'advisor',
          consent: 'agreed',
        },
      ];
    },
    setPatientIdentity: (
      groupId: string,
      patientId: string,
      externalUserId: string,
      opts: { displayName?: string } = {},
    ) => {
      if (groupId !== 'grp_1') throw new Error('NOT_BOUND');
      const index = patients.findIndex((patient) => patient.id === patientId);
      if (index < 0) throw new Error('PATIENT_NOT_FOUND');
      if (!['wm_test_1', 'wm_family_1'].includes(externalUserId)) {
        throw new Error('MEMBER_NOT_EXTERNAL');
      }
      const updated = {
        ...patients[index]!,
        externalUserId,
        identityStatus: 'confirmed' as const,
        identitySource: 'manual' as const,
        identityConfirmedAt: Date.now(),
        displayName: opts.displayName ?? (externalUserId === 'wm_test_1' ? '汪女士' : '家人小张'),
        updatedAt: Date.now(),
      };
      patients[index] = updated;
      return updated;
    },
    getChronicProfile: (id: string) =>
      chronicProfiles.get(id) ?? emptyChronicProfile(id, 'tn_test'),
    updateChronicProfile: (
      id: string,
      patch: ChronicProfilePatch,
      actor: ChronicActor,
    ) => {
      const current = chronicProfiles.get(id) ?? emptyChronicProfile(id, 'tn_test');
      const now = Date.now();
      let seq = 0;
      const next = applyChronicPatch(current, patch, {
        now,
        actor,
        nextMeasurementId: () => `cme_${now}_${++seq}`,
      });
      chronicProfiles.set(id, next);
      return next;
    },
    getPatientGroups: (id: string) =>
      id === 'pat_1'
        ? {
            patient: { id: 'pat_1', displayName: '汪女士' },
            groups: [
              {
                id: 'grp_1',
                name: '客户-汪女士',
                roomId: 'room_1',
                status: 'serving',
                isPrimary: true,
              },
            ],
          }
        : undefined,
  });

  ctx.provide('zhibanWecomAdmin', {
    listDrafts: () => drafts,
    getDraftDetail: (id: string) => drafts.find((draft) => draft.id === id),
    listGroups: () => [
      {
        roomId: 'room_1',
        name: '客户-汪女士',
        advisorId: 'adv_1',
      },
    ],
    listAudits: () => [
      {
        id: 'aud_1',
        at: Date.now() - 2 * 60_000,
        actor: 'system',
        action: 'draft.verified',
        target: 'draft_1',
        result: 'success',
      },
    ],
    async getDraftEvidence(draftId: string) {
      return draftId === 'draft_1'
        ? {
            sent: {
              msgid: 'm_sent_1',
              text: '晚餐清淡一点，避开海鲜。',
              msgtime: Date.now() - 2 * 60_000,
            },
          }
        : undefined;
    },
    pauseAdvisor(advisorId: string) {
      paused.push(advisorId);
      return { id: advisorId, name: advisor.name, status: 'paused', consecutiveMisroutes: 0 };
    },
    restoreAdvisor() {
      return { id: advisor.id, name: advisor.name, status: 'active', consecutiveMisroutes: 0 };
    },
    async releaseQueue() {
      return { releasedDraftId: 'draft_4', nextDraftId: null };
    },
  });

  ctx.provide('zhibanMemory', {
    available: () => true,
    render: () => [],
    list: (patientId: string) => memories.filter((memory) => memory.patientId === patientId),
    get: (id: string) => memories.find((memory) => memory.id === id),
    count: (patientId: string) =>
      memories.filter((memory) => memory.patientId === patientId && memory.deletedAt === undefined)
        .length,
  });

  return { patients, advisor, drafts, paused, memories };
}

/** 用真实 KnowledgeService + 内存后端，验证控制台路由而不是另写一份知识逻辑。 */
function installKnowledgeApi(ctx: FakeConsoleContext): { records: Map<string, KnowledgeRecord> } {
  const records = new Map<string, KnowledgeRecord>();
  let seq = 0;
  const service = new KnowledgeService({
    tenantId: 'tn_test',
    backend: {
      load: () => [...records.values()],
      put: async (record) => {
        records.set(record.id, record);
      },
    },
    newId: () => `knw_${++seq}`,
  });
  ctx.provide('zhibanKnowledge', {
    list: (query?: KnowledgeQuery) => service.list(query),
    get: (id: string) => service.get(id),
    create: (input: KnowledgeCreateInput) => service.create(input, 'test'),
    update: (id: string, patch: KnowledgeUpdateInput) => service.update(id, patch, 'test'),
    remove: (id: string) => service.remove(id, 'test'),
    categories: () => service.categories(),
  });
  return { records };
}

/** 用真实 GuardService + 内存后端，验证控制台路由与内置红线只读语义。 */
function installGuardApi(ctx: FakeConsoleContext): {
  rules: Map<string, RiskRuleRecord>;
  service: GuardService;
} {
  const rules = new Map<string, RiskRuleRecord>();
  const alerts: GuardAlertRecord[] = [];
  let seq = 0;
  const service = new GuardService({
    tenantId: 'tn_test',
    backend: {
      loadRules: () => [...rules.values()],
      loadAlerts: () => alerts,
      putRule: async (rule) => {
        rules.set(rule.id, rule);
      },
      deleteRule: async (id) => {
        rules.delete(id);
      },
      putAlert: async (alert) => {
        alerts.push(alert);
      },
    },
    newId: (prefix: string) => `${prefix}_kw_${++seq}`,
  });
  ctx.provide('zhibanGuard', {
    listRules: (query?: { kind?: 'redline' | 'keyword'; enabled?: boolean }) =>
      service.list(query),
    getRule: (id: string) => service.get(id),
    createRule: (input: RiskRuleCreateInput) => service.create(input),
    updateRule: (id: string, patch: RiskRuleUpdateInput) => service.update(id, patch),
    deleteRule: (id: string) => service.remove(id),
    alerts: (patientId?: string) => service.alerts(patientId),
  });
  return { rules, service };
}

test('知识库：真实 CRUD、分页、重复标题与控制台审计', async () => {
  const { ctx, call } = await start();
  installKnowledgeApi(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const empty = await call('GET', '/zhiban/api/knowledge', { cookie });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json(), { items: [], page: 1, pageSize: 50, total: 0 });

  const created = await call('POST', '/zhiban/api/knowledge', {
    cookie,
    body: {
      category: '饮食建议',
      title: '晚餐建议在 19 点前完成',
      content: '晚餐尽量在 19 点前吃完，避免夜间加餐。',
    },
  });
  assert.equal(created.status, 201);
  const first = created.json() as unknown as KnowledgeRecord;
  assert.equal(first.id, 'knw_1');
  assert.equal(first.enabled, true);
  assert.equal(first.hits, 0);
  assert.equal(first.deletedAt, null);
  assert.equal(first.category, '饮食建议');

  const duplicate = await call('POST', '/zhiban/api/knowledge', {
    cookie,
    body: { category: '饮食建议', title: '晚餐建议在 19 点前完成', content: '另一段内容' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal((duplicate.json() as { error: { code: string } }).error.code, 'CONFLICT');

  // 跨分类允许同名
  const otherCategory = await call('POST', '/zhiban/api/knowledge', {
    cookie,
    body: { category: '作息管理', title: '晚餐建议在 19 点前完成', content: '早睡早起。' },
  });
  assert.equal(otherCategory.status, 201);

  const missingTitle = await call('POST', '/zhiban/api/knowledge', {
    cookie,
    body: { category: '饮食建议', title: '   ', content: '正文' },
  });
  assert.equal(missingTitle.status, 422);
  assert.equal((missingTitle.json() as { error: { code: string } }).error.code, 'VALIDATION_FAILED');

  const longTitle = await call('POST', '/zhiban/api/knowledge', {
    cookie,
    body: { category: '饮食建议', title: '超'.repeat(61), content: '正文' },
  });
  assert.equal(longTitle.status, 422);

  const badEnabled = await call('POST', '/zhiban/api/knowledge', {
    cookie,
    body: { category: '饮食建议', title: '开关', content: '正文', enabled: 'yes' },
  });
  assert.equal(badEnabled.status, 422);

  const filtered = await call('GET', '/zhiban/api/knowledge?category=%E9%A5%AE%E9%A3%9F%E5%BB%BA%E8%AE%AE', {
    cookie,
  });
  assert.equal(filtered.status, 200);
  const filteredBody = filtered.json() as { items: KnowledgeRecord[]; total: number };
  assert.equal(filteredBody.total, 1);
  assert.equal(filteredBody.items[0]!.id, 'knw_1');

  const badFilter = await call('GET', '/zhiban/api/knowledge?enabled=maybe', { cookie });
  assert.equal(badFilter.status, 422);

  const categories = await call('GET', '/zhiban/api/knowledge/categories', { cookie });
  assert.equal(categories.status, 200);
  assert.deepEqual((categories.json() as { items: Array<{ category: string; count: number }> }).items, [
    { category: '饮食建议', count: 1 },
    { category: '作息管理', count: 1 },
  ]);

  const disabled = await call('PATCH', `/zhiban/api/knowledge/${first.id}`, {
    cookie,
    body: { enabled: false },
  });
  assert.equal(disabled.status, 200);
  assert.equal((disabled.json() as unknown as KnowledgeRecord).enabled, false);

  const renamed = await call('PATCH', `/zhiban/api/knowledge/knw_2`, {
    cookie,
    body: { title: '晚餐建议在 19 点前完成' },
  });
  assert.equal(renamed.status, 200);

  const updateConflict = await call('PATCH', `/zhiban/api/knowledge/knw_2`, {
    cookie,
    body: { category: '饮食建议', title: '晚餐建议在 19 点前完成' },
  });
  assert.equal(updateConflict.status, 409);

  const missing = await call('PATCH', '/zhiban/api/knowledge/knw_404', {
    cookie,
    body: { title: '不存在' },
  });
  assert.equal(missing.status, 404);

  const removed = await call('DELETE', `/zhiban/api/knowledge/${first.id}`, { cookie });
  assert.equal(removed.status, 204);

  const afterDelete = await call('GET', '/zhiban/api/knowledge', { cookie });
  assert.equal((afterDelete.json() as { total: number }).total, 1);

  const removeAgain = await call('DELETE', `/zhiban/api/knowledge/${first.id}`, { cookie });
  assert.equal(removeAgain.status, 204);

  const audit = await call('GET', '/zhiban/api/audit?targetType=knowledge', { cookie });
  assert.equal(audit.status, 200);
  const events = (audit.json() as { items: Array<{ action: string; targetId: string; detail?: Record<string, unknown> }> }).items;
  assert.deepEqual(
    events.map((event) => event.action).sort(),
    [
      'knowledge.created',
      'knowledge.created',
      'knowledge.deleted',
      'knowledge.updated',
      'knowledge.updated',
    ],
  );
  assert.equal(JSON.stringify(events).includes('夜间加餐'), false);
  assert.equal(JSON.stringify(events).includes('晚餐建议在 19 点前完成'), true);
});

test('知识库：读对全部角色开放，写仅 admin，platform 一律 404', async () => {
  const { ctx, call } = await start();
  installKnowledgeApi(ctx);
  const admin = await login(call, 'admin', ADMIN_PASSWORD);

  for (const [username, role] of [
    ['supervisor.kb', 'supervisor'],
    ['viewer.kb', 'viewer'],
  ] as const) {
    const created = await call('POST', '/zhiban/api/accounts', {
      cookie: admin.cookie,
      body: { username, displayName: username, role, password: 'StaffPass123' },
    });
    assert.equal(created.status, 201);
  }

  for (const [username, role] of [
    ['supervisor.kb', 'supervisor'],
    ['viewer.kb', 'viewer'],
  ] as const) {
    const { cookie } = await login(call, username, 'StaffPass123');
    const readable = await call('GET', '/zhiban/api/knowledge', { cookie });
    assert.equal(readable.status, 200, `${role} 应可读`);
    const write = await call('POST', '/zhiban/api/knowledge', {
      cookie,
      body: { category: '通用', title: `${role} 写入`, content: '正文' },
    });
    assert.equal(write.status, 403, `${role} 不应可写`);
    assert.equal((write.json() as { error: { code: string } }).error.code, 'FORBIDDEN');
  }

  const platform = await login(call, 'platform', PLATFORM_PASSWORD);
  const platformRead = await call('GET', '/zhiban/api/knowledge', { cookie: platform.cookie });
  assert.equal(platformRead.status, 404);

  // 写入后分页信息完整
  for (let i = 0; i < 3; i += 1) {
    const created = await call('POST', '/zhiban/api/knowledge', {
      cookie: admin.cookie,
      body: { category: '通用', title: `条目 ${i}`, content: '正文' },
    });
    assert.equal(created.status, 201);
  }
  const page = await call('GET', '/zhiban/api/knowledge?page=2&pageSize=2', { cookie: admin.cookie });
  assert.equal(page.status, 200);
  const pageBody = page.json() as { items: KnowledgeRecord[]; page: number; pageSize: number; total: number };
  assert.deepEqual(pageBody.items.map((item) => item.title), ['条目 2']);
  assert.equal(pageBody.page, 2);
  assert.equal(pageBody.pageSize, 2);
  assert.equal(pageBody.total, 3);
  const capped = await call('GET', '/zhiban/api/knowledge?pageSize=999', { cookie: admin.cookie });
  assert.equal((capped.json() as { pageSize: number }).pageSize, 200);
});

test('知识库：插件未就绪时返回 502 而不是 500', async () => {
  const { call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);
  const res = await call('GET', '/zhiban/api/knowledge', { cookie });
  assert.equal(res.status, 502);
  assert.equal((res.json() as { error: { code: string } }).error.code, 'UPSTREAM_UNAVAILABLE');
});


test('工作台：价值与 KPI 直接来自真实草稿，不出现示例数据', async () => {
  const { ctx, call } = await start();
  installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const value = await call('GET', '/zhiban/api/dashboard/value?range=week', { cookie });
  assert.equal(value.status, 200);
  const valueBody = value.json() as {
    adoption: { original: number; revised: number; edited: number; sentTotal: number; rate: number };
    savedMinutes: number;
    minutesPerDraft: number;
    patientsPerAdvisor: number;
    verificationPassRate: number;
    trend: Array<{ date: string; label: string; volume: number; verified: number }>;
    advisorRanking: Array<{ advisorId: string; name: string; volume: number; verified: number }>;
  };
  assert.equal(valueBody.adoption.sentTotal, 2);
  assert.equal(valueBody.adoption.original, 1);
  assert.equal(valueBody.adoption.revised, 1);
  assert.equal(valueBody.adoption.edited, 0);
  assert.equal(valueBody.adoption.rate, 1);
  assert.equal(valueBody.savedMinutes, 6);
  assert.equal(valueBody.minutesPerDraft, 3);
  assert.equal(valueBody.patientsPerAdvisor, 2);
  assert.equal(valueBody.verificationPassRate, 1);

  // 趋势与排行同样是真实草稿，而不是示例数据（示例总数为 420）
  assert.equal(valueBody.trend.length, 14);
  assert.equal(
    valueBody.trend.reduce((sum, point) => sum + point.volume, 0),
    4,
  );
  const todayPoint = valueBody.trend[valueBody.trend.length - 1]!;
  assert.equal(todayPoint.volume, 4);
  assert.equal(todayPoint.verified, 2);
  assert.deepEqual(
    valueBody.advisorRanking.map((row) => row.advisorId),
    ['adv_1'],
  );
  assert.equal(valueBody.advisorRanking[0]!.volume, 4);
  assert.equal(valueBody.advisorRanking[0]!.verified, 2);

  const kpis = await call('GET', '/zhiban/api/dashboard/kpis?range=week', { cookie });
  assert.equal(kpis.status, 200);
  const kpiBody = kpis.json() as {
    onlineAgents: number;
    draftsToday: number;
    verificationPassRate: number;
    avgResponseSeconds: number;
    openAlerts: number;
  };
  assert.equal(kpiBody.onlineAgents, 1);
  assert.equal(kpiBody.draftsToday, 4);
  assert.equal(kpiBody.verificationPassRate, 1);
  assert.ok(kpiBody.avgResponseSeconds > 0);
  assert.equal(kpiBody.openAlerts, 0);

  const attention = await call('GET', '/zhiban/api/dashboard/team-attention', { cookie });
  assert.equal(attention.status, 200);
  const attentionBody = attention.json() as {
    generatedAt: number;
    people: Array<{
      advisorId: string;
      advisorName: string;
      online: boolean;
      patientCount: number;
      pendingCount: number;
      level: string;
      reasons: Array<{ code: string; text: string; waitMinutes: number }>;
      suggestion: string;
    }>;
    summary: {
      peopleCount: number;
      immediateCount: number;
      verifiedToday: number;
      avgResponseSeconds: number;
      unverifiedCount: number;
    };
  };
  assert.equal(attentionBody.people.length, 1);
  assert.equal(attentionBody.people[0]!.advisorId, 'adv_1');
  assert.equal(attentionBody.people[0]!.advisorName, '李广');
  assert.equal(attentionBody.people[0]!.online, true);
  assert.equal(attentionBody.people[0]!.level, 'L2');
  assert.equal(attentionBody.people[0]!.reasons[0]!.code, 'high_revision');
  assert.equal(attentionBody.people[0]!.patientCount, 2);
  assert.equal(attentionBody.people[0]!.pendingCount, 1);
  assert.equal(attentionBody.summary.peopleCount, 1);
  assert.equal(attentionBody.summary.immediateCount, 0);
  assert.equal(attentionBody.summary.verifiedToday, 2);
  assert.equal(attentionBody.summary.unverifiedCount, 0);
  // 团队关注不返回消息正文或患者姓名，只返回行为元数据。
  assert.equal(JSON.stringify(attentionBody).includes('晚餐清淡'), false);
  assert.equal(JSON.stringify(attentionBody).includes('汪女士'), false);

  const invalid = await call('GET', '/zhiban/api/dashboard/value?range=year', { cookie });
  assert.equal(invalid.status, 422);
});

test('工作台：员工没点「已发送」、系统回读核验到的草稿也算已发出与采纳', async () => {
  const { ctx, call } = await start();
  const { drafts } = installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);
  // verifier 的自动回读（PUSHED 超过宽限期）在存档里匹配到正文后，会把状态推进到
  // VERIFIED 但不补 ackAction。这类草稿事实上已经发到群里，工作台不能漏掉。
  drafts.push(
    realDraft({
      id: 'draft_autoread',
      status: 'VERIFIED',
      verification: {
        outcome: 'VERIFIED',
        matchedMsgId: 'm_auto_1',
        matchedRoomId: 'room_1',
        similarity: 1,
        checkedAt: Date.now() - 60_000,
      },
    }),
  );
  drafts.push(
    realDraft({
      id: 'draft_autoedit',
      status: 'EDIT_SENT',
      verification: {
        outcome: 'EDIT_SENT',
        matchedMsgId: 'm_auto_2',
        matchedRoomId: 'room_1',
        similarity: 0.4,
        checkedAt: Date.now() - 60_000,
      },
    }),
  );

  const value = await call('GET', '/zhiban/api/dashboard/value?range=week', { cookie });
  assert.equal(value.status, 200);
  const valueBody = value.json() as {
    adoption: { original: number; revised: number; edited: number; sentTotal: number; rate: number };
    savedMinutes: number;
    verificationPassRate: number;
  };
  assert.equal(valueBody.adoption.sentTotal, 4);
  assert.equal(valueBody.adoption.original, 2);
  assert.equal(valueBody.adoption.revised, 1);
  assert.equal(valueBody.adoption.edited, 1);
  assert.equal(valueBody.adoption.rate, 0.75);
  assert.equal(valueBody.savedMinutes, 9);
  assert.equal(valueBody.verificationPassRate, 0.75);

  const kpis = await call('GET', '/zhiban/api/dashboard/kpis?range=week', { cookie });
  const kpiBody = kpis.json() as { verificationPassRate: number };
  assert.equal(kpiBody.verificationPassRate, 0.75);
});

test('患者：真实患者列表区分 demo，详情含群与顾问，健康档案返回空而非假数据', async () => {
  const { ctx, call } = await start();
  installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const all = await call('GET', '/zhiban/api/patients', { cookie });
  assert.equal(all.status, 200);
  const allBody = all.json() as { items: Array<Record<string, unknown>>; total: number };
  assert.equal(allBody.total, 2);
  assert.equal(allBody.items.some((item) => item.demo === true), true);
  assert.equal(allBody.items.some((item) => item.demo === false), true);

  const real = await call('GET', '/zhiban/api/patients?demo=false', { cookie });
  assert.equal((real.json() as { total: number }).total, 1);

  const detail = await call('GET', '/zhiban/api/patients/pat_1', { cookie });
  assert.equal(detail.status, 200);
  const detailBody = detail.json() as {
    patient: { displayName: string; advisorId: string; memoryCount: number };
    advisor: { id: string; name: string; online: boolean };
    groups: Array<{ id: string; isPrimary: boolean }>;
  };
  assert.equal(detailBody.patient.displayName, '汪女士');
  assert.equal(detailBody.patient.advisorId, 'adv_1');
  assert.equal(detailBody.patient.memoryCount, 1);
  assert.equal(detailBody.advisor.name, '李广');
  assert.equal(detailBody.advisor.online, true);
  assert.equal(detailBody.groups[0]!.isPrimary, true);

  const patched = await call('PATCH', '/zhiban/api/patients/pat_1', {
    cookie,
    body: { displayName: '汪女士（VIP）', tags: ['高血压'] },
  });
  assert.equal(patched.status, 200);
  assert.equal((patched.json() as { displayName: string }).displayName, '汪女士（VIP）');

  // #212 出生年 / 性别：可写、可清空、非法值拒绝
  const basics = await call('PATCH', '/zhiban/api/patients/pat_1', {
    cookie,
    body: { birthYear: 1958, sex: 'female' },
  });
  assert.equal(basics.status, 200);
  const basicsBody = basics.json() as { birthYear: number | null; sex: string | null };
  assert.equal(basicsBody.birthYear, 1958);
  assert.equal(basicsBody.sex, 'female');

  const badYear = await call('PATCH', '/zhiban/api/patients/pat_1', {
    cookie,
    body: { birthYear: 1800 },
  });
  assert.equal(badYear.status, 422);
  const badSex = await call('PATCH', '/zhiban/api/patients/pat_1', {
    cookie,
    body: { sex: 'other' },
  });
  assert.equal(badSex.status, 422);

  const clearedBasics = await call('PATCH', '/zhiban/api/patients/pat_1', {
    cookie,
    body: { birthYear: null, sex: null },
  });
  assert.equal(clearedBasics.status, 200);
  const clearedBody = clearedBasics.json() as { birthYear: number | null; sex: string | null };
  assert.equal(clearedBody.birthYear, null);
  assert.equal(clearedBody.sex, null);

  const invalid = await call('PATCH', '/zhiban/api/patients/pat_1', {
    cookie,
    body: { consent: 'unknown-ish' },
  });
  assert.equal(invalid.status, 422);

  const profile = await call('GET', '/zhiban/api/patients/pat_1/chronic-profile', { cookie });
  assert.equal(profile.status, 200);
  assert.deepEqual((profile.json() as { profile: ChronicProfile }).profile.conditions, []);

  const recorded = await call('PATCH', '/zhiban/api/patients/pat_1/chronic-profile', {
    cookie,
    body: {
      conditions: ['高血压'],
      measurements: [{ metric: 'bp', value: 138, secondaryValue: 86 }],
    },
  });
  assert.equal(recorded.status, 200);
  const recordedProfile = (recorded.json() as { profile: ChronicProfile }).profile;
  assert.deepEqual(recordedProfile.conditions, ['高血压']);
  assert.equal(recordedProfile.measurements[0]?.source, 'advisor');
  assert.equal(recordedProfile.measurements[0]?.recordedBy, '林主管');

  const badMeasurement = await call('PATCH', '/zhiban/api/patients/pat_1/chronic-profile', {
    cookie,
    body: { measurements: [{ metric: 'bp', value: 138 }] },
  });
  assert.equal(badMeasurement.status, 422);

  const plan = await call('GET', '/zhiban/api/patients/pat_1/service-plan', { cookie });
  assert.equal(plan.status, 200);
  assert.deepEqual(plan.json(), { plan: null, sample: true });

  const missing = await call('GET', '/zhiban/api/patients/pat_404', { cookie });
  assert.equal(missing.status, 404);
});

test('患者身份：群成员列表可读，改绑患者写权限与校验生效', async () => {
  const { ctx, call } = await start();
  installRealDataPorts(ctx);
  const admin = await login(call, 'admin', ADMIN_PASSWORD);
  const cookie = admin.cookie;

  // 群成员列表：外部成员（含角色/同意）+ 内部员工
  const members = await call('GET', '/zhiban/api/groups/grp_1/members', { cookie });
  assert.equal(members.status, 200);
  const memberBody = members.json() as unknown as {
    items: Array<Record<string, unknown>>;
    total: number;
  };
  assert.equal(memberBody.total, 3);
  assert.equal(memberBody.items[0]!.displayName, '汪女士');
  assert.equal(memberBody.items[0]!.role, 'self');
  assert.equal(memberBody.items[0]!.consent, 'agreed');
  assert.equal(memberBody.items[2]!.isExternal, false);

  const notFound = await call('GET', '/zhiban/api/groups/grp_404/members', { cookie });
  assert.equal(notFound.status, 404);

  // 改绑患者：指向群内另一位外部成员，返回已确认的 patientView
  const rebind = await call('POST', '/zhiban/api/patients/pat_1/identity', {
    cookie,
    body: { groupId: 'grp_1', externalUserId: 'wm_family_1' },
  });
  assert.equal(rebind.status, 200);
  const rebindBody = rebind.json() as {
    externalUserId: string;
    identityStatus: string;
    identitySource: string;
    displayName: string;
  };
  assert.equal(rebindBody.externalUserId, 'wm_family_1');
  assert.equal(rebindBody.identityStatus, 'confirmed');
  assert.equal(rebindBody.identitySource, 'manual');
  assert.equal(rebindBody.displayName, '家人小张');

  // 校验失败：未绑定该群 / 内部员工目标 / 缺参
  const notBound = await call('POST', '/zhiban/api/patients/pat_1/identity', {
    cookie,
    body: { groupId: 'grp_other', externalUserId: 'wm_family_1' },
  });
  assert.equal(notBound.status, 422);
  const internal = await call('POST', '/zhiban/api/patients/pat_1/identity', {
    cookie,
    body: { groupId: 'grp_1', externalUserId: 'LiGuang' },
  });
  assert.equal(internal.status, 422);
  const missingArg = await call('POST', '/zhiban/api/patients/pat_1/identity', {
    cookie,
    body: { groupId: 'grp_1' },
  });
  assert.equal(missingArg.status, 422);

  // 只读账号：读成员列表 OK，改绑被拒
  await call('POST', '/zhiban/api/accounts', {
    cookie,
    body: {
      username: 'viewer.identity',
      displayName: '只读二号',
      role: 'viewer',
      password: 'ViewerPass123',
    },
  });
  const viewer = await login(call, 'viewer.identity', 'ViewerPass123');
  const canRead = await call('GET', '/zhiban/api/groups/grp_1/members', {
    cookie: viewer.cookie,
  });
  assert.equal(canRead.status, 200);
  const forbidden = await call('POST', '/zhiban/api/patients/pat_1/identity', {
    cookie: viewer.cookie,
    body: { groupId: 'grp_1', externalUserId: 'wm_family_1' },
  });
  assert.equal(forbidden.status, 403);
});

test('服务流：行来自真实草稿，详情只从存档证据生成送达记录', async () => {
  const { ctx, call } = await start();
  installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const list = await call('GET', '/zhiban/api/service-flow?status=VERIFIED', { cookie });
  assert.equal(list.status, 200);
  const listBody = list.json() as {
    items: Array<{
      id: string;
      patientId: string;
      advisorId: string;
      groupId: string;
      status: string;
      demo: boolean;
      mediaKinds: string[];
    }>;
    total: number;
  };
  assert.equal(listBody.total, 2);
  const row = listBody.items.find((item) => item.id === 'draft_1');
  assert.ok(row);
  assert.equal(row.patientId, 'pat_1');
  assert.equal(row.advisorId, 'adv_1');
  assert.equal(row.groupId, 'grp_1');
  assert.equal(row.demo, false);
  assert.deepEqual(row.mediaKinds, ['meal']);

  const sorted = await call('GET', '/zhiban/api/service-flow', { cookie });
  const ids = (sorted.json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
  assert.equal(ids[0], 'draft_1'); // createdAt 最新
  assert.equal(ids.length, 4);

  const detail = await call('GET', '/zhiban/api/service-flow/draft_1', { cookie });
  assert.equal(detail.status, 200);
  const detailBody = detail.json() as {
    draft: { id: string; status: string; demo: boolean };
    patient: { id: string; displayName: string };
    group: { id: string; roomId: string };
    advisor: { id: string; name: string };
    citations: {
      memories: Array<{ id: string; content: string }>;
      knowledge: Array<{ id: string; title: string }>;
    };
    deliveries: Array<{ msgid: string; text: string; source: string }>;
    verification: { outcome: string; matchedMsgId: string } | null;
    audit: Array<{ action: string; target?: string }>;
    media: Array<{ id: string; kind: string; url: string }>;
  };
  assert.equal(detailBody.patient.id, 'pat_1');
  assert.equal(detailBody.group.id, 'grp_1');
  assert.equal(detailBody.group.roomId, 'room_1');
  assert.equal(detailBody.advisor.name, '李广');
  assert.deepEqual(detailBody.citations.memories.map((item) => item.id), ['mem_1']);
  assert.equal(detailBody.citations.memories[0]!.content, '晚餐不吃海鲜');
  assert.equal(detailBody.citations.knowledge.length, 0); // 未接知识库时不伪造
  assert.equal(detailBody.deliveries.length, 1);
  assert.equal(detailBody.deliveries[0]!.msgid, 'm_sent_1');
  assert.equal(detailBody.verification?.outcome, 'verified');
  assert.equal(detailBody.audit[0]!.action, 'draft.verified');
  assert.equal(detailBody.media.length, 1);
  assert.match(detailBody.media[0]!.id, /^arc_/);
  assert.equal(detailBody.media[0]!.url, `/zhiban/api/media/${detailBody.media[0]!.id}`);
  assert.equal(JSON.stringify(detailBody).includes('/var/lib/zhiban'), false);

  const missing = await call('GET', '/zhiban/api/service-flow/draft_404', { cookie });
  assert.equal(missing.status, 404);
});

test('服务流：员工群发言红线作为独立行，处理状态跟着告警走', async () => {
  const { ctx, call } = await start();
  installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  ctx.emitTo('alert.created', {
    id: 'alt_staff_1',
    kind: 'redline',
    severity: 'warning',
    status: 'open',
    title: '员工发言命中红线',
    message: '群「客户-汪女士」李广的发言命中规则：不调药。发言内容：「建议口服一粒格华止」',
    advisorId: 'adv_1',
    // guard 从群消息拿到的 groupId 是存档 roomid，服务流要能换回内部群 id
    groupId: 'room_1',
    source: 'staff',
  });

  const list = await call('GET', '/zhiban/api/service-flow?source=staff', { cookie });
  assert.equal(list.status, 200);
  const body = list.json() as {
    total: number;
    items: Array<{
      id: string;
      source: string;
      alertId?: string;
      status: string;
      riskLevel: string;
      summary: string;
      groupId: string;
      groupName: string;
      advisorId: string;
      advisorName: string;
    }>;
  };
  assert.equal(body.total, 1);
  const row = body.items[0]!;
  assert.equal(row.id, 'alt_staff_1');
  assert.equal(row.source, 'staff');
  assert.equal(row.alertId, 'alt_staff_1');
  assert.equal(row.status, 'STAFF_ALERT');
  assert.equal(row.riskLevel, 'high');
  // 摘要只放员工原话，不把「群「…」某人发言命中规则」的前缀倒进列表
  assert.equal(row.summary, '建议口服一粒格华止');
  assert.equal(row.groupId, 'grp_1');
  assert.equal(row.groupName, '客户-汪女士');
  assert.equal(row.advisorId, 'adv_1');
  assert.equal(row.advisorName, '李广');

  // 不筛选时员工发言和草稿并列出现
  const all = await call('GET', '/zhiban/api/service-flow', { cookie });
  const allIds = (all.json() as { items: Array<{ id: string }> }).items.map((item) => item.id);
  assert.ok(allIds.includes('alt_staff_1'));
  assert.ok(allIds.includes('draft_1'));

  const resolved = await call('POST', '/zhiban/api/alerts/alt_staff_1/resolve', {
    cookie,
    body: { note: '已和顾问确认，客户没有按这条建议用药' },
  });
  assert.equal(resolved.status, 200);

  const after = await call('GET', '/zhiban/api/service-flow?source=staff', { cookie });
  assert.equal(
    (after.json() as { items: Array<{ status: string }> }).items[0]!.status,
    'STAFF_ALERT_RESOLVED',
  );
});

test('未核验草稿：详情给出待处理告警数，人工核实后告警关闭', async () => {
  const { ctx, call } = await start();
  installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  ctx.emitTo('alert.created', {
    kind: 'UNVERIFIED',
    message: '草稿 draft_1 已标记为已发送，但 4 次回读均未匹配到正文',
    advisorId: 'adv_1',
    draftId: 'draft_1',
  });

  const before = await call('GET', '/zhiban/api/service-flow/draft_1', { cookie });
  assert.equal(before.status, 200);
  assert.deepEqual(
    (before.json() as { unverifiedAlerts: { pending: number; resolved: number } }).unverifiedAlerts,
    { pending: 1, resolved: 0 },
  );

  const emptyNote = await call('POST', '/zhiban/api/service-flow/draft_1/review', {
    cookie,
    body: { note: '   ' },
  });
  assert.equal(emptyNote.status, 422);

  const reviewed = await call('POST', '/zhiban/api/service-flow/draft_1/review', {
    cookie,
    body: { note: '已在群里确认顾问用自己的话回复了客户' },
  });
  assert.equal(reviewed.status, 200);
  assert.equal((reviewed.json() as { resolved: number }).resolved, 1);

  const after = await call('GET', '/zhiban/api/service-flow/draft_1', { cookie });
  assert.deepEqual(
    (after.json() as { unverifiedAlerts: { pending: number; resolved: number } }).unverifiedAlerts,
    { pending: 0, resolved: 1 },
  );

  // 再点一次不报错，只是没有待处理告警
  const again = await call('POST', '/zhiban/api/service-flow/draft_1/review', {
    cookie,
    body: { note: '再核实一遍' },
  });
  assert.equal(again.status, 200);
  assert.equal((again.json() as { resolved: number }).resolved, 0);
});

test('草稿红线告警：alert.updated 补上 draftId 后，服务流详情可见并能处理', async () => {
  const { ctx, call } = await start();
  installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  // 告警先于草稿产生：创建事件里没有 draftId，服务流抽屉查不到
  ctx.emitTo('alert.created', {
    id: 'alt_guard_draft_1',
    kind: 'redline',
    severity: 'warning',
    status: 'open',
    title: '草稿命中高风险规则',
    message: '命中规则：不诊断；风险等级 high',
    patientId: 'pat_1',
    groupId: 'grp_1',
    source: 'draft',
    createdAt: Date.now(),
  });
  const before = await call('GET', '/zhiban/api/service-flow/draft_1', { cookie });
  assert.equal(before.status, 200);
  assert.equal(
    (before.json() as { guardAlerts?: { pending: number } }).guardAlerts?.pending ?? 0,
    0,
  );

  // guard 回填后补发 alert.updated，控制台必须把草稿关联补上
  ctx.emitTo('alert.updated', {
    id: 'alt_guard_draft_1',
    kind: 'redline',
    severity: 'warning',
    status: 'open',
    title: '草稿命中高风险规则',
    message: '命中规则：不诊断；风险等级 high',
    draftId: 'draft_1',
    patientId: 'pat_1',
    groupId: 'grp_1',
    source: 'draft',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const after = await call('GET', '/zhiban/api/service-flow/draft_1', { cookie });
  const body = after.json() as {
    guardAlerts: { pending: number; resolved: number; items: Array<{ id: string; message: string }> };
  };
  assert.equal(body.guardAlerts.pending, 1);
  assert.equal(body.guardAlerts.resolved, 0);
  assert.equal(body.guardAlerts.items[0]!.id, 'alt_guard_draft_1');
  assert.match(body.guardAlerts.items[0]!.message, /不诊断/);

  const resolved = await call('POST', '/zhiban/api/alerts/alt_guard_draft_1/resolve', {
    cookie,
    body: { note: '已联系顾问，后续不再解释病因' },
  });
  assert.equal(resolved.status, 200);

  const done = await call('GET', '/zhiban/api/service-flow/draft_1', { cookie });
  const doneBody = done.json() as { guardAlerts: { pending: number; resolved: number } };
  assert.equal(doneBody.guardAlerts.pending, 0);
  assert.equal(doneBody.guardAlerts.resolved, 1);
});

test('漏掉 alert.updated 时，打开草稿详情会按 guard 存储补上草稿关联', async () => {
  const { ctx, call } = await start();
  installRealDataPorts(ctx);
  const { service } = installGuardApi(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const review = service.review({
    body: '这个情况基本可以诊断了，先按经验处理。',
    riskLevel: 'low',
    patientId: 'pat_1',
    groupId: 'grp_1',
    source: 'inbound',
  });
  const guardAlert = service.alerts('pat_1').find((item) => item.id === review.alertId)!;
  service.linkDraft(guardAlert.id, 'draft_1');

  // 模拟旧版本 / 漏事件：控制台只收到没有 draftId 的创建事件
  ctx.emitTo('alert.created', {
    id: guardAlert.id,
    kind: 'redline',
    severity: 'warning',
    status: 'open',
    title: '草稿命中高风险规则',
    message: '命中规则：不诊断；风险等级 high',
    patientId: 'pat_1',
    groupId: 'grp_1',
    source: 'draft',
    createdAt: guardAlert.createdAt,
  });
  const listBefore = await call('GET', '/zhiban/api/alerts?kind=redline', { cookie });
  assert.equal(
    (listBefore.json() as { items: Array<{ draftId: string | null }> }).items[0]!.draftId,
    null,
  );

  const detail = await call('GET', '/zhiban/api/service-flow/draft_1', { cookie });
  const body = detail.json() as {
    guardAlerts?: { pending: number; items: Array<{ id: string }> };
  };
  assert.equal(body.guardAlerts?.pending, 1);
  assert.equal(body.guardAlerts?.items[0]?.id, guardAlert.id);

  // 校准写回告警记录，之后不再依赖每次打开抽屉
  const listAfter = await call('GET', '/zhiban/api/alerts?kind=redline', { cookie });
  assert.equal(
    (listAfter.json() as { items: Array<{ draftId: string | null }> }).items[0]!.draftId,
    'draft_1',
  );
});

test('顾问：队列深度来自真实草稿，暂停/恢复同时落到企微与患者域', async () => {
  const { ctx, call } = await start();
  const ports = installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  // 员工发言命中红线：告警带 advisorId，顾问列表能看到个人留痕
  ctx.emitTo('alert.created', {
    id: 'alt_staff_test_1',
    kind: 'redline',
    severity: 'warning',
    status: 'open',
    title: '员工发言命中红线',
    message: '群「服务群」的员工发言命中规则：不调药',
    advisorId: 'adv_1',
    groupId: 'grp_1',
    source: 'staff',
    createdAt: Date.now(),
  });
  const redlineAlerts = await call('GET', '/zhiban/api/alerts?kind=redline&advisorId=adv_1', {
    cookie,
  });
  assert.equal(redlineAlerts.status, 200);
  assert.equal((redlineAlerts.json() as { total: number }).total, 1);

  const list = await call('GET', '/zhiban/api/advisors', { cookie });
  assert.equal(list.status, 200);
  const body = list.json() as {
    items: Array<{
      id: string;
      name: string;
      status: string;
      queueDepth: number;
      online: boolean;
      redlineHits: number;
      redlineOpen: number;
      redlineLastAt: number | null;
    }>;
    total: number;
  };
  assert.equal(body.total, 1);
  assert.equal(body.items[0]!.queueDepth, 1);
  assert.equal(body.items[0]!.online, true);
  assert.equal(body.items[0]!.redlineHits, 1);
  assert.equal(body.items[0]!.redlineOpen, 1);
  assert.equal(typeof body.items[0]!.redlineLastAt, 'number');

  const paused = await call('POST', '/zhiban/api/advisors/adv_1/pause', {
    cookie,
    body: { reason: '手工暂停' },
  });
  assert.equal(paused.status, 200);
  assert.equal((paused.json() as { status: string }).status, 'paused');
  assert.deepEqual(ports.paused, ['adv_1']);

  const resumed = await call('POST', '/zhiban/api/advisors/adv_1/resume', { cookie });
  assert.equal(resumed.status, 200);
  assert.equal((resumed.json() as { status: string }).status, 'active');

  const released = await call('POST', '/zhiban/api/advisors/adv_1/queue/release', { cookie });
  assert.equal(released.status, 200);
  assert.equal((released.json() as { releasedDraftId: string }).releasedDraftId, 'draft_4');

  const missing = await call('POST', '/zhiban/api/advisors/adv_404/pause', { cookie });
  assert.equal(missing.status, 404);
});


test('群绑定：绑定已有患者或新建患者，未知群 404，写权限生效', async () => {
  const { ctx, call } = await start();
  const ports = installRealDataPorts(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const bindExisting = await call('POST', '/zhiban/api/groups/grp_1/bindings', {
    cookie,
    body: { patientId: 'pat_2' },
  });
  assert.equal(bindExisting.status, 201);
  const existingBody = bindExisting.json() as {
    binding: { groupId: string; patientId: string; isPrimary: boolean; deletedAt: null };
    patient: { id: string; displayName: string };
  };
  assert.equal(existingBody.binding.groupId, 'grp_1');
  assert.equal(existingBody.binding.patientId, 'pat_2');
  assert.equal(existingBody.binding.deletedAt, null);
  assert.equal(existingBody.patient.displayName, '示例患者');

  const created = await call('POST', '/zhiban/api/groups/grp_1/bindings', {
    cookie,
    body: { newPatient: { displayName: '新客户', tags: ['糖尿病'] } },
  });
  assert.equal(created.status, 201);
  const createdBody = created.json() as {
    binding: { patientId: string };
    patient: { id: string; displayName: string; tags: string[] };
  };
  assert.equal(createdBody.patient.displayName, '新客户');
  assert.deepEqual(createdBody.patient.tags, ['糖尿病']);
  assert.equal(ports.patients.length, 3);

  const missingGroup = await call('POST', '/zhiban/api/groups/grp_404/bindings', {
    cookie,
    body: { patientId: 'pat_2' },
  });
  assert.equal(missingGroup.status, 404);

  const empty = await call('POST', '/zhiban/api/groups/grp_1/bindings', { cookie, body: {} });
  assert.equal(empty.status, 422);

  // 从群成员选服务对象：外部成员没有患者时新建，并回填身份
  const beforeMembers = ports.patients.length;
  const byMember = await call('POST', '/zhiban/api/groups/grp_1/bindings', {
    cookie,
    body: { memberId: 'gm_2' },
  });
  assert.equal(byMember.status, 201);
  const memberBody = byMember.json() as {
    binding: { patientId: string };
    patient: {
      id: string;
      displayName: string;
      externalUserId: string | null;
      advisorId: string | null;
      identityStatus: string;
    };
  };
  assert.equal(memberBody.patient.displayName, '家人小张');
  assert.equal(memberBody.patient.externalUserId, 'wm_family_1');
  assert.equal(memberBody.patient.advisorId, 'adv_1');
  assert.equal(memberBody.patient.identityStatus, 'confirmed');
  assert.equal(ports.patients.length, beforeMembers + 1);

  // 同一 externalUserId 再次选择时复用患者，不再重复建 Agent
  const reused = await call('POST', '/zhiban/api/groups/grp_1/bindings', {
    cookie,
    body: { memberId: 'gm_2' },
  });
  assert.equal(reused.status, 201);
  assert.equal(
    (reused.json() as { patient: { id: string } }).patient.id,
    memberBody.patient.id,
  );
  assert.equal(ports.patients.length, beforeMembers + 1);

  // 已在其他群有患者的客户（wm_test_1 → pat_1）直接复用
  const existingCustomer = await call('POST', '/zhiban/api/groups/grp_1/bindings', {
    cookie,
    body: { memberId: 'gm_1' },
  });
  assert.equal(existingCustomer.status, 201);
  assert.equal(
    (existingCustomer.json() as { patient: { id: string } }).patient.id,
    'pat_1',
  );
  assert.equal(ports.patients.length, beforeMembers + 1);

  // 员工成员不能作为服务对象，未知成员 422
  const staff = await call('POST', '/zhiban/api/groups/grp_1/bindings', {
    cookie,
    body: { memberId: 'gm_3' },
  });
  assert.equal(staff.status, 422);
  assert.equal((staff.json() as { error: { code: string } }).error.code, 'VALIDATION_FAILED');

  const unknownMember = await call('POST', '/zhiban/api/groups/grp_1/bindings', {
    cookie,
    body: { memberId: 'gm_404' },
  });
  assert.equal(unknownMember.status, 422);

  const createdPatient = await call('POST', '/zhiban/api/patients', {
    cookie,
    body: { displayName: '独立患者', consent: 'agreed' },
  });
  assert.equal(createdPatient.status, 201);
  const patientBody = createdPatient.json() as { id: string; displayName: string; demo: boolean };
  assert.equal(patientBody.displayName, '独立患者');
  assert.equal(patientBody.demo, false);
});

test('风险规则：内置红线只读，关键词规则 CRUD 与审计', async () => {
  const { ctx, call } = await start();
  installGuardApi(ctx);
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const list = await call('GET', '/zhiban/api/risk-rules', { cookie });
  assert.equal(list.status, 200);
  const listBody = list.json() as { items: RiskRuleRecord[]; total: number };
  assert.equal(listBody.total, 4);
  assert.ok(listBody.items.every((rule) => rule.kind === 'redline' && rule.builtin));
  const builtin = listBody.items[0]!;

  const keywordOnly = await call('GET', '/zhiban/api/risk-rules?kind=keyword', { cookie });
  assert.equal((keywordOnly.json() as { total: number }).total, 0);
  const badKind = await call('GET', '/zhiban/api/risk-rules?kind=other', { cookie });
  assert.equal(badKind.status, 422);
  const badEnabled = await call('GET', '/zhiban/api/risk-rules?enabled=maybe', { cookie });
  assert.equal(badEnabled.status, 422);

  const created = await call('POST', '/zhiban/api/risk-rules', {
    cookie,
    body: {
      kind: 'keyword',
      name: '自定义规则',
      keywords: ['胸闷复查词', ' 胸闷复查词 ', '复查提醒'],
      riskLevel: 'medium',
    },
  });
  assert.equal(created.status, 201);
  const rule = created.json() as unknown as RiskRuleRecord;
  assert.equal(rule.kind, 'keyword');
  assert.equal(rule.builtin, false);
  assert.equal(rule.action, 'flag');
  assert.equal(rule.enabled, true);
  assert.deepEqual(rule.keywords, ['胸闷复查词', '复查提醒']);

  const redline = await call('POST', '/zhiban/api/risk-rules', {
    cookie,
    body: {
      kind: 'redline',
      name: '自建红线',
      keywords: ['诊断'],
      riskLevel: 'high',
      action: 'flag',
    },
  });
  assert.equal(redline.status, 422);
  assert.equal((redline.json() as { error: { code: string } }).error.code, 'VALIDATION_FAILED');

  const invalid: Array<[Record<string, unknown>, string]> = [
    [{ name: '', keywords: ['甲'], riskLevel: 'high' }, '空名称'],
    [{ name: '超'.repeat(41), keywords: ['甲'], riskLevel: 'high' }, '名称超长'],
    [{ name: '规则', keywords: [], riskLevel: 'high' }, '空关键词'],
    [{ name: '规则', keywords: Array.from({ length: 21 }, (_, i) => `词${i}`), riskLevel: 'high' }, '关键词过多'],
    [{ name: '规则', keywords: ['超'.repeat(31)], riskLevel: 'high' }, '关键词超长'],
    [{ name: '规则', keywords: ['甲'], riskLevel: 'urgent' }, '等级非法'],
    [{ name: '规则', keywords: ['甲'], riskLevel: 'high', action: 'ignore' }, '动作非法'],
    [{ name: '规则', keywords: ['甲'], riskLevel: 'high', enabled: 'yes' }, '启用非布尔'],
  ];
  for (const [body, label] of invalid) {
    const res = await call('POST', '/zhiban/api/risk-rules', { cookie, body });
    assert.equal(res.status, 422, label);
  }

  const updated = await call('PATCH', `/zhiban/api/risk-rules/${rule.id}`, {
    cookie,
    body: { name: '改名规则', keywords: ['复查提醒'], enabled: false },
  });
  assert.equal(updated.status, 200);
  const updatedRule = updated.json() as unknown as RiskRuleRecord;
  assert.equal(updatedRule.name, '改名规则');
  assert.equal(updatedRule.enabled, false);

  const filtered = await call('GET', '/zhiban/api/risk-rules?kind=keyword&enabled=false', { cookie });
  assert.equal((filtered.json() as { total: number }).total, 1);

  const patchBuiltin = await call('PATCH', `/zhiban/api/risk-rules/${builtin.id}`, {
    cookie,
    body: { name: '改红线' },
  });
  assert.equal(patchBuiltin.status, 409);
  assert.equal((patchBuiltin.json() as { error: { code: string } }).error.code, 'BUILTIN_RULE');

  const patchMissing = await call('PATCH', '/zhiban/api/risk-rules/rul_404', {
    cookie,
    body: { name: '不存在' },
  });
  assert.equal(patchMissing.status, 404);

  const deleteBuiltin = await call('DELETE', `/zhiban/api/risk-rules/${builtin.id}`, { cookie });
  assert.equal(deleteBuiltin.status, 409);
  assert.equal((deleteBuiltin.json() as { error: { code: string } }).error.code, 'BUILTIN_RULE');

  const removed = await call('DELETE', `/zhiban/api/risk-rules/${rule.id}`, { cookie });
  assert.equal(removed.status, 204);
  const afterDelete = await call('GET', '/zhiban/api/risk-rules', { cookie });
  assert.equal((afterDelete.json() as { total: number }).total, 4);

  const deleteMissing = await call('DELETE', '/zhiban/api/risk-rules/rul_404', { cookie });
  assert.equal(deleteMissing.status, 404);

  const audit = await call('GET', '/zhiban/api/audit?targetType=risk_rule', { cookie });
  assert.equal(audit.status, 200);
  const events = (audit.json() as {
    items: Array<{
      action: string;
      targetId: string;
      detail?: Record<string, unknown>;
    }>;
  }).items;
  assert.deepEqual(
    events.map((event) => event.action).sort(),
    ['rule.created', 'rule.deleted', 'rule.updated'],
  );
  const updatedEvent = events.find((event) => event.action === 'rule.updated');
  assert.equal(updatedEvent?.targetId, rule.id);
  assert.deepEqual(updatedEvent?.detail?.changes, {
    name: { from: '自定义规则', to: '改名规则' },
    enabled: { from: true, to: false },
  });
  assert.equal(JSON.stringify(events).includes('胸闷复查词'), false);
});

test('风险规则：读对全部角色开放，写仅 admin，platform 一律 404', async () => {
  const { ctx, call } = await start();
  installGuardApi(ctx);
  const admin = await login(call, 'admin', ADMIN_PASSWORD);

  for (const [username, role] of [
    ['supervisor.rule', 'supervisor'],
    ['viewer.rule', 'viewer'],
  ] as const) {
    const created = await call('POST', '/zhiban/api/accounts', {
      cookie: admin.cookie,
      body: { username, displayName: username, role, password: 'StaffPass123' },
    });
    assert.equal(created.status, 201);
  }

  for (const [username, role] of [
    ['supervisor.rule', 'supervisor'],
    ['viewer.rule', 'viewer'],
  ] as const) {
    const { cookie } = await login(call, username, 'StaffPass123');
    const readable = await call('GET', '/zhiban/api/risk-rules', { cookie });
    assert.equal(readable.status, 200, `${role} 应可读`);
    const write = await call('POST', '/zhiban/api/risk-rules', {
      cookie,
      body: { name: `${role} 写入`, keywords: ['甲'], riskLevel: 'low' },
    });
    assert.equal(write.status, 403, `${role} 不应可写`);
    assert.equal((write.json() as { error: { code: string } }).error.code, 'FORBIDDEN');
  }

  const platform = await login(call, 'platform', PLATFORM_PASSWORD);
  const platformRead = await call('GET', '/zhiban/api/risk-rules', { cookie: platform.cookie });
  assert.equal(platformRead.status, 404);
});

test('风险规则：插件未就绪时返回 502 而不是 500', async () => {
  const { call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);
  const res = await call('GET', '/zhiban/api/risk-rules', { cookie });
  assert.equal(res.status, 502);
  assert.equal((res.json() as { error: { code: string } }).error.code, 'UPSTREAM_UNAVAILABLE');
});

test('话术库：真实 CRUD、校验、软删除与控制台审计', async () => {
  const { ctx, call } = await start();
  const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);

  const empty = await call('GET', '/zhiban/api/scripts', { cookie });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json(), { items: [], total: 0, sample: false });

  const created = await call('POST', '/zhiban/api/scripts', {
    cookie,
    body: {
      category: ' 饮食 ',
      title: '晚餐建议',
      content: '建议晚餐在 19 点前完成。',
      tags: ['复诊', ' 饮食 ', '复诊'],
      enabled: false,
    },
  });
  assert.equal(created.status, 201);
  const script = created.json() as {
    id: string;
    category: string;
    title: string;
    tags: string[];
    enabled: boolean;
    createdAt: number;
    updatedAt: number;
    deletedAt?: number;
  };
  assert.match(script.id, /^scr_/);
  assert.equal(script.category, '饮食');
  assert.equal(script.title, '晚餐建议');
  assert.deepEqual(script.tags, ['复诊', '饮食']);
  assert.equal(script.enabled, false);

  const second = await call('POST', '/zhiban/api/scripts', {
    cookie,
    body: { category: '作息', title: '晚睡回应', content: '先确认最近入睡时间。' },
  });
  assert.equal(second.status, 201);
  assert.equal((second.json() as { enabled: boolean }).enabled, true);

  const all = await call('GET', '/zhiban/api/scripts', { cookie });
  assert.deepEqual(
    (all.json() as { items: Array<{ title: string }> }).items.map((item) => item.title),
    ['晚餐建议', '晚睡回应'],
  );
  const disabled = await call('GET', '/zhiban/api/scripts?enabled=false', { cookie });
  assert.equal((disabled.json() as { total: number }).total, 1);
  const byCategory = await call('GET', '/zhiban/api/scripts?category=饮食', { cookie });
  assert.equal((byCategory.json() as { total: number }).total, 1);
  const bySearch = await call('GET', `/zhiban/api/scripts?q=${encodeURIComponent('复诊')}`, {
    cookie,
  });
  assert.equal((bySearch.json() as { total: number }).total, 1);
  const badEnabled = await call('GET', '/zhiban/api/scripts?enabled=maybe', { cookie });
  assert.equal(badEnabled.status, 422);

  const updated = await call('PATCH', `/zhiban/api/scripts/${script.id}`, {
    cookie,
    body: { title: '晚餐与复诊', tags: ['复诊'], enabled: true },
  });
  assert.equal(updated.status, 200);
  const updatedScript = updated.json() as { title: string; tags: string[]; enabled: boolean };
  assert.equal(updatedScript.title, '晚餐与复诊');
  assert.deepEqual(updatedScript.tags, ['复诊']);
  assert.equal(updatedScript.enabled, true);

  // 命中统计：口径同知识库，只数成功的 reply_draft 声明的 citedScriptIds
  assert.equal((created.json() as { hits: number }).hits, 0, '新建话术命中从 0 开始');
  assert.equal(
    (created.json() as { injections: number }).injections,
    0,
    '新建话术注入从 0 开始',
  );
  assert.equal((created.json() as { lastHitAt: number | null }).lastHitAt, null);

  const secondId = (second.json() as { id: string }).id;

  // 注入统计：script.injected 表示条目进了本轮提示词，与「引用」分开
  const injectListeners = [...(ctx.listeners.get('script.injected') ?? [])];
  assert.equal(injectListeners.length, 1, '话术注入只挂一个监听');
  const fireInjected = injectListeners[0] as unknown as (data: unknown) => void;
  fireInjected({ scriptIds: [script.id, script.id, secondId, 'scr_404'] });
  fireInjected({ scriptIds: 'not-an-array' });
  const afterInject = await call('GET', '/zhiban/api/scripts', { cookie });
  const injections = new Map(
    (afterInject.json() as { items: Array<{ id: string; injections: number }> }).items.map(
      (item) => [item.id, item.injections],
    ),
  );
  assert.equal(injections.get(script.id), 1, '同一轮重复 id 只算一次');
  assert.equal(injections.get(secondId), 1);
  assert.equal(injections.has('scr_404'), false, '未知 id 不产生记录');
  assert.equal(
    (afterInject.json() as { items: Array<{ id: string; lastHitAt: number | null }> }).items.find(
      (item) => item.id === script.id,
    )?.lastHitAt,
    null,
    '注入不算引用',
  );

  const hitListeners = [...(ctx.listeners.get('tools/result') ?? [])];
  assert.equal(hitListeners.length, 1, '话术命中只挂一个监听');
  const fireToolResult = hitListeners[0] as unknown as (
    exec: unknown,
    result: unknown,
  ) => void;

  fireToolResult(
    {
      name: 'reply_draft',
      arguments: { citedScriptIds: [script.id, script.id, secondId, 'scr_404'] },
    },
    { isError: false },
  );
  const afterHit = await call('GET', '/zhiban/api/scripts', { cookie });
  const hits = new Map(
    (afterHit.json() as { items: Array<{ id: string; hits: number }> }).items.map((item) => [
      item.id,
      item.hits,
    ]),
  );
  assert.equal(hits.get(script.id), 1, '同一轮重复 id 只算一次');
  assert.equal(hits.get(secondId), 1);
  assert.equal(hits.has('scr_404'), false, '未知 id 不产生记录');
  const hitAt = (
    afterHit.json() as { items: Array<{ id: string; lastHitAt: number | null }> }
  ).items.find((item) => item.id === script.id)?.lastHitAt;
  assert.equal(typeof hitAt, 'number', '引用后记录最近引用时间');

  // 失败的工具调用不计命中
  fireToolResult(
    { name: 'reply_draft', arguments: { citedScriptIds: [script.id] } },
    { isError: true },
  );
  const afterError = await call('GET', '/zhiban/api/scripts', { cookie });
  assert.equal(
    (afterError.json() as { items: Array<{ id: string; hits: number }> }).items.find(
      (item) => item.id === script.id,
    )?.hits,
    1,
  );

  const invalid: Array<[Record<string, unknown>, string]> = [
    [{ category: '' }, '空分类'],
    [{ category: '超'.repeat(31) }, '分类超长'],
    [{ title: '   ' }, '空标题'],
    [{ title: '超'.repeat(61) }, '标题超长'],
    [{ content: '' }, '空内容'],
    [{ content: '超'.repeat(2001) }, '内容超长'],
    [
      { tags: Array.from({ length: 6 }, (_, i) => `标签${i}`) },
      '标签过多',
    ],
    [{ tags: ['超'.repeat(11)] }, '标签超长'],
    [{ tags: [1] }, '标签非字符串'],
    [{ enabled: 'yes' }, '启用非布尔'],
    [{}, '无更新字段'],
  ];
  for (const [body, label] of invalid) {
    const res = await call('PATCH', `/zhiban/api/scripts/${script.id}`, { cookie, body });
    assert.equal(res.status, 422, label);
  }
  const invalidCreate = await call('POST', '/zhiban/api/scripts', {
    cookie,
    body: { category: '饮食', title: '晚餐', content: '超'.repeat(2001) },
  });
  assert.equal(invalidCreate.status, 422);

  const patchMissing = await call('PATCH', '/zhiban/api/scripts/scr_404', {
    cookie,
    body: { title: '不存在' },
  });
  assert.equal(patchMissing.status, 404);

  const removed = await call('DELETE', `/zhiban/api/scripts/${script.id}`, { cookie });
  assert.equal(removed.status, 204);
  const afterDelete = await call('GET', '/zhiban/api/scripts?enabled=true', { cookie });
  assert.equal((afterDelete.json() as { total: number }).total, 1);
  const deleteAgain = await call('DELETE', `/zhiban/api/scripts/${script.id}`, { cookie });
  assert.equal(deleteAgain.status, 404);

  const audit = await call('GET', '/zhiban/api/audit?targetType=script', { cookie });
  assert.equal(audit.status, 200);
  const events = (audit.json() as {
    items: Array<{
      action: string;
      targetId: string;
      detail?: Record<string, unknown>;
    }>;
  }).items;
  assert.deepEqual(
    events.map((event) => event.action).sort(),
    ['script.created', 'script.created', 'script.deleted', 'script.updated'],
  );
  const updatedEvent = events.find((event) => event.action === 'script.updated');
  assert.equal(updatedEvent?.targetId, script.id);
  assert.deepEqual(updatedEvent?.detail, {
    category: '饮食',
    title: '晚餐与复诊',
    fields: ['title', 'tags', 'enabled'],
  });
  // 审计只记分类与标题，不落话术正文
  assert.equal(JSON.stringify(events).includes('建议晚餐在 19 点前完成'), false);
  assert.equal(JSON.stringify(events).includes('先确认最近入睡时间'), false);
});

test('话术库：读对全部角色开放，写仅 admin，platform 一律 404', async () => {
  const { call } = await start();
  const admin = await login(call, 'admin', ADMIN_PASSWORD);

  for (const [username, role] of [
    ['supervisor.script', 'supervisor'],
    ['viewer.script', 'viewer'],
  ] as const) {
    const created = await call('POST', '/zhiban/api/accounts', {
      cookie: admin.cookie,
      body: { username, displayName: username, role, password: 'StaffPass123' },
    });
    assert.equal(created.status, 201);
  }

  for (const [username, role] of [
    ['supervisor.script', 'supervisor'],
    ['viewer.script', 'viewer'],
  ] as const) {
    const { cookie } = await login(call, username, 'StaffPass123');
    const readable = await call('GET', '/zhiban/api/scripts', { cookie });
    assert.equal(readable.status, 200, `${role} 应可读`);
    const write = await call('POST', '/zhiban/api/scripts', {
      cookie,
      body: { category: '饮食', title: `${role} 写入`, content: '正文' },
    });
    assert.equal(write.status, 403, `${role} 不应可写`);
    assert.equal((write.json() as { error: { code: string } }).error.code, 'FORBIDDEN');
  }

  const platform = await login(call, 'platform', PLATFORM_PASSWORD);
  const platformRead = await call('GET', '/zhiban/api/scripts', { cookie: platform.cookie });
  assert.equal(platformRead.status, 404);
});

/** #181 扫码登录用的假企微接口：按路径分发，全部虚构数据 */
function stubWecomFetch(
  resolveUserinfo: (code: string) => Record<string, unknown>,
): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    let body: Record<string, unknown> = { errcode: 0 };
    if (url.pathname.endsWith('/gettoken')) {
      body = { errcode: 0, access_token: 'token_test', expires_in: 7200 };
    } else if (url.pathname.endsWith('/auth/getuserinfo')) {
      body = resolveUserinfo(url.searchParams.get('code') ?? '');
    }
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as unknown as Response;
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('#181 扫码登录：未配置时隐藏入口', async () => {
  const { call } = await start();
  const res = await call('GET', '/zhiban/api/auth/wecom/qr');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), { enabled: false });
});

test('#181 扫码登录：回调签发会话、state 防重放、未绑定与不可见分流', async () => {
  const stub = stubWecomFetch((code) =>
    code === 'CODE_OUT_OF_SCOPE'
      ? { errcode: 60011, errmsg: 'no privilege' }
      : { errcode: 0, userid: code === 'CODE_UNBOUND' ? 'unbound.user' : 'admin.user' },
  );
  try {
    const { call } = await start({
      wecom: {
        corpId: 'corp_test',
        agentId: '1000212',
        agentSecret: 'secret_test',
        publicBaseUrl: 'https://console.example.com',
      },
    });

    const unboundQr = await call('GET', '/zhiban/api/auth/wecom/qr');
    const unboundUrl = new URL((unboundQr.json() as { url: string }).url);
    assert.equal(unboundUrl.searchParams.get('agentid'), '1000212');
    assert.equal(
      unboundUrl.searchParams.get('redirect_uri'),
      'https://console.example.com/zhiban/api/auth/wecom/callback',
    );
    const unboundState = unboundUrl.searchParams.get('state')!;
    const unbound = await call(
      'GET',
      `/zhiban/api/auth/wecom/callback?code=CODE_UNBOUND&state=${encodeURIComponent(unboundState)}`,
    );
    assert.equal(unbound.status, 302);
    assert.equal(unbound.headers.location, '/login?wecom=unbound');
    assert.equal(unbound.headers['set-cookie'], undefined);

    const scoped = await call('GET', '/zhiban/api/auth/wecom/qr');
    const scopedState = new URL((scoped.json() as { url: string }).url).searchParams.get(
      'state',
    )!;
    const outOfScope = await call(
      'GET',
      `/zhiban/api/auth/wecom/callback?code=CODE_OUT_OF_SCOPE&state=${encodeURIComponent(scopedState)}`,
    );
    assert.equal(outOfScope.headers.location, '/login?wecom=scope');

    // 管理员账号先绑定企微 userid
    const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);
    const accounts = await call('GET', '/zhiban/api/accounts', { cookie });
    const admin = (accounts.json() as { items: Array<{ id: string; username: string }> }).items.find(
      (item) => item.username === 'admin',
    )!;
    const bound = await call('PATCH', `/zhiban/api/accounts/${admin.id}`, {
      cookie,
      body: { wecomUserId: 'admin.user' },
    });
    assert.equal(bound.status, 200);
    assert.equal((bound.json() as { wecomUserId: string }).wecomUserId, 'admin.user');

    const qr = await call('GET', '/zhiban/api/auth/wecom/qr?from=%2Fpatients');
    const qrBody = qr.json() as { enabled: boolean; url: string };
    assert.equal(qrBody.enabled, true);
    const state = new URL(qrBody.url).searchParams.get('state')!;

    const callback = await call(
      'GET',
      `/zhiban/api/auth/wecom/callback?code=CODE_OK&state=${encodeURIComponent(state)}`,
    );
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.location, '/patients');
    const setCookie = String(callback.headers['set-cookie']);
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Lax'));
    // 扫码会话 8 小时，不用密码登录的 7 天
    assert.ok(setCookie.includes('Max-Age=28800'));
    const sessionCookie = setCookie.split(';')[0]!;
    const session = await call('GET', '/zhiban/api/auth/session', { cookie: sessionCookie });
    assert.equal(session.status, 200);
    assert.equal((session.json() as { account: { id: string } }).account.id, admin.id);

    // 同一个 state 重放：不再签发会话
    const replay = await call(
      'GET',
      `/zhiban/api/auth/wecom/callback?code=CODE_OK&state=${encodeURIComponent(state)}`,
    );
    assert.equal(replay.status, 302);
    assert.equal(replay.headers.location, '/login?wecom=state');
    assert.equal(replay.headers['set-cookie'], undefined);

    // 日志与响应里不能出现 Secret / access_token
    const body = JSON.stringify([qrBody, callback.headers, session.json()]);
    assert.equal(body.includes('secret_test'), false);
    assert.equal(body.includes('token_test'), false);
  } finally {
    stub.restore();
  }
});

test('#183 扫码绑定：已登录发起、回调绑定当前账号、失败回账号页', async () => {
  const stub = stubWecomFetch((code) =>
    code === 'CODE_BIND_SCOPE'
      ? { errcode: 60011, errmsg: 'no privilege' }
      : { errcode: 0, userid: code === 'CODE_BIND_OTHER' ? 'other.user' : 'admin.user' },
  );
  try {
    const { call } = await start({
      wecom: {
        corpId: 'corp_test',
        agentId: '1000212',
        agentSecret: 'secret_test',
        publicBaseUrl: 'https://console.example.com',
      },
    });

    // 未登录不能发起绑定
    const anonymous = await call('POST', '/zhiban/api/auth/wecom/bind');
    assert.equal(anonymous.status, 401);

    const { cookie } = await login(call, 'admin', ADMIN_PASSWORD);
    const startBind = await call('POST', '/zhiban/api/auth/wecom/bind', { cookie });
    assert.equal(startBind.status, 200);
    const started = startBind.json() as { enabled: boolean; url: string };
    assert.equal(started.enabled, true);
    const state = new URL(started.url).searchParams.get('state')!;

    // 扫码成功后绑到当前账号，并 302 回账号页
    const callback = await call(
      'GET',
      `/zhiban/api/auth/wecom/callback?code=CODE_BIND_OK&state=${encodeURIComponent(state)}`,
    );
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.location, '/settings/accounts?wecom=bound');
    assert.equal(callback.headers['set-cookie'], undefined);

    const accounts = await call('GET', '/zhiban/api/accounts', { cookie });
    const admin = (
      accounts.json() as { items: Array<{ id: string; username: string; wecomUserId?: string }> }
    ).items.find((item) => item.username === 'admin')!;
    assert.equal(admin.wecomUserId, 'admin.user');

    // 同一个 state 重放：回账号页提示重新扫码，不重复绑定
    const replay = await call(
      'GET',
      `/zhiban/api/auth/wecom/callback?code=CODE_BIND_OK&state=${encodeURIComponent(state)}`,
    );
    assert.equal(replay.headers.location, '/settings/accounts?wecom=expired');

    // userid 已被别的账号占用 → conflict
    const created = await call('POST', '/zhiban/api/accounts', {
      cookie,
      body: {
        username: 'advisor02',
        displayName: '李顾问',
        role: 'viewer',
        password: 'AdvisorPass123',
        wecomUserId: 'other.user',
      },
    });
    assert.equal(created.status, 201);
    const conflictStart = await call('POST', '/zhiban/api/auth/wecom/bind', { cookie });
    const conflictState = new URL(
      (conflictStart.json() as { url: string }).url,
    ).searchParams.get('state')!;
    const conflict = await call(
      'GET',
      `/zhiban/api/auth/wecom/callback?code=CODE_BIND_OTHER&state=${encodeURIComponent(conflictState)}`,
    );
    assert.equal(conflict.status, 302);
    assert.equal(conflict.headers.location, '/settings/accounts?wecom=conflict');

    // 不在可见范围 → scope，且不回登录页
    const scopeStart = await call('POST', '/zhiban/api/auth/wecom/bind', { cookie });
    const scopeState = new URL(
      (scopeStart.json() as { url: string }).url,
    ).searchParams.get('state')!;
    const scope = await call(
      'GET',
      `/zhiban/api/auth/wecom/callback?code=CODE_BIND_SCOPE&state=${encodeURIComponent(scopeState)}`,
    );
    assert.equal(scope.headers.location, '/settings/accounts?wecom=scope');
  } finally {
    stub.restore();
  }
});

test('#186 密码登录验证码：开启后必须带有效验证码，且一次性消费', async () => {
  // 固定答案方便走通成功路径；生产不注入，用 crypto 随机数字
  const captcha = new CaptchaService({ codeGenerator: () => '2468' });
  const { call } = await start({ captcha: { enabled: true } }, (ctx) => {
    ctx.provide('zhibanCaptcha', captcha);
  });

  // 未启用验证码时该接口回 enabled=false（对照）
  const disabled = await start();
  const disabledBody = (await disabled.call('GET', '/zhiban/api/auth/captcha')).json() as {
    enabled: boolean;
  };
  assert.equal(disabledBody.enabled, false);

  const missing = await call('POST', '/zhiban/api/auth/login', {
    body: { username: 'admin', password: ADMIN_PASSWORD },
  });
  assert.equal(missing.status, 422);
  const missingBody = missing.json() as {
    error: { code: string; details?: Array<{ field: string }> };
  };
  assert.equal(missingBody.error.code, 'VALIDATION_FAILED');
  assert.equal(missingBody.error.details?.[0]?.field, 'captchaCode');

  const issued = await call('GET', '/zhiban/api/auth/captcha');
  assert.equal(issued.status, 200);
  const challenge = issued.json() as {
    enabled: boolean;
    id: string;
    image: string;
    expiresIn: number;
  };
  assert.equal(challenge.enabled, true);
  assert.equal(challenge.expiresIn, 120);
  assert.ok(challenge.image.startsWith('data:image/png;base64,'));
  assert.equal('answer' in challenge, false);

  const wrong = await call('POST', '/zhiban/api/auth/login', {
    body: { username: 'admin', password: ADMIN_PASSWORD, captchaId: challenge.id, captchaCode: '0000' },
  });
  assert.equal(wrong.status, 422);

  // 同一个 id 再用正确答案也无效：验证码一次性
  const replay = await call('POST', '/zhiban/api/auth/login', {
    body: { username: 'admin', password: ADMIN_PASSWORD, captchaId: challenge.id, captchaCode: '2468' },
  });
  assert.equal(replay.status, 422);

  const second = (await call('GET', '/zhiban/api/auth/captcha')).json() as { id: string };
  assert.notEqual(second.id, challenge.id);
  const ok = await call('POST', '/zhiban/api/auth/login', {
    body: { username: 'admin', password: ADMIN_PASSWORD, captchaId: second.id, captchaCode: '2468' },
  });
  assert.equal(ok.status, 200);
  assert.ok(String(ok.headers['set-cookie']).includes('HttpOnly'));

  // 验证码正确但密码错误：仍按 INVALID_CREDENTIALS 拒绝
  const third = (await call('GET', '/zhiban/api/auth/captcha')).json() as { id: string };
  const badPassword = await call('POST', '/zhiban/api/auth/login', {
    body: {
      username: 'admin',
      password: 'WrongPass123',
      captchaId: third.id,
      captchaCode: '2468',
    },
  });
  assert.equal(badPassword.status, 401);
  assert.equal(
    (badPassword.json() as { error: { code: string } }).error.code,
    'INVALID_CREDENTIALS',
  );
});

test('微信客户：列出当前企微账号的外部联系人，可批量设为客户并写审计', async () => {
  const { ctx, call } = await start();
  const admin = await login(call, 'admin', ADMIN_PASSWORD);
  const accounts = (await call('GET', '/zhiban/api/accounts', { cookie: admin.cookie })).json() as {
    items: Array<{ id: string; username: string }>;
  };
  const adminAccount = accounts.items.find((item) => item.username === 'admin');
  assert.ok(adminAccount);
  const bound = await call('PATCH', `/zhiban/api/accounts/${adminAccount.id}`, {
    cookie: admin.cookie,
    body: { wecomUserId: 'LiGuang' },
  });
  assert.equal(bound.status, 200);

  const convertedCalls: unknown[] = [];
  const removedCalls: string[] = [];
  const existingPatient = {
    id: 'pat_2',
    tenantId: 'tn_test',
    displayName: '老客户',
    externalUserId: 'wo_cust_2',
    tags: [],
    consent: 'unknown',
    status: 'serving',
    demo: false,
    accompaniedSince: 1,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
  };
  Object.assign(ctx.patientApi, {
    listPatients: () => [existingPatient],
    getPatientAdmin: (id: string) => (id === 'pat_2' ? existingPatient : undefined),
    listAdvisors: () => [{ id: 'adv_1', wecomUserId: 'LiGuang', name: '顾问' }],
    convertExternalContact: (input: {
      externalUserId: string;
      advisorId?: string;
      nickname?: string;
      remark?: string;
    }) => {
      convertedCalls.push(input);
      const created = input.externalUserId === 'wo_cust_1';
      return {
        created,
        patient: {
          ...existingPatient,
          id: created ? 'pat_new' : 'pat_2',
          displayName: created ? '张阿姨' : '老客户',
          externalUserId: input.externalUserId,
        },
      };
    },
    removePatientFromAgent: (patientId: string) => {
      removedCalls.push(patientId);
      return {
        ...existingPatient,
        id: patientId,
        status: 'archived',
        deletedAt: 1_700_000_000_100,
        displayName: '已取消客户',
      };
    },
  });
  ctx.provide('zhibanWecomAdmin', {
    releaseQueue: async () => ({ releasedDraftId: 'd', nextDraftId: null }),
    restoreAdvisor: () => ({ id: 'adv_1', name: '顾问', status: 'active', consecutiveMisroutes: 0 }),
    listExternalContacts: async (wecomUserId: string) => {
      assert.equal(wecomUserId, 'LiGuang');
      return {
        ok: true,
        items: [
          { externalUserId: 'wo_cust_1', name: '张三', remark: '张阿姨' },
          { externalUserId: 'wo_cust_2', name: '李四' },
        ],
      };
    },
  });

  const listed = await call('GET', '/zhiban/api/external-contacts', { cookie: admin.cookie });
  assert.equal(listed.status, 200);
  const body = listed.json() as {
    advisorId: string;
    items: Array<{ externalUserId: string; converted: boolean; patientId?: string }>;
  };
  assert.equal(body.advisorId, 'adv_1');
  assert.equal(body.items.length, 2);
  assert.equal(body.items[0]!.converted, false);
  assert.equal(body.items[1]!.converted, true);
  assert.equal(body.items[1]!.patientId, 'pat_2');

  const converted = await call('POST', '/zhiban/api/external-contacts/convert', {
    cookie: admin.cookie,
    body: { externalUserIds: ['wo_cust_1', 'wo_cust_2', 'wo_missing'] },
  });
  assert.equal(converted.status, 200);
  const result = converted.json() as {
    converted: Array<{ externalUserId: string; created: boolean }>;
    skipped: Array<{ externalUserId: string; reason: string }>;
  };
  assert.deepEqual(
    result.converted.map((item) => [item.externalUserId, item.created]),
    [['wo_cust_1', true], ['wo_cust_2', false]],
  );
  assert.deepEqual(result.skipped, [{ externalUserId: 'wo_missing', reason: 'NOT_CONTACT' }]);
  assert.deepEqual(convertedCalls[0], {
    externalUserId: 'wo_cust_1',
    advisorId: 'adv_1',
    nickname: '张三',
    remark: '张阿姨',
  });

  const audit = await call('GET', '/zhiban/api/audit?action=patient.convert', { cookie: admin.cookie });
  assert.equal((audit.json() as { total: number }).total, 2);

  // 从客户 Agent 移除：软删除患者 + 审计；不存在返回 404
  const cancelled = await call('POST', '/zhiban/api/patients/pat_2/remove', {
    cookie: admin.cookie,
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(cancelled.json(), { removed: true, patientId: 'pat_2' });
  assert.deepEqual(removedCalls, ['pat_2']);
  const cancelAudit = await call('GET', '/zhiban/api/audit?action=patient.remove_from_agent', {
    cookie: admin.cookie,
  });
  assert.equal((cancelAudit.json() as { total: number }).total, 1);
  const missing = await call('POST', '/zhiban/api/patients/pat_missing/remove', {
    cookie: admin.cookie,
  });
  assert.equal(missing.status, 404);

  // 只读账号不能设为客户
  const created = await call('POST', '/zhiban/api/accounts', {
    cookie: admin.cookie,
    body: { username: 'viewer.ext', displayName: '只读', role: 'viewer', password: 'ViewerPass456' },
  });
  assert.equal(created.status, 201);
  const viewer = await login(call, 'viewer.ext', 'ViewerPass456');
  const denied = await call('POST', '/zhiban/api/external-contacts/convert', {
    cookie: viewer.cookie,
    body: { externalUserIds: ['wo_cust_1'] },
  });
  assert.equal(denied.status, 403);
  const deniedCancel = await call('POST', '/zhiban/api/patients/pat_2/remove', {
    cookie: viewer.cookie,
  });
  assert.equal(deniedCancel.status, 403);
});


// ---------- OPS-M1 / #324：管理 Agent HTTP 接口与审计接线 ----------

interface AgentCall {
  method: string;
  input: Record<string, unknown>;
}

function fakeConsoleAgent(overrides: Record<string, unknown> = {}) {
  const calls: AgentCall[] = [];
  const api = {
    async sendMessage(input: Record<string, unknown>) {
      calls.push({ method: 'sendMessage', input });
      return {
        sessionId: 'sess_admin_1',
        status: 'completed',
        reply: '好的',
        pendingActions: [],
      };
    },
    async history(input: Record<string, unknown>) {
      calls.push({ method: 'history', input });
      return [{ id: 'msg_1', role: 'user', text: 'hi', at: 1 }];
    },
    async reset(input: Record<string, unknown>) {
      calls.push({ method: 'reset', input });
      return undefined;
    },
    async confirmAction(input: Record<string, unknown>) {
      calls.push({ method: 'confirmAction', input });
      return {
        ok: true,
        actionId: String(input.actionId),
        status: 'confirmed',
        message: '已执行',
      };
    },
    async cancelAction(input: Record<string, unknown>) {
      calls.push({ method: 'cancelAction', input });
      return {
        ok: true,
        actionId: String(input.actionId),
        status: 'cancelled',
        message: '已保留',
      };
    },
    ...overrides,
  };
  return { api, calls };
}

async function bindAdminWecom(
  call: (method: string, path: string, options?: Record<string, unknown>) => Promise<FakeWebResponse>,
  cookie: string,
): Promise<{ id: string; displayName: string }> {
  const accounts = (await call('GET', '/zhiban/api/accounts', { cookie })).json() as {
    items: Array<{ id: string; username: string; displayName: string }>;
  };
  const admin = accounts.items.find((item) => item.username === 'admin');
  assert.ok(admin);
  const bound = await call('PATCH', `/zhiban/api/accounts/${admin.id}`, {
    cookie,
    body: { wecomUserId: 'LiGuang' },
  });
  assert.equal(bound.status, 200);
  return { id: admin.id, displayName: admin.displayName };
}

test('console-agent 接口：鉴权、actor 投影、5 个路由的成功响应与权限', async () => {
  const fake = fakeConsoleAgent();
  const { ctx, call } = await start({}, (ctx) => {
    ctx.provide('zhibanConsoleAgent', fake.api);
  });

  // 未登录 401
  for (const [method, path] of [
    ['POST', '/zhiban/api/console-agent/chat'],
    ['GET', '/zhiban/api/console-agent/history'],
    ['POST', '/zhiban/api/console-agent/actions/act_1/confirm'],
    ['POST', '/zhiban/api/console-agent/actions/act_1/cancel'],
    ['POST', '/zhiban/api/console-agent/reset'],
  ] as const) {
    const res = await call(method, path, method === 'POST' ? { body: { text: 'hi' } } : {});
    assert.equal(res.status, 401, `${method} ${path}`);
  }

  const admin = await login(call, 'admin', ADMIN_PASSWORD);
  const adminAccount = await bindAdminWecom(call, admin.cookie);

  const chat = await call('POST', '/zhiban/api/console-agent/chat', {
    cookie: admin.cookie,
    body: {
      text: '  把雁过留声移出客户 Agent  ',
      pageContext: { path: '/patients', patientId: 'pat_1', patientName: '雁过留声' },
    },
  });
  assert.equal(chat.status, 200);
  assert.deepEqual(chat.json(), {
    sessionId: 'sess_admin_1',
    status: 'completed',
    reply: '好的',
    pendingActions: [],
  });
  assert.equal(fake.calls[0]!.method, 'sendMessage');
  assert.deepEqual(fake.calls[0]!.input, {
    actor: {
      tenantId: 'tn_test',
      accountId: adminAccount.id,
      displayName: adminAccount.displayName,
      role: 'admin',
      permissions: permissionsFor('admin'),
      wecomUserId: 'LiGuang',
    },
    text: '把雁过留声移出客户 Agent',
    pageContext: { path: '/patients', patientId: 'pat_1', patientName: '雁过留声' },
  });

  const history = await call('GET', '/zhiban/api/console-agent/history', {
    cookie: admin.cookie,
  });
  assert.equal(history.status, 200);
  assert.deepEqual(history.json(), {
    items: [{ id: 'msg_1', role: 'user', text: 'hi', at: 1 }],
  });
  assert.equal(fake.calls[1]!.method, 'history');
  assert.equal('limit' in fake.calls[1]!.input, false);

  const history10 = await call('GET', '/zhiban/api/console-agent/history?limit=10', {
    cookie: admin.cookie,
  });
  assert.equal(history10.status, 200);
  assert.equal(fake.calls[2]!.input.limit, 10);

  const confirm = await call('POST', '/zhiban/api/console-agent/actions/act_1/confirm', {
    cookie: admin.cookie,
  });
  assert.equal(confirm.status, 200);
  assert.deepEqual(confirm.json(), {
    ok: true,
    actionId: 'act_1',
    status: 'confirmed',
    message: '已执行',
  });
  assert.equal(fake.calls[3]!.method, 'confirmAction');
  assert.equal(fake.calls[3]!.input.actionId, 'act_1');

  const cancel = await call('POST', '/zhiban/api/console-agent/actions/act_2/cancel', {
    cookie: admin.cookie,
  });
  assert.equal(cancel.status, 200);
  assert.deepEqual(cancel.json(), {
    ok: true,
    actionId: 'act_2',
    status: 'cancelled',
    message: '已保留',
  });

  const reset = await call('POST', '/zhiban/api/console-agent/reset', {
    cookie: admin.cookie,
    body: {},
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.json(), { ok: true });
  assert.equal(fake.calls[5]!.method, 'reset');

  // 复位写审计 console_agent.reset
  const resetAudit = await call('GET', '/zhiban/api/audit?action=console_agent.reset', {
    cookie: admin.cookie,
  });
  assert.equal(resetAudit.status, 200);
  assert.equal((resetAudit.json() as { total: number }).total, 1);

  // 只读账号：chat/history/reset 允许；confirm/cancel 403
  const created = await call('POST', '/zhiban/api/accounts', {
    cookie: admin.cookie,
    body: {
      username: 'viewer.agent',
      displayName: '只读小王',
      role: 'viewer',
      password: 'ViewerPass456',
    },
  });
  assert.equal(created.status, 201);
  const viewer = await login(call, 'viewer.agent', 'ViewerPass456');
  const viewerChat = await call('POST', '/zhiban/api/console-agent/chat', {
    cookie: viewer.cookie,
    body: { text: '查询患者' },
  });
  assert.equal(viewerChat.status, 200);
  const viewerInput = fake.calls.at(-1)!.input as { actor: Record<string, unknown> };
  assert.equal(viewerInput.actor.role, 'viewer');
  assert.deepEqual(viewerInput.actor.permissions, permissionsFor('viewer'));
  assert.equal('wecomUserId' in viewerInput.actor, false);
  assert.equal('pageContext' in fake.calls.at(-1)!.input, false);

  const viewerHistory = await call('GET', '/zhiban/api/console-agent/history', {
    cookie: viewer.cookie,
  });
  assert.equal(viewerHistory.status, 200);
  const viewerReset = await call('POST', '/zhiban/api/console-agent/reset', {
    cookie: viewer.cookie,
    body: {},
  });
  assert.equal(viewerReset.status, 200);

  const countBefore = fake.calls.length;
  const viewerConfirm = await call('POST', '/zhiban/api/console-agent/actions/act_1/confirm', {
    cookie: viewer.cookie,
  });
  assert.equal(viewerConfirm.status, 403);
  const viewerCancel = await call('POST', '/zhiban/api/console-agent/actions/act_1/cancel', {
    cookie: viewer.cookie,
  });
  assert.equal(viewerCancel.status, 403);
  assert.equal(fake.calls.length, countBefore, '无权限时不应调用服务');

  // platform 账号访问租户接口 404
  const platform = await login(call, 'platform', PLATFORM_PASSWORD);
  const platformChat = await call('POST', '/zhiban/api/console-agent/chat', {
    cookie: platform.cookie,
    body: { text: 'hi' },
  });
  assert.equal(platformChat.status, 404);
});

test('console-agent 接口：请求体与 history limit 校验返回 422，不调用服务', async () => {
  const fake = fakeConsoleAgent();
  const { call } = await start({}, (ctx) => {
    ctx.provide('zhibanConsoleAgent', fake.api);
  });
  const admin = await login(call, 'admin', ADMIN_PASSWORD);

  const invalidBodies: unknown[] = [
    null,
    [],
    {},
    { text: '' },
    { text: '   ' },
    { text: 123 },
    { text: 'x'.repeat(2001) },
    { text: 'ok', pageContext: 'bad' },
    { text: 'ok', pageContext: [] },
    { text: 'ok', pageContext: { path: 123 } },
    { text: 'ok', pageContext: { patientId: 'x'.repeat(201) } },
  ];
  for (const body of invalidBodies) {
    const res = await call('POST', '/zhiban/api/console-agent/chat', {
      cookie: admin.cookie,
      body,
    });
    assert.equal(res.status, 422, JSON.stringify(body));
    assert.equal((res.json() as { error: { code: string } }).error.code, 'VALIDATION_FAILED');
  }

  const badJson = await call('POST', '/zhiban/api/console-agent/chat', {
    cookie: admin.cookie,
    rawBody: Buffer.from('{bad'),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(badJson.status, 422);

  for (const limit of ['abc', '0', '101', '-1', '1.5', '1e2']) {
    const res = await call('GET', `/zhiban/api/console-agent/history?limit=${limit}`, {
      cookie: admin.cookie,
    });
    assert.equal(res.status, 422, limit);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'VALIDATION_FAILED');
  }
  assert.equal(fake.calls.length, 0);

  const valid = await call('GET', '/zhiban/api/console-agent/history?limit=100', {
    cookie: admin.cookie,
  });
  assert.equal(valid.status, 200);
  assert.equal(fake.calls.length, 1);
});

test('console-agent 接口：服务缺失/未就绪/不存在/异常映射正确且不泄露内部错误', async () => {
  // 服务未安装 → 502（沿用控制台 UPSTREAM_UNAVAILABLE 约定）
  const missing = await start();
  const adminMissing = await login(missing.call, 'admin', ADMIN_PASSWORD);
  for (const [method, path, body] of [
    ['POST', '/zhiban/api/console-agent/chat', { text: 'hi' }],
    ['GET', '/zhiban/api/console-agent/history', undefined],
    ['POST', '/zhiban/api/console-agent/actions/act_1/confirm', undefined],
    ['POST', '/zhiban/api/console-agent/actions/act_1/cancel', undefined],
    ['POST', '/zhiban/api/console-agent/reset', {}],
  ] as const) {
    const res = await missing.call(method, path, {
      cookie: adminMissing.cookie,
      ...(body !== undefined ? { body } : {}),
    });
    assert.equal(res.status, 502, `${method} ${path}`);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'UPSTREAM_UNAVAILABLE');
  }

  // 服务只有查询方法，无 confirm/cancel → 502
  const partial = await start({}, (ctx) => {
    ctx.provide('zhibanConsoleAgent', {
      sendMessage: async () => ({
        sessionId: 's',
        status: 'completed',
        reply: 'ok',
        pendingActions: [],
      }),
      history: async () => [],
      reset: async () => undefined,
    });
  });
  const adminPartial = await login(partial.call, 'admin', ADMIN_PASSWORD);
  const noConfirm = await partial.call('POST', '/zhiban/api/console-agent/actions/a1/confirm', {
    cookie: adminPartial.cookie,
  });
  assert.equal(noConfirm.status, 502);
  const noCancel = await partial.call('POST', '/zhiban/api/console-agent/actions/a1/cancel', {
    cookie: adminPartial.cookie,
  });
  assert.equal(noCancel.status, 502);

  // 服务异常：500 脱敏；ACTION_NOT_FOUND → 404；ACTIONS_UNAVAILABLE → 502；业务终态 200
  const failing = fakeConsoleAgent({
    sendMessage: async () => {
      throw new Error('SECRET_INTERNAL_DETAIL');
    },
    history: async () => {
      throw new Error('SECRET_HISTORY_DETAIL');
    },
    confirmAction: async (input: Record<string, unknown>) => {
      if (input.actionId === 'missing') throw new Error('ACTION_NOT_FOUND');
      if (input.actionId === 'noactions') throw new Error('ACTIONS_UNAVAILABLE');
      return {
        ok: false,
        actionId: String(input.actionId),
        status: 'expired',
        message: '操作已过期，请重新发起',
      };
    },
    cancelAction: async (input: Record<string, unknown>) => {
      if (input.actionId === 'missing') throw new Error('ACTION_NOT_FOUND');
      return {
        ok: true,
        actionId: String(input.actionId),
        status: 'cancelled',
        message: '已保留，未执行操作',
      };
    },
  });
  const failingStart = await start({}, (ctx) => {
    ctx.provide('zhibanConsoleAgent', failing.api);
  });
  const adminFailing = await login(failingStart.call, 'admin', ADMIN_PASSWORD);
  const chatFail = await failingStart.call('POST', '/zhiban/api/console-agent/chat', {
    cookie: adminFailing.cookie,
    body: { text: 'hi' },
  });
  assert.equal(chatFail.status, 500);
  assert.equal(JSON.stringify(chatFail.json()).includes('SECRET_INTERNAL_DETAIL'), false);
  const historyFail = await failingStart.call('GET', '/zhiban/api/console-agent/history', {
    cookie: adminFailing.cookie,
  });
  assert.equal(historyFail.status, 500);
  assert.equal(JSON.stringify(historyFail.json()).includes('SECRET_HISTORY_DETAIL'), false);

  const notFound = await failingStart.call(
    'POST',
    '/zhiban/api/console-agent/actions/missing/confirm',
    { cookie: adminFailing.cookie },
  );
  assert.equal(notFound.status, 404);
  assert.deepEqual(notFound.json(), {
    error: {
      code: 'NOT_FOUND',
      message: '待确认操作不存在',
      requestId: (notFound.json() as { error: { requestId: string } }).error.requestId,
    },
  });
  const cancelNotFound = await failingStart.call(
    'POST',
    '/zhiban/api/console-agent/actions/missing/cancel',
    { cookie: adminFailing.cookie },
  );
  assert.equal(cancelNotFound.status, 404);

  const actionsUnavailable = await failingStart.call(
    'POST',
    '/zhiban/api/console-agent/actions/noactions/confirm',
    { cookie: adminFailing.cookie },
  );
  assert.equal(actionsUnavailable.status, 502);
  assert.equal((actionsUnavailable.json() as { error: { code: string } }).error.code, 'UPSTREAM_UNAVAILABLE');

  const expired = await failingStart.call('POST', '/zhiban/api/console-agent/actions/old/confirm', {
    cookie: adminFailing.cookie,
  });
  assert.equal(expired.status, 200);
  assert.deepEqual(expired.json(), {
    ok: false,
    actionId: 'old',
    status: 'expired',
    message: '操作已过期，请重新发起',
  });
});

test('zhibanConsoleAudit：写入现有审计存储；tenant/action/actor/target 校验失败不落库', async () => {
  const { ctx, call } = await start();
  const admin = await login(call, 'admin', ADMIN_PASSWORD);
  const sink = ctx.provided.get('zhibanConsoleAudit') as
    | { append(input: unknown): void }
    | undefined;
  assert.ok(sink);
  assert.equal(typeof sink!.append, 'function');

  sink!.append({
    tenantId: 'tn_test',
    actor: { accountId: 'acc_agent_actor', displayName: '林主管', role: 'admin' },
    action: 'console_agent.tool',
    targetType: 'console_agent_tool',
    targetId: 'console_search_patients',
    detail: { tool: 'console_search_patients', outcome: 'ok', targetTail: 'pat_1' },
  });

  const listed = await call('GET', '/zhiban/api/audit?action=console_agent.tool', {
    cookie: admin.cookie,
  });
  assert.equal(listed.status, 200);
  const body = listed.json() as {
    total: number;
    items: Array<{
      actorId: string;
      actorName: string;
      action: string;
      targetType: string;
      targetId: string;
      result: string;
      detail: Record<string, unknown>;
    }>;
  };
  assert.equal(body.total, 1);
  assert.equal(body.items[0]!.actorId, 'acc_agent_actor');
  assert.equal(body.items[0]!.actorName, '林主管');
  assert.equal(body.items[0]!.action, 'console_agent.tool');
  assert.equal(body.items[0]!.targetType, 'console_agent_tool');
  assert.equal(body.items[0]!.targetId, 'console_search_patients');
  assert.equal(body.items[0]!.result, 'success');
  assert.deepEqual(body.items[0]!.detail, {
    tool: 'console_search_patients',
    outcome: 'ok',
    targetTail: 'pat_1',
  });

  const good = {
    tenantId: 'tn_test',
    actor: { accountId: 'acc_agent_actor', displayName: '林主管', role: 'admin' },
    action: 'console_agent.action',
    targetType: 'console_agent_action',
    targetId: 'act_1',
  };
  assert.throws(
    () => sink!.append({ ...good, tenantId: 'tn_other' }),
    /TENANT_MISMATCH/,
  );
  assert.throws(
    () => sink!.append({ ...good, action: 'patient.delete' }),
    /INVALID_ACTION/,
  );
  assert.throws(
    () => sink!.append({ ...good, actor: { accountId: '', displayName: 'x', role: 'admin' } }),
    /INVALID_ACTOR/,
  );
  assert.throws(
    () => sink!.append({ ...good, targetType: '' }),
    /INVALID_TARGET/,
  );
  const after = await call('GET', '/zhiban/api/audit?action=console_agent.action', {
    cookie: admin.cookie,
  });
  assert.equal((after.json() as { total: number }).total, 0);
});
