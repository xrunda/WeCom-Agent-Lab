/**
 * MM-01（#282）COS 存储与直传：配置解析、签名域名、对象确认、路由回退。
 *
 * 不联网：COS SDK 用注入的假客户端，只验证我们自己的签名参数与状态流转。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { idFactory } from '../src/p1/ids.ts';
import {
  MemoryRecordBackend,
  RecordService,
} from '../src/p1/patient-h5-record.ts';
import type { RecordServiceOptions } from '../src/p1/patient-h5-record.ts';
import type { MediaObjectInfo, MediaStore } from '../src/p1/media-store.ts';
import { CosMediaStore, readCosConfig } from '../plugins/zhiban-patient-h5/media-cos.ts';
import type { CosClientLike, CosConfig } from '../plugins/zhiban-patient-h5/media-cos.ts';
import { createRecordRoutes, MemoryMediaStore } from '../plugins/zhiban-patient-h5/routes/records.ts';

const NOW = 1_700_000_000_000;
const TENANT = 'tn_cos';

const CONFIG: CosConfig = {
  region: 'ap-tokyo',
  bucket: 'zhiban-agent-1253526705',
  publicEndpoint: 'cos.ap-tokyo.myqcloud.com',
  internalEndpoint: 'cos-internal.ap-tokyo.myqcloud.com',
  secretId: 'AKIDtest',
  secretKey: 'secret',
};

// ---------- 配置 ----------

test('COS 配置：缺任一项回退本地；默认公网/内网域名按地域拼', () => {
  assert.equal(readCosConfig({}), undefined);
  assert.equal(
    readCosConfig({
      COS_REGION: 'ap-tokyo',
      COS_BUCKET: 'b',
      COS_SECRET_ID: 'id',
      // 缺 SecretKey
    }),
    undefined,
  );
  const config = readCosConfig({
    COS_REGION: 'ap-tokyo',
    COS_BUCKET: 'b',
    COS_SECRET_ID: 'id',
    COS_SECRET_KEY: 'key',
  });
  assert.equal(config?.publicEndpoint, 'cos.ap-tokyo.myqcloud.com');
  // 默认与公网一致：CVM 内会解析到 COS 内网网关（ap-tokyo 没有 cos-internal）
  assert.equal(config?.internalEndpoint, 'cos.ap-tokyo.myqcloud.com');
});

// ---------- 适配器 ----------

function fakeCos() {
  const calls: Array<{ domain: string; method: string; params: Record<string, unknown> }> = [];
  const objects = new Map<string, { body: Buffer; contentType?: string }>();
  const notFound = (): Error => {
    const error = new Error('NoSuchKey') as Error & { statusCode: number };
    error.statusCode = 404;
    return error;
  };
  const client = (domain: string): CosClientLike => ({
    async putObject(params) {
      calls.push({ domain, method: 'putObject', params });
      objects.set(String(params.Key), {
        body: params.Body as Buffer,
        contentType: params.ContentType as string | undefined,
      });
      return {};
    },
    async getObject(params) {
      calls.push({ domain, method: 'getObject', params });
      const object = objects.get(String(params.Key));
      if (!object) throw notFound();
      return { Body: object.body, ContentType: object.contentType };
    },
    async headObject(params) {
      calls.push({ domain, method: 'headObject', params });
      const object = objects.get(String(params.Key));
      if (!object) throw notFound();
      return {
        statusCode: 200,
        headers: {
          'content-length': String(object.body.length),
          ...(object.contentType ? { 'content-type': object.contentType } : {}),
        },
      };
    },
    async deleteObject(params) {
      calls.push({ domain, method: 'deleteObject', params });
      objects.delete(String(params.Key));
      return {};
    },
    async getObjectUrl(params) {
      calls.push({ domain, method: 'getObjectUrl', params });
      return { Url: `https://${domain}/${String(params.Key)}?sign=${String(params.Method ?? 'GET')}` };
    },
  });
  return {
    calls,
    objects,
    factory: (domain: string) => client(domain),
  };
}

test('COS 存储：服务端读写走内网域名，预签名走公网域名并带 Content-Type', async () => {
  const fake = fakeCos();
  const store = new CosMediaStore(CONFIG, fake.factory);

  await store.put('med_1', Buffer.from('abc'), 'video/webm');
  const internalHost = `${CONFIG.bucket}.${CONFIG.internalEndpoint}`;
  const publicHost = `${CONFIG.bucket}.${CONFIG.publicEndpoint}`;
  assert.equal(fake.calls[0]?.domain, internalHost);
  assert.equal(fake.calls[0]?.params.ContentType, 'video/webm');

  const body = await store.get('med_1');
  assert.equal(body?.toString(), 'abc');

  const info = await store.head('med_1');
  assert.deepEqual(info, { bytes: 3, contentType: 'video/webm' });

  const upload = await store.presignPut('med_1', 'video/webm');
  const sign = fake.calls.find((call) => call.method === 'getObjectUrl')!;
  assert.equal(sign.domain, publicHost);
  assert.equal(sign.params.Method, 'PUT');
  assert.equal(sign.params.Expires, 600);
  assert.deepEqual(sign.params.Headers, { 'Content-Type': 'video/webm' });
  assert.equal(
    upload.url,
    `https://${publicHost}/med_1?sign=PUT`,
  );
  assert.deepEqual(upload.headers, { 'Content-Type': 'video/webm' });

  const playUrl = await store.presignGet('med_1');
  assert.match(playUrl, /\?sign=GET/);
});

test('COS 存储：对象不存在返回 undefined，其它错误照常抛出', async () => {
  const fake = fakeCos();
  const store = new CosMediaStore(CONFIG, fake.factory);
  assert.equal(await store.get('missing'), undefined);
  assert.equal(await store.head('missing'), undefined);

  const failing = new CosMediaStore(CONFIG, () => ({
    async putObject() {
      return {};
    },
    async getObject() {
      const error = new Error('500') as Error & { statusCode: number };
      error.statusCode = 500;
      throw error;
    },
    async headObject() {
      return {};
    },
    async deleteObject() {
      return {};
    },
    async getObjectUrl() {
      return { Url: '' };
    },
  }));
  await assert.rejects(() => failing.get('x'), /500/);
});

test('COS 存储：预签名有效期限制在 60–3600 秒', async () => {
  const fake = fakeCos();
  const store = new CosMediaStore(CONFIG, fake.factory);
  await store.presignPut('med_1', 'video/webm', 5);
  await store.presignPut('med_1', 'video/webm', 99_999);
  const expires = fake.calls
    .filter((call) => call.method === 'getObjectUrl')
    .map((call) => call.params.Expires);
  assert.deepEqual(expires, [60, 3600]);
});

// ---------- 路由 ----------

function setup() {
  let now = NOW;
  const backend = new MemoryRecordBackend();
  const options: RecordServiceOptions = {
    tenantId: TENANT,
    backend,
    recognition: { available: false, async recognize() { return null; } },
    sideEffects: { async createRiskFollowup() {}, async matchCalendarItem() {} },
    ids: idFactory(() => now),
    now: () => now,
  };
  const records = new RecordService(options);
  return { records, advance: (ms: number) => { now += ms; } };
}

class FakeCosStore implements MediaStore {
  readonly kind = 'cos';
  readonly uploaded = new Map<string, MediaObjectInfo>();
  async put(): Promise<void> {}
  async get(): Promise<Buffer | undefined> {
    return undefined;
  }
  async head(key: string): Promise<MediaObjectInfo | undefined> {
    return this.uploaded.get(key);
  }
  async presignPut(key: string, contentType: string) {
    return {
      url: `https://cos.example/${key}?sign=PUT`,
      method: 'PUT' as const,
      headers: { 'Content-Type': contentType },
      expiresAt: NOW + 600_000,
    };
  }
  async presignGet(key: string): Promise<string> {
    return `https://cos.example/${key}?sign=GET`;
  }
}

function ctxFor(options: {
  path: string;
  method: string;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
  status: { code?: number; body?: unknown };
}) {
  return {
    method: options.method,
    path: options.path,
    query: new URLSearchParams(options.query ?? {}),
    requestId: 'req_cos_1',
    service: undefined as never,
    readJson: async () => options.body ?? {},
    readRawBody: async () => Buffer.alloc(0),
    requireSession: async () => ({ session: { patientId: 'pat_a' } }) as never,
    checkOrigin: () => undefined,
    ok: (code: number, body: unknown) => {
      options.status.code = code;
      options.status.body = body;
    },
    fail: () => undefined,
  };
}

function resFor(store: Record<string, unknown>) {
  return {
    headersSent: false,
    writeHead: (_status: number, headers: Record<string, unknown>) => {
      Object.assign(store, headers);
    },
    end: () => undefined,
  };
}

async function runRoutes(
  routes: ReturnType<typeof createRecordRoutes>,
  ctx: unknown,
  res: unknown,
): Promise<boolean> {
  for (const route of routes) {
    if (await route({ headers: {} } as never, res as never, ctx as never)) return true;
  }
  return false;
}

test('直传路由：COS 模式返回预签名地址并预留媒体，确认后回填大小', async () => {
  const { records } = setup();
  const record = await records.create({
    patientId: 'pat_a',
    kind: 'meal',
    occurredAt: NOW - 60_000,
    meal: { mealType: 'lunch' },
  });
  const store = new FakeCosStore();
  const routes = createRecordRoutes({ records, media: store });

  const status: { code?: number; body?: unknown } = {};
  const handled = await runRoutes(
    routes,
    ctxFor({
      path: `/records/${record.id}/media/presign`,
      method: 'POST',
      body: { kind: 'video', contentType: 'video/webm', bytes: 2048, durationMs: 8000 },
      status,
    }),
    resFor({}),
  );
  assert.equal(handled, true);
  assert.equal(status.code, 201);
  const body = status.body as {
    mode: string;
    mediaId: string;
    upload: { url: string; headers: Record<string, string> };
    media: { status: string; uploadedAt?: number; bytes: number };
  };
  assert.equal(body.mode, 'cos');
  assert.match(body.upload.url, /sign=PUT/);
  assert.equal(body.upload.headers['Content-Type'], 'video/webm');
  assert.equal(body.media.status, 'pending');
  assert.equal(body.media.uploadedAt, undefined);

  store.uploaded.set(body.mediaId, { bytes: 4096, contentType: 'video/webm' });
  const done: { code?: number; body?: unknown } = {};
  await runRoutes(
    routes,
    ctxFor({ path: `/media/${body.mediaId}/uploaded`, method: 'POST', status: done }),
    resFor({}),
  );
  assert.equal(done.code, 200);
  const media = (done.body as { media: { bytes: number; uploadedAt?: number } }).media;
  assert.equal(media.bytes, 4096);
  assert.equal(typeof media.uploadedAt, 'number');

  // 回读：音视频 302 到预签名地址
  const headers: Record<string, unknown> = {};
  const viewed = await runRoutes(
    routes,
    ctxFor({ path: `/media/${body.mediaId}`, method: 'GET', status: {} }),
    resFor(headers),
  );
  assert.equal(viewed, true);
  assert.match(String(headers.Location), /sign=GET/);

  // ?playback=1 优先取 H.264 副本（安卓 webview 解不了 HEVC 原片）
  const stored = records.mediaById('pat_a', body.mediaId)!;
  await records.saveMedia({
    ...stored,
    playbackKey: `${stored.id}-h264.mp4`,
    posterKey: `${stored.id}-poster.jpg`,
  });
  const playHeaders: Record<string, unknown> = {};
  await runRoutes(
    routes,
    ctxFor({ path: `/media/${body.mediaId}`, method: 'GET', query: { playback: '1' }, status: {} }),
    resFor(playHeaders),
  );
  assert.match(String(playHeaders.Location), /-h264\.mp4\?sign=GET/);

  const posterHeaders: Record<string, unknown> = {};
  await runRoutes(
    routes,
    ctxFor({ path: `/media/${body.mediaId}`, method: 'GET', query: { poster: '1' }, status: {} }),
    resFor(posterHeaders),
  );
  assert.match(String(posterHeaders.Location), /-poster\.jpg\?sign=GET/);
});

test('直传路由：本地存储回 mode=server，前端回退 multipart', async () => {
  const { records } = setup();
  const record = await records.create({
    patientId: 'pat_a',
    kind: 'meal',
    occurredAt: NOW - 60_000,
    meal: { mealType: 'lunch' },
  });
  const routes = createRecordRoutes({ records, media: new MemoryMediaStore() });
  const status: { code?: number; body?: unknown } = {};
  await runRoutes(
    routes,
    ctxFor({
      path: `/records/${record.id}/media/presign`,
      method: 'POST',
      body: { kind: 'audio', contentType: 'audio/webm', bytes: 1024, durationMs: 5000 },
      status,
    }),
    resFor({}),
  );
  assert.equal(status.code, 200);
  assert.deepEqual(status.body, { mode: 'server' });
  // 没有预留媒体记录
  assert.deepEqual(records.mediaFor('pat_a', record.id), []);
});

test('直传路由：不支持的 MIME 与超 30 秒都拒绝', async () => {
  const { records } = setup();
  const record = await records.create({
    patientId: 'pat_a',
    kind: 'meal',
    occurredAt: NOW - 60_000,
    meal: { mealType: 'lunch' },
  });
  const routes = createRecordRoutes({ records, media: new FakeCosStore() });

  await assert.rejects(() =>
    runRoutes(
      routes,
      ctxFor({
        path: `/records/${record.id}/media/presign`,
        method: 'POST',
        body: { kind: 'video', contentType: 'image/gif', bytes: 10, durationMs: 5000 },
        status: {},
      }),
      resFor({}),
    ),
  );
  await assert.rejects(() =>
    runRoutes(
      routes,
      ctxFor({
        path: `/records/${record.id}/media/presign`,
        method: 'POST',
        body: { kind: 'audio', contentType: 'audio/webm', bytes: 10, durationMs: 31_000 },
        status: {},
      }),
      resFor({}),
    ),
  );
  assert.deepEqual(records.mediaFor('pat_a', record.id), []);
});
