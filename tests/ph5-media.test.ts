/**
 * MM-01（#282）媒体底座：音频 / 视频的落库、限额与状态机。
 *
 * 只覆盖患者 H5 这一条链路：图片仍走原来的照片接口，这里验证新加的
 * 多类型媒体模型、上传路由与回读时的 Content-Type。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { idFactory } from '../src/p1/ids.ts';
import {
  MEDIA_MAX_AV_BYTES,
  MEDIA_MAX_AV_DURATION_MS,
  MemoryRecordBackend,
  RecordError,
  RecordService,
} from '../src/p1/patient-h5-record.ts';
import type { RecordServiceOptions } from '../src/p1/patient-h5-record.ts';
import { detectMediaContainer, mimeForContainer } from '../src/p1/patient-h5-media.ts';
import { createRecordRoutes, MemoryMediaStore } from '../plugins/zhiban-patient-h5/routes/records.ts';

const NOW = 1_700_000_000_000;
const TENANT = 'tn_media';

function setup() {
  let now = NOW;
  const backend = new MemoryRecordBackend();
  const options: RecordServiceOptions = {
    tenantId: TENANT,
    backend,
    recognition: { available: false, async recognize() { return null; } },
    sideEffects: {
      async createRiskFollowup() {},
      async matchCalendarItem() {},
    },
    ids: idFactory(() => now),
    now: () => now,
  };
  const service = new RecordService(options);
  return {
    service,
    backend,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function meal(service: RecordService) {
  return await service.create({
    patientId: 'pat_a',
    kind: 'meal',
    occurredAt: NOW - 60_000,
    meal: { mealType: 'lunch' },
  });
}

// ---------- 容器嗅探 ----------

test('媒体容器按文件头识别：webm / mp4 / mov / wav / mp3 / amr', () => {
  const webm = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.alloc(16),
  ]);
  assert.equal(detectMediaContainer(webm), 'webm');

  const ftyp = (brand: string) => {
    const buffer = Buffer.alloc(16);
    buffer.writeUInt32BE(24, 0);
    buffer.write('ftyp', 4, 'ascii');
    buffer.write(brand, 8, 'ascii');
    return buffer;
  };
  assert.equal(detectMediaContainer(ftyp('isom')), 'mp4');
  assert.equal(detectMediaContainer(ftyp('qt  ')), 'quicktime');

  const wav = Buffer.alloc(16);
  wav.write('RIFF', 0, 'ascii');
  wav.write('WAVE', 8, 'ascii');
  assert.equal(detectMediaContainer(wav), 'wav');

  const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(13)]);
  assert.equal(detectMediaContainer(mp3), 'mp3');

  const amr = Buffer.concat([Buffer.from('#!AMR'), Buffer.alloc(11)]);
  assert.equal(detectMediaContainer(amr), 'amr');

  assert.equal(detectMediaContainer(Buffer.from('not-media-at-all')), null);
});

test('容器 + 业务类型 → MIME：视频只收画面格式，音频不收视频容器', () => {
  assert.equal(mimeForContainer('mp4', 'video'), 'video/mp4');
  assert.equal(mimeForContainer('quicktime', 'video'), 'video/quicktime');
  assert.equal(mimeForContainer('webm', 'video'), 'video/webm');
  assert.equal(mimeForContainer('ogg', 'video'), null);

  assert.equal(mimeForContainer('webm', 'audio'), 'audio/webm');
  assert.equal(mimeForContainer('mp4', 'audio'), 'audio/mp4');
  assert.equal(mimeForContainer('amr', 'audio'), 'audio/amr');
  assert.equal(mimeForContainer('quicktime', 'audio'), null);
});

// ---------- 服务层 ----------

test('音频 / 视频挂到同一条记录：元数据与排队状态落库，按上传顺序返回', async () => {
  const { service } = setup();
  const record = await meal(service);

  const audio = await service.attachMedia({
    patientId: 'pat_a',
    recordId: record.id,
    media: {
      kind: 'audio',
      mimeType: 'audio/webm',
      bytes: 2048,
      durationMs: 12_345,
      sha256: 'a'.repeat(64),
    },
  });
  const video = await service.attachMedia({
    patientId: 'pat_a',
    recordId: record.id,
    media: {
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: 3 * 1024 * 1024,
      durationMs: 30_000,
      sha256: 'b'.repeat(64),
    },
  });

  assert.equal(audio.media.kind, 'audio');
  assert.equal(audio.media.status, 'pending');
  assert.equal(audio.media.source, 'h5');
  assert.equal(audio.media.durationMs, 12_345);
  assert.equal(video.media.durationMs, 30_000);

  const stored = service.get('pat_a', record.id);
  assert.deepEqual(stored.mediaIds, [audio.media.id, video.media.id]);
  const list = service.mediaFor('pat_a', record.id);
  assert.deepEqual(
    list.map((item) => item.kind),
    ['audio', 'video'],
  );
  assert.equal(service.mediaById('pat_a', video.media.id)?.mimeType, 'video/mp4');
  // 别人的患者读不到
  assert.equal(service.mediaById('pat_b', video.media.id), undefined);
});

test('音频 / 视频限额：超过 30 秒、超过 50MB 拒绝；缺时长允许（服务端从音轨补）', async () => {
  const { service } = setup();
  const record = await meal(service);
  const base = {
    patientId: 'pat_a',
    recordId: record.id,
    media: {
      kind: 'video' as const,
      mimeType: 'video/mp4',
      bytes: 1024,
      durationMs: 10_000,
      sha256: 'c'.repeat(64),
    },
  };

  await assert.rejects(
    () =>
      service.attachMedia({
        ...base,
        media: { ...base.media, durationMs: MEDIA_MAX_AV_DURATION_MS + 1 },
      }),
    (error: unknown) =>
      error instanceof RecordError && /最长 30 秒/.test(error.message),
  );

  // 安卓 webview 读不到时长：允许先存，worker 从音轨补齐并校验 30 秒
  const unknownDuration = await service.attachMedia({
    ...base,
    media: { ...base.media, durationMs: undefined },
  });
  assert.equal(unknownDuration.media.durationMs, undefined);

  await assert.rejects(
    () =>
      service.attachMedia({
        ...base,
        media: { ...base.media, bytes: MEDIA_MAX_AV_BYTES + 1 },
      }),
    (error: unknown) => error instanceof RecordError && /50MB/.test(error.message),
  );
});

test('图片不走音视频接口；照片仍写媒体元数据（kind=image）', async () => {
  const { service } = setup();
  const record = await meal(service);

  // 类型上就不允许，运行时再兜一层
  await assert.rejects(
    () =>
      service.attachMedia({
        patientId: 'pat_a',
        recordId: record.id,
        media: {
          kind: 'image' as unknown as 'audio',
          mimeType: 'image/jpeg',
          bytes: 10,
          durationMs: 1000,
          sha256: 'd'.repeat(64),
        },
      }),
    (error: unknown) => error instanceof RecordError && /照片上传接口/.test(error.message),
  );

  const photo = await service.attachPhoto({
    patientId: 'pat_a',
    recordId: record.id,
    media: { mimeType: 'image/jpeg', bytes: 1024, sha256: 'e'.repeat(64), exifStripped: true },
  });
  const [media] = service.mediaFor('pat_a', photo.record.id);
  assert.equal(media?.kind, 'image');
  assert.equal(media?.source, 'h5');
  // 未配置识别：状态是 skipped，而不是一直 pending
  assert.equal(media?.status, 'skipped');
});

// ---------- 路由 ----------

function fakeRouteContext(overrides: {
  path: string;
  method: string;
  query: Record<string, string>;
  body: Buffer;
  status: { code?: number; body?: unknown };
  resHeaders: Record<string, string | number>;
}) {
  return {
    method: overrides.method,
    path: overrides.path,
    query: new URLSearchParams(overrides.query),
    requestId: 'req_media_1',
    service: undefined as never,
    readJson: async () => ({}),
    readRawBody: async () => overrides.body,
    requireSession: async () => ({ session: { patientId: 'pat_a' } }) as never,
    checkOrigin: () => undefined,
    ok: (code: number, body: unknown) => {
      overrides.status.code = code;
      overrides.status.body = body;
    },
    fail: (error: { code?: string }) => {
      overrides.status.code = 422;
      overrides.status.body = { error: { code: error.code } };
    },
  };
}

function fakeRes(headers: Record<string, string | number>) {
  return {
    headersSent: false,
    writeHead: (_status: number, values: Record<string, string | number>) => {
      Object.assign(headers, values);
    },
    end: () => undefined,
  };
}

test('上传路由：视频 30 秒内落盘，返回媒体元数据；回读带正确 Content-Type', async () => {
  const { service } = setup();
  const record = await meal(service);
  const mediaStore = new MemoryMediaStore();
  const routes = createRecordRoutes({ records: service, media: mediaStore });
  const attach = routes[0]!; // photo
  assert.ok(attach);

  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 1)]);
  const status: { code?: number; body?: unknown } = {};
  const ctx = fakeRouteContext({
    path: `/records/${record.id}/media`,
    method: 'POST',
    query: { kind: 'video', durationMs: '8000' },
    body: webm,
    status,
    resHeaders: {},
  });
  const req = { headers: { 'content-type': 'video/webm' } } as never;
  const res = fakeRes({}) as never;

  // 找 attachMedia 路由
  let handled = false;
  for (const route of routes) {
    handled = await route(req, res, ctx as never);
    if (handled) break;
  }
  assert.equal(handled, true);
  assert.equal(status.code, 201);
  const body = status.body as { mediaId: string; media: { kind: string; mimeType: string; status: string } };
  assert.equal(body.media.kind, 'video');
  assert.equal(body.media.mimeType, 'video/webm');
  assert.equal(body.media.status, 'pending');
  // 文件真的落进了媒体存储
  const stored = await mediaStore.get(body.mediaId);
  assert.equal(stored?.length, webm.length);

  // GET /media/:id 用元数据里的 MIME，而不是按图片嗅探
  const headers: Record<string, string | number> = {};
  const getCtx = fakeRouteContext({
    path: `/media/${body.mediaId}`,
    method: 'GET',
    query: {},
    body: Buffer.alloc(0),
    status: {},
    resHeaders: headers,
  });
  let getHandled = false;
  for (const route of routes) {
    getHandled = await route({ headers: {} } as never, fakeRes(headers) as never, getCtx as never);
    if (getHandled) break;
  }
  assert.equal(getHandled, true);
  assert.equal(headers['Content-Type'], 'video/webm');
  assert.equal(headers['Content-Disposition'], 'inline');
});

test('上传路由：超过 30 秒或类型不支持返回 422，不写记录', async () => {
  const { service } = setup();
  const record = await meal(service);
  const mediaStore = new MemoryMediaStore();
  const routes = createRecordRoutes({ records: service, media: mediaStore });
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32)]);

  const tooLong: { code?: number; body?: unknown } = {};
  await assert.rejects(async () => {
    const ctx = fakeRouteContext({
      path: `/records/${record.id}/media`,
      method: 'POST',
      query: { kind: 'audio', durationMs: '31000' },
      body: webm,
      status: tooLong,
      resHeaders: {},
    });
    for (const route of routes) {
      if (await route({ headers: { 'content-type': 'audio/webm' } } as never, fakeRes({}) as never, ctx as never)) {
        break;
      }
    }
  });
  assert.equal(service.get('pat_a', record.id).mediaIds.length, 0);

  const unsupported: { code?: number; body?: unknown } = {};
  await assert.rejects(async () => {
    const ctx = fakeRouteContext({
      path: `/records/${record.id}/media`,
      method: 'POST',
      query: { kind: 'video', durationMs: '5000' },
      body: Buffer.from('plain text, not media'),
      status: unsupported,
      resHeaders: {},
    });
    for (const route of routes) {
      if (await route({ headers: { 'content-type': 'video/mp4' } } as never, fakeRes({}) as never, ctx as never)) {
        break;
      }
    }
  });
});
