/**
 * 客户群昵称查询（客户联系 API）。
 *
 * 存档只带 roomid 与 userid，没有群名和成员昵称（F8）。这里用「客户联系」
 * Secret 调 externalcontact/groupchat/get?need_name=1，按 userid 取群昵称，
 * 供控制台显示「张女士」而不是「外部成员 …a1b2c3」。
 *
 * 约束：
 * - 只读，不改变草稿链路；任何失败（无凭据、90501 内部群、IP 未信任、超时）
 *   都返回 undefined，由调用方回退 id 尾号。
 * - 昵称是个人信息：不写日志、不进错误信息，只通过返回值交给患者域。
 * - Secret / Token 只在请求里出现，永远不打日志。
 */
import type { Clock } from '../../src/c2/ports.ts';
import { tailId } from '../../src/c2/redact.ts';

const TOKEN_URL = 'https://qyapi.weixin.qq.com/cgi-bin/gettoken';
const GROUPCHAT_URL = 'https://qyapi.weixin.qq.com/cgi-bin/externalcontact/groupchat/get';
const GROUPLIST_URL = 'https://qyapi.weixin.qq.com/cgi-bin/externalcontact/groupchat/list';
const EXTERNAL_LIST_URL = 'https://qyapi.weixin.qq.com/cgi-bin/externalcontact/list';
const EXTERNAL_GET_URL = 'https://qyapi.weixin.qq.com/cgi-bin/externalcontact/get';
const EXTERNAL_BATCH_URL = 'https://qyapi.weixin.qq.com/cgi-bin/externalcontact/batch/get_by_user';
/** 单页上限；客户群列表按 cursor 翻页，最多翻 10 页（1000 个群） */
const LIST_PAGE_SIZE = 100;
const LIST_MAX_PAGES = 10;
/** 外部联系人批量/详情接口分页上限 */
const EXTERNAL_PAGE_SIZE = 100;
const EXTERNAL_MAX_PAGES = 20;
const EXTERNAL_DETAIL_CONCURRENCY = 4;
/** token 失效错误码：清掉缓存 token，下次请求重新获取 */
const TOKEN_ERRCODES = new Set([40014, 42001, 41001, 42009]);
/** 权限/可见范围类错误码：重试无意义，直接按不可用处理 */
const PRIVILEGE_ERRCODES = new Set([48002, 60011, 60111]);

const DEFAULT_TTL_MS = 10 * 60_000;
/** 90501 内部群、IP 未信任等失败同样缓存，避免每轮轮询都打接口 */
const DEFAULT_FAILURE_TTL_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 8_000;
/** access_token 提前 5 分钟过期，避免边界上拿到刚失效的 token */
const TOKEN_MARGIN_MS = 5 * 60_000;
const CACHE_PRUNE_THRESHOLD = 500;

/** 与 WeCom 接口只依赖这几个字段，方便测试注入假响应 */
export interface GroupChatResponse {
  errcode?: number;
  errmsg?: string;
  group_chat?: {
    name?: string;
    member_list?: Array<{ userid?: string; type?: number; name?: string }>;
  };
}

export interface TokenResponse {
  errcode?: number;
  errmsg?: string;
  access_token?: string;
  expires_in?: number;
}

/** 客户群列表只返回定位信息，群名/成员要走 groupchat/get */
export interface CustomerGroupSummary {
  /** 客户联系 API 的 chat_id；演示环境里与存档 roomid 相同 */
  chatId: string;
  owner?: string;
  status?: number;
  createTime?: number;
}

export interface GroupListResponse {
  errcode?: number;
  errmsg?: string;
  group_chat_list?: Array<{
    chat_id?: string;
    owner?: string;
    status?: number;
    create_time?: number;
  }>;
  next_cursor?: string;
}

/** 客户联系 API：成员名下的外部联系人（个人微信客户）视图 */
export interface ExternalContactItem {
  externalUserId: string;
  /** 客户自己的微信昵称 */
  name?: string;
  /** 我们给这个客户设的备注 */
  remark?: string;
  avatar?: string;
  addedAt?: number;
}

export type ExternalContactsResult =
  | { ok: true; items: ExternalContactItem[] }
  | { ok: false; reason: 'NOT_CONFIGURED' | 'FORBIDDEN' | 'API_ERROR' };

interface ExternalListResponse {
  errcode?: number;
  errmsg?: string;
  external_userid?: string[];
}

interface ExternalSingleGetResponse {
  errcode?: number;
  errmsg?: string;
  external_contact?: { external_userid?: string; name?: string; avatar?: string };
  follow_user?: Array<{ userid?: string; remark?: string; createtime?: number }>;
}

interface ExternalBatchGetResponse {
  errcode?: number;
  errmsg?: string;
  external_contact_list?: Array<{
    external_contact?: { external_userid?: string; name?: string; avatar?: string };
    follow_info?: { userid?: string; remark?: string; createtime?: number };
  }>;
  next_cursor?: string;
}

/** groupchat/get 的成员；type=2 是外部联系人，其余按企业成员处理 */
export interface RoomMemberInfo {
  userId: string;
  name?: string;
  isExternal: boolean;
}

export interface GroupInfoClientOptions {
  corpId?: string;
  contactSecret?: string;
  clock: Clock;
  logger?: (line: string) => void;
  /** 昵称缓存时长，默认 10 分钟 */
  ttlMs?: number;
  /** 失败负缓存时长，默认 10 分钟 */
  failureTtlMs?: number;
  /** 单次 HTTP 超时，默认 8 秒 */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** 同一次 groupchat/get 返回的群名与成员昵称；群名可能为空 */
export interface RoomInfo {
  name?: string;
  names: Map<string, string>;
  /** 群成员及内外部分类；发现任务用来预填候选群成员 */
  members?: RoomMemberInfo[];
}

export class GroupInfoClient {
  readonly enabled: boolean;

  private readonly corpId?: string;
  private readonly contactSecret?: string;
  private readonly clock: Clock;
  private readonly logger?: (line: string) => void;
  private readonly ttlMs: number;
  private readonly failureTtlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  private token?: { value: string; expiresAt: number };
  private pendingToken?: Promise<string | undefined>;
  /** 凭据错误或网络故障时暂停取 token，避免每轮轮询都打接口 */
  private tokenFailureUntil = 0;
  /** 列表接口失败后暂时不再调用，避免每次发现扫描都刷日志 */
  private listFailureUntil = 0;
  private readonly roomCache = new Map<string, RoomInfo & { expiresAt: number }>();
  private readonly failureCache = new Map<string, number>();
  private readonly contactCache = new Map<
    string,
    { items: ExternalContactItem[]; expiresAt: number }
  >();
  private readonly contactFailureCache = new Map<
    string,
    { until: number; reason: 'API_ERROR' | 'FORBIDDEN' }
  >();

  constructor(options: GroupInfoClientOptions) {
    this.corpId = options.corpId;
    this.contactSecret = options.contactSecret;
    this.clock = options.clock;
    this.logger = options.logger;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.failureTtlMs = options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.enabled = Boolean(this.corpId && this.contactSecret);
  }

  /**
   * 返回 roomId 内 userid → 群昵称。
   * 无凭据、内部群、权限不足或网络失败都返回 undefined（调用方回退 id 尾号）。
   */
  async memberNames(roomId: string): Promise<Map<string, string> | undefined> {
    return (await this.roomInfo(roomId))?.names;
  }

  /**
   * 返回群名与成员昵称（同一次 groupchat/get，天然同步群名）。
   * 失败返回 undefined；群名没设置时为 undefined，不覆盖已有名称。
   */
  async roomInfo(roomId: string): Promise<RoomInfo | undefined> {
    if (!this.enabled) return undefined;

    const now = this.clock.now();
    const cached = this.roomCache.get(roomId);
    if (cached) {
      if (cached.expiresAt > now) return cached;
      this.roomCache.delete(roomId);
    }
    const retryAt = this.failureCache.get(roomId);
    if (retryAt !== undefined) {
      if (retryAt > now) return undefined;
      this.failureCache.delete(roomId);
    }

    try {
      const token = await this.accessToken();
      if (!token) return undefined;

      const data = await this.postGroupChat(token, roomId);
      if (data.errcode !== undefined && data.errcode !== 0) {
        this.recordFailure(roomId, data.errcode, now);
        return undefined;
      }
      if (data.errcode === 0 || data.group_chat) {
        // 群名与昵称都不落日志
        const names = new Map<string, string>();
        const members: RoomMemberInfo[] = [];
        for (const member of data.group_chat?.member_list ?? []) {
          if (!member.userid) continue;
          members.push({
            userId: member.userid,
            name: member.name,
            // 企微客户群成员 type=2 为外部联系人
            isExternal: member.type === 2,
          });
          if (member.name) names.set(member.userid, member.name);
        }
        const name = data.group_chat?.name?.trim() || undefined;
        const info: RoomInfo = { name, names, members };
        this.roomCache.set(roomId, { ...info, expiresAt: now + this.ttlMs });
        this.failureCache.delete(roomId);
        this.prune(now);
        return info;
      }
      this.recordFailure(roomId, data.errcode, now);
      return undefined;
    } catch (error) {
      this.recordFailure(roomId, undefined, now);
      this.log(
        `群昵称查询异常 room=${tailId(roomId)}：${error instanceof Error ? error.name : 'UNKNOWN'}`,
      );
      return undefined;
    }
  }

  /**
   * 列出企业创建的客户群（externalcontact/groupchat/list）。
   * 只返回定位信息，不含群名/昵称；失败返回 undefined，发现任务静默跳过本轮。
   *
   * `ownerUserIds` 非空时通过请求体 `owner_filter.userid_list` 交给企微过滤。
   * 不能拿到结果后按 `owner` 过滤：企微列表响应只返回 `chat_id` / `status`，
   * 没有群主字段（2026-11-11 真机确认），客户端过滤会把所有群都丢掉。
   */
  async listCustomerGroups(
    ownerUserIds: string[] = [],
  ): Promise<CustomerGroupSummary[] | undefined> {
    if (!this.enabled) return undefined;
    const now = this.clock.now();
    if (now < this.listFailureUntil) return undefined;

    const owners = ownerUserIds
      .map((owner) => owner.trim())
      .filter((owner) => owner !== '');

    try {
      const token = await this.accessToken();
      if (!token) return undefined;

      const seen = new Map<string, CustomerGroupSummary>();
      let cursor = '';
      for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
        const data = await this.postGroupList(token, cursor, owners);
        if (data.errcode !== undefined && data.errcode !== 0) {
          this.listFailureUntil = now + this.failureTtlMs;
          // 只打 errcode；chat_id 与群名不进日志
          this.log(`客户群列表查询失败 errcode=${data.errcode}`);
          return seen.size > 0 ? [...seen.values()] : undefined;
        }
        for (const item of data.group_chat_list ?? []) {
          const chatId = item.chat_id?.trim();
          if (!chatId || seen.has(chatId)) continue;
          seen.set(chatId, {
            chatId,
            owner: item.owner,
            status: item.status,
            createTime: item.create_time,
          });
        }
        const next = data.next_cursor?.trim();
        if (!next || next === cursor) break;
        cursor = next;
      }
      this.listFailureUntil = 0;
      return [...seen.values()];
    } catch (error) {
      this.listFailureUntil = now + this.failureTtlMs;
      this.log(
        `客户群列表查询异常：${error instanceof Error ? error.name : 'UNKNOWN'}`,
      );
      return undefined;
    }
  }

  /**
   * 成员名下的外部联系人（个人微信客户）列表，用于控制台「微信客户」页。
   * 只读；任何失败返回 `{ ok:false, reason }`，不抛错、不把昵称/备注写日志。
   * 结果按 userid 短时缓存，失败也做负缓存，避免页面反复刷新打接口。
   */
  async listExternalContacts(userId: string): Promise<ExternalContactsResult> {
    const trimmed = userId.trim();
    if (!this.enabled || trimmed === '') return { ok: false, reason: 'NOT_CONFIGURED' };
    const now = this.clock.now();
    const cached = this.contactCache.get(trimmed);
    if (cached && cached.expiresAt > now) return { ok: true, items: cached.items };
    const failed = this.contactFailureCache.get(trimmed);
    if (failed && failed.until > now) return { ok: false, reason: failed.reason };

    try {
      const token = await this.accessToken();
      if (!token) return this.failContacts(trimmed, now, 'API_ERROR');

      // 优先走「批量获取客户详情」；不可用时回退 list + get 逐个补齐
      const batch = await this.fetchExternalContactsBatch(token, trimmed);
      if ('items' in batch) {
        this.contactCache.set(trimmed, { items: batch.items, expiresAt: now + this.ttlMs });
        this.contactFailureCache.delete(trimmed);
        return { ok: true, items: batch.items };
      }
      if (batch.errcode !== undefined) {
        if (PRIVILEGE_ERRCODES.has(batch.errcode)) {
          return this.failContacts(trimmed, now, 'FORBIDDEN');
        }
        if (TOKEN_ERRCODES.has(batch.errcode)) {
          return this.failContacts(trimmed, now, 'API_ERROR');
        }
      }

      const listed = await this.fetchExternalIds(token, trimmed);
      if (!('ids' in listed)) {
        const reason =
          listed.errcode !== undefined && PRIVILEGE_ERRCODES.has(listed.errcode)
            ? 'FORBIDDEN'
            : 'API_ERROR';
        return this.failContacts(trimmed, now, reason);
      }
      const items = await this.fetchExternalDetails(token, trimmed, listed.ids);
      this.contactCache.set(trimmed, { items, expiresAt: now + this.ttlMs });
      this.contactFailureCache.delete(trimmed);
      return { ok: true, items };
    } catch (error) {
      this.log(
        `微信客户列表查询异常 user=${tailId(trimmed)}：` +
          `${error instanceof Error ? error.name : 'UNKNOWN'}`,
      );
      return this.failContacts(trimmed, now, 'API_ERROR');
    }
  }

  private failContacts(
    userId: string,
    now: number,
    reason: 'API_ERROR' | 'FORBIDDEN',
  ): ExternalContactsResult {
    this.contactFailureCache.set(userId, { until: now + this.failureTtlMs, reason });
    this.log(`微信客户列表不可用 user=${tailId(userId)} reason=${reason}`);
    return { ok: false, reason };
  }

  private normalizeContact(
    externalUserId: string,
    contact?: { name?: string; avatar?: string },
    follow?: { remark?: string; createtime?: number },
  ): ExternalContactItem {
    const name = contact?.name?.trim();
    const remark = follow?.remark?.trim();
    const avatar = contact?.avatar?.trim();
    const addedAt =
      typeof follow?.createtime === 'number' && follow.createtime > 0
        ? follow.createtime * 1000
        : undefined;
    return {
      externalUserId,
      ...(name ? { name } : {}),
      ...(remark ? { remark } : {}),
      ...(avatar ? { avatar } : {}),
      ...(addedAt ? { addedAt } : {}),
    };
  }

  private async fetchExternalContactsBatch(
    token: string,
    userId: string,
  ): Promise<{ items: ExternalContactItem[] } | { errcode?: number }> {
    const seen = new Map<string, ExternalContactItem>();
    let cursor = '';
    for (let page = 0; page < EXTERNAL_MAX_PAGES; page += 1) {
      const body: Record<string, unknown> = {
        userid_list: [userId],
        limit: EXTERNAL_PAGE_SIZE,
      };
      if (cursor !== '') body.cursor = cursor;
      const res = await this.fetchImpl(
        `${EXTERNAL_BATCH_URL}?access_token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
      const data = (await res.json()) as ExternalBatchGetResponse;
      const code = data.errcode ?? 0;
      if (code !== 0) {
        if (TOKEN_ERRCODES.has(code)) this.token = undefined;
        return { errcode: code };
      }
      for (const row of data.external_contact_list ?? []) {
        const id = row.external_contact?.external_userid?.trim();
        if (!id || seen.has(id)) continue;
        seen.set(id, this.normalizeContact(id, row.external_contact, row.follow_info));
      }
      const next = data.next_cursor?.trim();
      if (!next || next === cursor) break;
      cursor = next;
    }
    return { items: [...seen.values()] };
  }

  private async fetchExternalIds(
    token: string,
    userId: string,
  ): Promise<{ ids: string[] } | { errcode?: number }> {
    const url = new URL(EXTERNAL_LIST_URL);
    url.searchParams.set('access_token', token);
    url.searchParams.set('userid', userId);
    const res = await this.fetchImpl(url.toString(), {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const data = (await res.json()) as ExternalListResponse;
    const code = data.errcode ?? 0;
    if (code !== 0) {
      if (TOKEN_ERRCODES.has(code)) this.token = undefined;
      return { errcode: code };
    }
    const ids = [
      ...new Set(
        (data.external_userid ?? [])
          .map((item) => item.trim())
          .filter((item) => item !== ''),
      ),
    ];
    return { ids };
  }

  private async fetchExternalDetails(
    token: string,
    userId: string,
    ids: string[],
  ): Promise<ExternalContactItem[]> {
    const items: ExternalContactItem[] = [];
    for (let index = 0; index < ids.length; index += EXTERNAL_DETAIL_CONCURRENCY) {
      const chunk = ids.slice(index, index + EXTERNAL_DETAIL_CONCURRENCY);
      const details = await Promise.all(
        chunk.map((externalUserId) => this.fetchExternalDetail(token, userId, externalUserId)),
      );
      items.push(...details);
    }
    return items;
  }

  private async fetchExternalDetail(
    token: string,
    userId: string,
    externalUserId: string,
  ): Promise<ExternalContactItem> {
    try {
      const url = new URL(EXTERNAL_GET_URL);
      url.searchParams.set('access_token', token);
      url.searchParams.set('external_userid', externalUserId);
      const res = await this.fetchImpl(url.toString(), {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const data = (await res.json()) as ExternalSingleGetResponse;
      const code = data.errcode ?? 0;
      if (code !== 0) {
        if (TOKEN_ERRCODES.has(code)) this.token = undefined;
        return { externalUserId };
      }
      const follow =
        data.follow_user?.find((item) => item.userid === userId) ?? data.follow_user?.[0];
      return this.normalizeContact(externalUserId, data.external_contact, follow);
    } catch {
      return { externalUserId };
    }
  }

  private async accessToken(): Promise<string | undefined> {
    const now = this.clock.now();
    if (this.token && this.token.expiresAt > now) return this.token.value;
    if (now < this.tokenFailureUntil) return undefined;
    if (!this.pendingToken) {
      this.pendingToken = this.fetchToken(now).finally(() => {
        this.pendingToken = undefined;
      });
    }
    return this.pendingToken;
  }

  private async fetchToken(now: number): Promise<string | undefined> {
    try {
      const url = new URL(TOKEN_URL);
      url.searchParams.set('corpid', this.corpId ?? '');
      url.searchParams.set('corpsecret', this.contactSecret ?? '');
      const res = await this.fetchImpl(url.toString(), {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const data = (await res.json()) as TokenResponse;
      if (!data.access_token) {
        // 只打 errcode，不回显 errmsg 与请求
        this.tokenFailureUntil = now + this.failureTtlMs;
        this.log(`群昵称查询未启用：access_token 获取失败 errcode=${data.errcode ?? 'unknown'}`);
        return undefined;
      }
      const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 7200;
      const ttl = Math.max(60_000, expiresIn * 1000 - TOKEN_MARGIN_MS);
      this.token = { value: data.access_token, expiresAt: now + ttl };
      this.tokenFailureUntil = 0;
      return data.access_token;
    } catch (error) {
      this.tokenFailureUntil = now + this.failureTtlMs;
      this.log(
        `群昵称查询未启用：access_token 请求异常 ${error instanceof Error ? error.name : 'UNKNOWN'}`,
      );
      return undefined;
    }
  }

  private async postGroupChat(token: string, roomId: string): Promise<GroupChatResponse> {
    const res = await this.fetchImpl(
      `${GROUPCHAT_URL}?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: roomId, need_name: 1 }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    const data = (await res.json()) as GroupChatResponse;
    // token 失效时下轮重新获取，不在这里递归重试，避免放大故障
    if (data.errcode === 40014 || data.errcode === 42001) this.token = undefined;
    return data;
  }

  private async postGroupList(
    token: string,
    cursor: string,
    ownerUserIds: string[],
  ): Promise<GroupListResponse> {
    const body: Record<string, unknown> = { status_filter: 0, limit: LIST_PAGE_SIZE };
    if (ownerUserIds.length > 0) body.owner_filter = { userid_list: ownerUserIds };
    if (cursor !== '') body.cursor = cursor;
    const res = await this.fetchImpl(
      `${GROUPLIST_URL}?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    const data = (await res.json()) as GroupListResponse;
    if (data.errcode === 40014 || data.errcode === 42001) this.token = undefined;
    return data;
  }

  private recordFailure(roomId: string, errcode: number | undefined, now: number): void {
    this.failureCache.set(roomId, now + this.failureTtlMs);
    this.log(`群昵称查询失败 room=${tailId(roomId)} errcode=${errcode ?? 'unknown'}`);
  }

  private log(line: string): void {
    this.logger?.(line);
  }

  /** 长跑进程里清掉过期项，避免缓存无限增长 */
  private prune(now: number): void {
    if (this.roomCache.size <= CACHE_PRUNE_THRESHOLD) return;
    for (const [roomId, entry] of this.roomCache) {
      if (entry.expiresAt <= now) this.roomCache.delete(roomId);
    }
    for (const [roomId, retryAt] of this.failureCache) {
      if (retryAt <= now) this.failureCache.delete(roomId);
    }
  }
}
