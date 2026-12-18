/**
 * 会话存档内网网关（只读）。
 *
 * 给同一企业的其他项目提供一个 HTTP 入口读取会话存档：
 * 私钥与 Secret 只留在本机，消费方拿不到任何企微凭据。
 *
 *   GET /health
 *   GET /messages?seq=<游标>&limit=<1..1000>
 *   GET /media?sdkfileid=<id>
 *
 * 设计口径：
 * - **无状态**：每个消费方自己带 seq 游标，语义与官方 GetChatData 一致；
 *   网关不落库、不缓存、不做业务过滤（返回存档里有什么就是什么）。
 * - **串行调用**：archive_dump 每次都会 NewSdk，网关用一条队列串起来，
 *   避免多个消费方同时拉取时把子进程堆起来。
 * - **只监听 127.0.0.1**：跨机访问走 SSH 隧道 / 内网 / Tailscale，不要直接暴露公网。
 * - **日志不含正文**：只记 seq、条数、耗时、sdkfileid 尾号。
 *
 * 启动（环境变量见 docs/archive-gateway.md）：
 *   ARCHIVE_BIN=/opt/zhiban/bin/archive_dump.sh \
 *   ARCHIVE_KEY=/etc/zhiban/archive/private_key.pem \
 *   ARCHIVE_CONFIG=/etc/zhiban/archive/config.txt \
 *   GATEWAY_TOKEN=... node tools/archive-gateway/server.ts
 */
import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { GatewayError } from './errors.ts';
import { GroupCatalog, type GroupCatalogPort } from './groups.ts';
import { openApiJson } from './openapi.ts';

export { GatewayError } from './errors.ts';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3090;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_LIMIT = 100;
const DEFAULT_MAX_LIMIT = 1000;
const DEFAULT_MAX_MEDIA_BYTES = 100 * 1024 * 1024;
/** 单批 1000 条明文可能超过 execFile 默认 1MB 上限 */
const STDOUT_MAX_BYTES = 64 * 1024 * 1024;
const SDKFILEID_MAX_LENGTH = 4096;

export interface GatewayConfig {
  /** archive_dump 可执行文件或包装脚本 */
  binaryPath: string;
  /** 存档 RSA 私钥（PEM） */
  privateKeyPath: string;
  /** corpid + Secret 两行配置 */
  configPath: string;
  /** Bearer token；为空时拒绝启动 */
  token: string;
  host?: string;
  port?: number;
  timeoutMs?: number;
  maxLimit?: number;
  maxMediaBytes?: number;
  logger?: (line: string) => void;
  /** 测试注入：返回 archive_dump 的 stdout（参数不含 binaryPath） */
  run?: (args: string[]) => Promise<string>;
  /** 客户群目录；缺省时 /groups 返回 503 */
  groups?: GroupCatalogPort;
  /** 由 main 构造 GroupCatalog 的凭据与落盘位置 */
  group?: {
    corpId: string;
    contactSecret: string;
    statePath: string;
    scanIntervalMs?: number;
    ownerUserIds?: string[];
  };
}

interface DumpOutput {
  nextSeq: number;
  count?: number;
  messages: unknown[];
}

interface MediaChunk {
  data: string;
  isFinish: boolean;
  nextIndexbuf: string;
}

export function parseDumpOutput(stdout: string): DumpOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new GatewayError(502, 'ARCHIVE_BAD_OUTPUT');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new GatewayError(502, 'ARCHIVE_BAD_OUTPUT');
  }
  const out = parsed as Partial<DumpOutput>;
  if (typeof out.nextSeq !== 'number' || !Number.isFinite(out.nextSeq)) {
    throw new GatewayError(502, 'ARCHIVE_BAD_OUTPUT');
  }
  if (!Array.isArray(out.messages)) {
    throw new GatewayError(502, 'ARCHIVE_BAD_OUTPUT');
  }
  return { nextSeq: out.nextSeq, count: out.count, messages: out.messages };
}

export function parseMediaChunk(stdout: string): MediaChunk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new GatewayError(502, 'ARCHIVE_BAD_OUTPUT');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new GatewayError(502, 'ARCHIVE_BAD_OUTPUT');
  }
  const chunk = parsed as Partial<MediaChunk>;
  if (typeof chunk.data !== 'string' || typeof chunk.isFinish !== 'boolean') {
    throw new GatewayError(502, 'ARCHIVE_BAD_OUTPUT');
  }
  if (chunk.nextIndexbuf !== undefined && typeof chunk.nextIndexbuf !== 'string') {
    throw new GatewayError(502, 'ARCHIVE_BAD_OUTPUT');
  }
  return {
    data: chunk.data,
    isFinish: chunk.isFinish,
    nextIndexbuf: chunk.nextIndexbuf ?? '',
  };
}

function execDump(binaryPath: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      binaryPath,
      args,
      { timeout: timeoutMs, maxBuffer: STDOUT_MAX_BYTES, windowsHide: true },
      (error, stdout) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ETIMEDOUT') {
            reject(new GatewayError(504, 'ARCHIVE_TIMEOUT'));
            return;
          }
          reject(new GatewayError(502, 'ARCHIVE_EXEC_FAILED'));
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}

/** 一条全局队列：同一时刻只有一个 archive_dump 在跑 */
function createSerializer(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

function tokenMatches(header: string | undefined, token: string): boolean {
  if (header === undefined) return false;
  const match = /^Bearer (.+)$/.exec(header);
  if (match === null) return false;
  const provided = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  sendText(res, status, 'application/json', JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, contentType: string, text: string): void {
  res.writeHead(status, {
    'content-type': `${contentType}; charset=utf-8`,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** Agent 文档与源码同目录；部署时一起拷贝 */
const AGENT_DOC_URL = new URL('./agent-api.md', import.meta.url);
let agentDocCache: string | undefined;

async function readAgentDoc(): Promise<string> {
  if (agentDocCache !== undefined) return agentDocCache;
  agentDocCache = await readFile(AGENT_DOC_URL, 'utf8');
  return agentDocCache;
}

/** 相对路径：无论挂在域名根还是 /archive-gateway/ 前缀下都能打开 */
const INDEX_TEXT =
  'WeCom Archive Gateway\n' +
  'Docs: agent.md\n' +
  'Docs alias: llms.txt\n' +
  'OpenAPI: openapi.json\n' +
  'Health: health\n';

function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof GatewayError) {
    sendJson(res, error.status, { error: error.code });
    return;
  }
  sendJson(res, 500, { error: 'INTERNAL' });
}

function parseSafeInt(raw: string | null, min: number, max: number): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) return undefined;
  return value;
}

function writeChunk(res: ServerResponse, chunk: Buffer): Promise<void> {
  return new Promise((resolvePromise) => {
    if (res.write(chunk)) {
      resolvePromise();
      return;
    }
    res.once('drain', resolvePromise);
  });
}

export function createGatewayServer(config: GatewayConfig): Server {
  if (config.token.trim() === '') {
    throw new Error('GATEWAY_TOKEN 不能为空');
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxLimit = config.maxLimit ?? DEFAULT_MAX_LIMIT;
  const maxMediaBytes = config.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;
  const logger = config.logger ?? ((line: string) => console.log(line));
  const run = config.run ?? ((args: string[]) => execDump(config.binaryPath, args, timeoutMs));
  const serialize = createSerializer();
  const groups = config.groups;

  const handleMessages = async (res: ServerResponse, url: URL): Promise<void> => {
    const seq = parseSafeInt(url.searchParams.get('seq') ?? '0', 0, Number.MAX_SAFE_INTEGER);
    const limit = parseSafeInt(url.searchParams.get('limit') ?? String(DEFAULT_LIMIT), 1, maxLimit);
    if (seq === undefined) throw new GatewayError(400, 'BAD_SEQ');
    if (limit === undefined) throw new GatewayError(400, 'BAD_LIMIT');

    const started = Date.now();
    const stdout = await serialize(() =>
      run(['--json', String(seq), String(limit), config.privateKeyPath, config.configPath]),
    );
    const out = parseDumpOutput(stdout);
    logger(
      `messages seq=${seq} limit=${limit} count=${out.messages.length} nextSeq=${out.nextSeq} ` +
        `${Date.now() - started}ms`,
    );
    sendJson(res, 200, out);
  };

  const handleMedia = async (res: ServerResponse, url: URL): Promise<void> => {
    const sdkfileid = (url.searchParams.get('sdkfileid') ?? '').trim();
    if (sdkfileid === '' || sdkfileid.length > SDKFILEID_MAX_LENGTH) {
      throw new GatewayError(400, 'BAD_SDKFILEID');
    }

    const started = Date.now();
    let indexbuf = '';
    let total = 0;
    let chunks = 0;

    // 第一片先拿到再回 200：失败时还能返回结构化错误
    const first = parseMediaChunk(
      await serialize(() => run(['media', '--json', indexbuf, sdkfileid, config.configPath])),
    );

    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
    });

    let chunk = first;
    for (;;) {
      chunks += 1;
      const buffer = Buffer.from(chunk.data, 'base64');
      if (buffer.length > 0) {
        const room = maxMediaBytes - total;
        if (buffer.length > room) {
          if (room > 0) {
            await writeChunk(res, buffer.subarray(0, room));
            total += room;
          }
          logger(`media ${sdkfileid.slice(-8)} exceeded maxBytes=${maxMediaBytes} ${Date.now() - started}ms`);
          res.destroy();
          return;
        }
        await writeChunk(res, buffer);
        total += buffer.length;
      }

      if (chunk.isFinish) {
        logger(`media ${sdkfileid.slice(-8)} bytes=${total} chunks=${chunks} ${Date.now() - started}ms`);
        res.end();
        return;
      }
      if (chunk.nextIndexbuf === '' || chunk.nextIndexbuf === indexbuf) {
        logger(`media ${sdkfileid.slice(-8)} stalled at chunk=${chunks}`);
        res.destroy();
        return;
      }
      indexbuf = chunk.nextIndexbuf;
      chunk = parseMediaChunk(
        await serialize(() => run(['media', '--json', indexbuf, sdkfileid, config.configPath])),
      );
    }
  };

  const handleGroups = (res: ServerResponse, url: URL): void => {
    if (groups === undefined) throw new GatewayError(503, 'GROUP_API_DISABLED');
    const rawSince = url.searchParams.get('since');
    const since =
      rawSince === null ? undefined : parseSafeInt(rawSince, 0, Number.MAX_SAFE_INTEGER);
    if (rawSince !== null && since === undefined) throw new GatewayError(400, 'BAD_SINCE');
    const snapshot = groups.snapshot(since);
    logger(`groups since=${since ?? '-'} count=${snapshot.count} scannedAt=${snapshot.scannedAt}`);
    sendJson(res, 200, snapshot);
  };

  const handleGroupDetail = async (res: ServerResponse, url: URL): Promise<void> => {
    if (groups === undefined) throw new GatewayError(503, 'GROUP_API_DISABLED');
    let chatId: string;
    try {
      chatId = decodeURIComponent(url.pathname.slice('/groups/'.length));
    } catch {
      throw new GatewayError(400, 'BAD_CHAT_ID');
    }
    const detail = await groups.detail(chatId);
    logger(`group detail chat=${chatId.slice(-8)} members=${detail.members.length}`);
    sendJson(res, 200, detail);
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://gateway.invalid');

      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
        return;
      }

      // 文档与健康检查免鉴权：Agent 先读文档，再接服务
      if (url.pathname === '/agent.md' || url.pathname === '/llms.txt') {
        sendText(res, 200, 'text/markdown', await readAgentDoc());
        return;
      }
      if (url.pathname === '/openapi.json') {
        sendText(res, 200, 'application/json', openApiJson());
        return;
      }
      if (url.pathname === '/') {
        sendText(res, 200, 'text/plain', INDEX_TEXT);
        return;
      }
      if (url.pathname === '/health') {
        sendJson(res, 200, { ok: true, groups: groups?.enabled ?? false });
        return;
      }

      if (!tokenMatches(req.headers.authorization, config.token)) {
        sendJson(res, 401, { error: 'UNAUTHORIZED' });
        return;
      }

      if (url.pathname === '/messages') {
        await handleMessages(res, url);
        return;
      }
      if (url.pathname === '/media') {
        await handleMedia(res, url);
        return;
      }
      if (url.pathname === '/groups') {
        handleGroups(res, url);
        return;
      }
      if (url.pathname.startsWith('/groups/')) {
        await handleGroupDetail(res, url);
        return;
      }
      sendJson(res, 404, { error: 'NOT_FOUND' });
    })().catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendError(res, error);
    });
  });

  return server;
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = (env[name] ?? '').trim();
  if (value === '') throw new Error(`缺少环境变量 ${name}`);
  return value;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`环境变量 ${name} 必须是整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`环境变量 ${name} 超出范围 ${min}..${max}`);
  }
  return value;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const corpId = (env.WECOM_CORPID ?? '').trim();
  const contactSecret = (env.WECOM_CONTACT_SECRET ?? '').trim();
  const group =
    corpId !== '' && contactSecret !== ''
      ? {
          corpId,
          contactSecret,
          statePath: (env.GROUP_STATE_FILE ?? '').trim() || './archive-gateway-groups.json',
          scanIntervalMs: intEnv(env, 'GROUP_SCAN_INTERVAL_MS', 300_000, 60_000, 3_600_000),
          ownerUserIds: (env.GROUP_OWNER_USERIDS ?? '')
            .split(',')
            .map((id) => id.trim())
            .filter((id) => id !== ''),
        }
      : undefined;

  return {
    binaryPath: requiredEnv(env, 'ARCHIVE_BIN'),
    privateKeyPath: requiredEnv(env, 'ARCHIVE_KEY'),
    configPath: requiredEnv(env, 'ARCHIVE_CONFIG'),
    token: requiredEnv(env, 'GATEWAY_TOKEN'),
    host: (env.GATEWAY_HOST ?? '').trim() || DEFAULT_HOST,
    port: intEnv(env, 'GATEWAY_PORT', DEFAULT_PORT, 1, 65535),
    timeoutMs: intEnv(env, 'GATEWAY_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1_000, 300_000),
    maxLimit: intEnv(env, 'GATEWAY_MAX_LIMIT', DEFAULT_MAX_LIMIT, 1, 1_000),
    maxMediaBytes: intEnv(env, 'GATEWAY_MAX_MEDIA_BYTES', DEFAULT_MAX_MEDIA_BYTES, 1_024, 2 * 1024 * 1024 * 1024),
    group,
  };
}

function main(): void {
  const config = configFromEnv();
  const groups =
    config.group !== undefined
      ? new GroupCatalog({
          ...config.group,
          logger: (line: string) => console.log(`[archive-gateway] ${line}`),
        })
      : undefined;
  const server = createGatewayServer({ ...config, groups });
  const host = config.host ?? DEFAULT_HOST;
  const port = config.port ?? DEFAULT_PORT;
  void groups?.start();
  server.listen(port, host, () => {
    const suffix = groups?.enabled === true ? '，客户群目录已启用' : '';
    console.log(`[archive-gateway] listening on http://${host}:${port}（只读，无落库${suffix}）`);
  });

  const stop = (signal: string): void => {
    console.log(`[archive-gateway] ${signal}，关闭中`);
    groups?.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  main();
}
