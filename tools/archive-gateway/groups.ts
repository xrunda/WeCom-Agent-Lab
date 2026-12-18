/**
 * 客户群目录（客户联系 API），给存档网关补上「群」这一层。
 *
 * 会话存档只有消息流：没有消息的群不会出现，消息里也只有 roomid、没有群名。
 * 所以「每天新增了哪些群」必须问客户联系 API：
 *
 *   gettoken → externalcontact/groupchat/list（分页，只有 chat_id/status）
 *            → externalcontact/groupchat/get?need_name=1（群名/群主/创建时间/成员）
 *
 * 网关每 5 分钟扫一次列表，把「第一次看到这个群的时间」落盘（firstSeenAt）；
 * 群详情按需拉取（10 分钟缓存），给真实的 create_time（秒）。
 *
 * 注意：
 * - 群名、成员昵称是个人信息：不写日志，只返回给带 token 的调用方。
 * - 列表接口按应用「可调用范围」返回；需要在企微后台把相关成员加进范围。
 * - 凭据是客户联系 Secret（不是存档 Secret），来自 WECOM_CORPID / WECOM_CONTACT_SECRET。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { GatewayError } from './errors.ts';

const API_BASE = 'https://qyapi.weixin.qq.com/cgi-bin';
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const DETAIL_TTL_MS = 10 * 60_000;
const DEFAULT_SCAN_INTERVAL_MS = 5 * 60_000;
const CHAT_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

export interface GroupEntry {
  chatId: string;
  status?: number;
  /** 网关第一次在列表里看到这个群的时间（毫秒）；不是企微创建时间 */
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface GroupSnapshot {
  /** 最近一次成功扫描的时间；从未成功时为 0 */
  scannedAt: number;
  count: number;
  groups: GroupEntry[];
}

export interface GroupMember {
  userId: string;
  /** 成员昵称；外部成员优先用 group_nickname */
  name?: string;
  isExternal: boolean;
  /** 入群时间（毫秒） */
  joinedAt?: number;
  joinScene?: number;
}

export interface GroupDetail {
  chatId: string;
  name?: string;
  owner?: string;
  /** 企微返回的 create_time（秒 → 毫秒）；接口没给时缺省 */
  createdAt?: number;
  firstSeenAt?: number;
  members: GroupMember[];
  fetchedAt: number;
}

/** 网关路由只需要这三样；测试可注入假实现 */
export interface GroupCatalogPort {
  readonly enabled: boolean;
  snapshot(since?: number): GroupSnapshot;
  detail(chatId: string): Promise<GroupDetail>;
}

export interface GroupCatalogOptions {
  corpId?: string;
  contactSecret?: string;
  /** firstSeenAt 落盘文件；目录不存在会自动创建 */
  statePath: string;
  scanIntervalMs?: number;
  /** 单次 HTTP 超时，默认 8 秒 */
  timeoutMs?: number;
  /** 只列这些群主（企微 userid）名下的客户群；空表示不按群主过滤 */
  ownerUserIds?: string[];
  logger?: (line: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 测试注入：返回本轮的列表页；缺省时走真实 HTTP */
  listPage?: (cursor: string) => Promise<GroupListResponse>;
  /** 测试注入：返回群详情；缺省时走真实 HTTP */
  getDetail?: (chatId: string) => Promise<GroupGetResponse>;
}

interface CatalogState {
  version: 1;
  scannedAt: number;
  groups: Record<string, GroupEntry>;
}

interface GroupListResponse {
  errcode?: number;
  errmsg?: string;
  group_chat_list?: Array<{ chat_id?: string; status?: number }>;
  next_cursor?: string;
}

interface GroupGetResponse {
  errcode?: number;
  errmsg?: string;
  group_chat?: {
    chat_id?: string;
    name?: string;
    owner?: string;
    create_time?: number;
    member_list?: Array<{
      userid?: string;
      type?: number;
      name?: string;
      group_nickname?: string;
      join_time?: number;
      join_scene?: number;
    }>;
  };
}

interface TokenResponse {
  errcode?: number;
  errmsg?: string;
  access_token?: string;
  expires_in?: number;
}

export class GroupCatalog {
  readonly enabled: boolean;

  private readonly corpId?: string;
  private readonly contactSecret?: string;
  private readonly statePath: string;
  private readonly scanIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly ownerUserIds: string[];
  private readonly logger: (line: string) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly listPageHook?: (cursor: string) => Promise<GroupListResponse>;
  private readonly getDetailHook?: (chatId: string) => Promise<GroupGetResponse>;

  private state: CatalogState = { version: 1, scannedAt: 0, groups: {} };
  private token?: { value: string; expiresAt: number };
  private timer?: ReturnType<typeof setInterval>;
  private readonly detailCache = new Map<string, { value: GroupDetail; expiresAt: number }>();
  private scanning = false;

  constructor(options: GroupCatalogOptions) {
    this.corpId = options.corpId?.trim() || undefined;
    this.contactSecret = options.contactSecret?.trim() || undefined;
    this.statePath = options.statePath;
    this.scanIntervalMs = Math.max(60_000, options.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS);
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.ownerUserIds = (options.ownerUserIds ?? []).map((id) => id.trim()).filter((id) => id !== '');
    this.logger = options.logger ?? (() => {});
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.listPageHook = options.listPage;
    this.getDetailHook = options.getDetail;
    this.enabled = this.corpId !== undefined && this.contactSecret !== undefined;
  }

  /** 读盘 + 首轮扫描 + 定时器；凭据缺失时什么都不做 */
  async start(): Promise<void> {
    if (!this.enabled) {
      this.logger('客户群目录未启用：缺少 WECOM_CORPID / WECOM_CONTACT_SECRET');
      return;
    }
    await this.load();
    await this.refresh().catch((error: unknown) => {
      this.logger(`客户群首轮扫描失败：${describeError(error)}`);
    });
    this.timer = setInterval(() => {
      void this.refresh().catch((error: unknown) => {
        this.logger(`客户群扫描失败：${describeError(error)}`);
      });
    }, this.scanIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 扫描一遍列表并落盘；失败保留上一次快照 */
  async refresh(): Promise<{ listed: number; added: number }> {
    if (!this.enabled) return { listed: 0, added: 0 };
    if (this.scanning) return { listed: 0, added: 0 };
    this.scanning = true;
    try {
      const now = this.now();
      const seen = new Set<string>();
      let cursor = '';
      let listed = 0;
      let added = 0;
      let pages = 0;

      for (; pages < MAX_PAGES; pages += 1) {
        const data = this.listPageHook
          ? await this.listPageHook(cursor)
          : await this.postApi<GroupListResponse>('/externalcontact/groupchat/list', {
              limit: PAGE_LIMIT,
              cursor,
              ...(this.ownerUserIds.length > 0
                ? { owner_filter: { userid_list: this.ownerUserIds } }
                : {}),
            });

        if (data.errcode !== undefined && data.errcode !== 0) {
          this.logger(`客户群列表失败 errcode=${data.errcode}`);
          // 第一页就失败：保留旧快照，不更新 scannedAt
          if (pages === 0) return { listed: 0, added: 0 };
          break;
        }

        for (const item of data.group_chat_list ?? []) {
          const chatId = item.chat_id?.trim();
          if (chatId === undefined || chatId === '' || seen.has(chatId)) continue;
          // 防御脏数据：chat_id 只允许常见字符
          if (!CHAT_ID_PATTERN.test(chatId)) continue;
          seen.add(chatId);
          listed += 1;
          const prev = this.state.groups[chatId];
          if (prev === undefined) {
            this.state.groups[chatId] = {
              chatId,
              status: item.status,
              firstSeenAt: now,
              lastSeenAt: now,
            };
            added += 1;
          } else {
            prev.status = item.status;
            prev.lastSeenAt = now;
          }
        }

        cursor = (data.next_cursor ?? '').trim();
        if (cursor === '') break;
      }

      this.state.scannedAt = now;
      await this.save();
      this.logger(`客户群扫描完成：列表 ${listed} 个，新增 ${added} 个`);
      return { listed, added };
    } finally {
      this.scanning = false;
    }
  }

  /** 群列表；since 按 firstSeenAt 过滤（毫秒） */
  snapshot(since?: number): GroupSnapshot {
    const groups = Object.values(this.state.groups)
      .filter((entry) => since === undefined || entry.firstSeenAt >= since)
      .sort((a, b) => b.firstSeenAt - a.firstSeenAt);
    return { scannedAt: this.state.scannedAt, count: groups.length, groups };
  }

  has(chatId: string): boolean {
    return this.state.groups[chatId] !== undefined;
  }

  /** 群详情：群名/群主/真实创建时间/成员；10 分钟缓存 */
  async detail(chatId: string): Promise<GroupDetail> {
    if (!this.enabled) throw new GatewayError(503, 'GROUP_API_DISABLED');
    if (!CHAT_ID_PATTERN.test(chatId)) throw new GatewayError(400, 'BAD_CHAT_ID');

    const cached = this.detailCache.get(chatId);
    const now = this.now();
    if (cached !== undefined && now < cached.expiresAt) return cached.value;

    const data = this.getDetailHook
      ? await this.getDetailHook(chatId)
      : await this.postApi<GroupGetResponse>('/externalcontact/groupchat/get', {
          chat_id: chatId,
          need_name: 1,
        });

    if (data.errcode !== undefined && data.errcode !== 0) {
      this.logger(`客户群详情失败 errcode=${data.errcode}`);
      throw new GatewayError(502, 'GROUP_API_ERROR');
    }

    const group = data.group_chat ?? {};
    const value: GroupDetail = {
      chatId,
      name: group.name?.trim() || undefined,
      owner: group.owner?.trim() || undefined,
      createdAt:
        typeof group.create_time === 'number' && group.create_time > 0
          ? group.create_time * 1000
          : undefined,
      firstSeenAt: this.state.groups[chatId]?.firstSeenAt,
      members: (group.member_list ?? []).flatMap((member) => {
        const userId = member.userid?.trim();
        if (userId === undefined || userId === '') return [];
        const isExternal = member.type === 2;
        const name = (isExternal ? member.group_nickname : member.name)?.trim();
        return [
          {
            userId,
            name: name === '' ? undefined : name,
            isExternal,
            joinedAt:
              typeof member.join_time === 'number' && member.join_time > 0
                ? member.join_time * 1000
                : undefined,
            joinScene: member.join_scene,
          },
        ];
      }),
      fetchedAt: now,
    };

    this.detailCache.set(chatId, { value, expiresAt: now + DETAIL_TTL_MS });
    return value;
  }

  private async load(): Promise<void> {
    try {
      const raw = await readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<CatalogState>;
      if (parsed.version !== 1 || typeof parsed.groups !== 'object' || parsed.groups === null) {
        return;
      }
      const groups: Record<string, GroupEntry> = {};
      for (const [chatId, entry] of Object.entries(parsed.groups)) {
        if (!CHAT_ID_PATTERN.test(chatId)) continue;
        if (
          typeof entry !== 'object' ||
          entry === null ||
          typeof entry.firstSeenAt !== 'number' ||
          typeof entry.lastSeenAt !== 'number'
        ) {
          continue;
        }
        groups[chatId] = {
          chatId,
          status: typeof entry.status === 'number' ? entry.status : undefined,
          firstSeenAt: entry.firstSeenAt,
          lastSeenAt: entry.lastSeenAt,
        };
      }
      this.state = {
        version: 1,
        scannedAt: typeof parsed.scannedAt === 'number' ? parsed.scannedAt : 0,
        groups,
      };
    } catch {
      // 文件不存在或损坏：按空目录重建，不影响存档接口
    }
  }

  private async save(): Promise<void> {
    const dir = dirname(this.statePath);
    await mkdir(dir, { recursive: true, mode: 0o750 });
    const tmp = `${this.statePath}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state), { mode: 0o600 });
    await rename(tmp, this.statePath);
  }

  private async accessToken(): Promise<string> {
    const now = this.now();
    if (this.token !== undefined && now < this.token.expiresAt) return this.token.value;
    if (this.corpId === undefined || this.contactSecret === undefined) {
      throw new GatewayError(503, 'GROUP_API_DISABLED');
    }

    const url =
      `${API_BASE}/gettoken?corpid=${encodeURIComponent(this.corpId)}` +
      `&corpsecret=${encodeURIComponent(this.contactSecret)}`;
    const data = await this.getJson<TokenResponse>(url, { method: 'GET' });
    if (data.access_token === undefined || data.access_token === '') {
      this.logger(`客户群 token 获取失败 errcode=${data.errcode ?? 'unknown'}`);
      throw new GatewayError(502, 'GROUP_TOKEN_FAILED');
    }
    const ttl = Math.max(60, (data.expires_in ?? 7200) - 300) * 1000;
    this.token = { value: data.access_token, expiresAt: now + ttl };
    return data.access_token;
  }

  /** 调需要 token 的接口；token 失效（40014/42001）自动换一次 */
  private async postApi<T>(path: string, body: unknown): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.accessToken();
      const url = `${API_BASE}${path}?access_token=${encodeURIComponent(token)}`;
      const data = await this.getJson<T & { errcode?: number }>(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if ((data.errcode === 40014 || data.errcode === 42001) && attempt === 0) {
        this.token = undefined;
        continue;
      }
      return data;
    }
    throw new GatewayError(502, 'GROUP_TOKEN_FAILED');
  }

  private async getJson<T>(url: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new GatewayError(502, 'GROUP_API_UNREACHABLE');
    }
    if (!res.ok) throw new GatewayError(502, 'GROUP_API_UNREACHABLE');
    try {
      return (await res.json()) as T;
    } catch {
      throw new GatewayError(502, 'GROUP_API_BAD_OUTPUT');
    }
  }
}

function describeError(error: unknown): string {
  if (error instanceof GatewayError) return error.code;
  if (error instanceof Error) return error.name;
  return 'UNKNOWN';
}
