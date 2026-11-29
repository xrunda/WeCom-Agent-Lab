/**
 * PH5-06（#235）患者记录路由（契约 api §7）。
 *
 * 关键顺序：先建文字记录，再传照片。照片上传/识别失败只影响 recognition 状态，
 * 已保存的记录不会因此丢失（A07）。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { H5Error } from '../../../src/p1/patient-h5.ts';
import {
  detectMediaContainer,
  mimeForContainer,
  prepareImage,
} from '../../../src/p1/patient-h5-media.ts';
import { RecordError } from '../../../src/p1/patient-h5-record.ts';
import type { MediaRecord, RecordKind, RecordService } from '../../../src/p1/patient-h5-record.ts';
import type { MediaStore } from '../../../src/p1/media-store.ts';
import type { H5RouteExtension } from '../http.ts';

interface AnyTable {
  entries(): IterableIterator<[string, unknown]>;
  put(key: string, value: unknown): Promise<void>;
}

/** 域表适配器：patient_records + h5_media + idempotency_records */
export class DomainRecordBackend {
  private readonly records: AnyTable;
  private readonly media: AnyTable;
  private readonly idempotency: AnyTable | undefined;
  private readonly tenantId: string;

  constructor(records: AnyTable, media: AnyTable, idempotency: AnyTable | undefined, tenantId: string) {
    this.records = records;
    this.media = media;
    this.idempotency = idempotency;
    this.tenantId = tenantId;
  }

  load(): { records: never[]; media: never[] } {
    const values = <T>(table: AnyTable): T[] =>
      [...table.entries()].map(([, value]) => value as T).filter(
        (item) => (item as { tenantId?: string }).tenantId === this.tenantId,
      );
    return {
      records: values(this.records) as never[],
      media: values(this.media) as never[],
    };
  }

  async putRecord(record: { id: string }): Promise<void> {
    await this.records.put(record.id, record);
  }

  async putMedia(record: { id: string }): Promise<void> {
    await this.media.put(record.id, record);
  }

  async loadIdempotency(patientId: string, key: string, now: number): Promise<unknown> {
    if (!this.idempotency) return undefined;
    const id = `${this.tenantId}\u0000${patientId}\u0000${key}`;
    const hit = [...this.idempotency.entries()].find(([entryId]) => entryId === id);
    if (!hit) return undefined;
    const record = hit[1] as { at: number; response?: unknown };
    return now - record.at <= 24 * 60 * 60 * 1000 ? record.response : undefined;
  }

  async putIdempotency(record: {
    key: string;
    patientId: string;
    at: number;
    response: unknown;
  }): Promise<void> {
    if (!this.idempotency) return;
    await this.idempotency.put(
      `${this.tenantId}\u0000${record.patientId}\u0000${record.key}`,
      record,
    );
  }
}

/**
 * 照片落盘存储。
 *
 * 原来用内存 Map，进程一重启照片就丢；而控制台「饮食记录」是通过
 * `meal_logs.mediaPath` 直接读文件的——内存存储会让 H5 记的餐在控制台永远没有图。
 */
export class FileMediaStore implements MediaStore {
  readonly kind = 'local';
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  /** 落盘路径；同步给 `meal_logs.mediaPath`，控制台据此回读 */
  pathOf(id: string): string {
    return join(this.root, id);
  }

  async put(id: string, data: Buffer): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFile(this.pathOf(id), data);
  }

  async get(id: string): Promise<Buffer | undefined> {
    try {
      return await readFile(this.pathOf(id));
    } catch {
      return undefined;
    }
  }
}

export class MemoryMediaStore implements MediaStore {
  readonly kind = 'local';
  private readonly items = new Map<string, Buffer>();

  async put(id: string, data: Buffer): Promise<void> {
    this.items.set(id, data);
  }

  async get(id: string): Promise<Buffer | undefined> {
    return this.items.get(id);
  }
}

const MAX_UPLOAD = 12 * 1024 * 1024;
/** 音视频上限 50MB，读 body 时留 1MB 给 multipart 头 */
const MAX_AV_UPLOAD = 51 * 1024 * 1024;

function toH5Error(error: unknown): never {
  if (error instanceof RecordError) {
    const map = {
      NOT_FOUND: 'NOT_FOUND',
      VALIDATION_FAILED: 'VALIDATION_FAILED',
      CONFLICT: 'CONFLICT',
      RECORD_IMMUTABLE: 'CONFLICT',
      UNSUPPORTED_IMAGE: 'VALIDATION_FAILED',
    } as const;
    throw new H5Error(map[error.code], error.message);
  }
  throw error;
}

/** 从 multipart 里取第一段文件内容；不是 multipart 时按原始图片处理 */
export function extractImageBody(buffer: Buffer, contentType: string): Buffer | null {
  if (!contentType.startsWith('multipart/form-data')) return buffer;
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) return null;
  const delimiter = Buffer.from(`--${boundary}`);
  const start = buffer.indexOf(delimiter);
  if (start < 0) return null;
  const headerEnd = buffer.indexOf('\r\n\r\n', start);
  if (headerEnd < 0) return null;
  const next = buffer.indexOf(delimiter, headerEnd);
  if (next < 0) return null;
  // 去掉结尾的 CRLF
  return buffer.subarray(headerEnd + 4, Math.max(headerEnd + 4, next - 2));
}

export function createRecordRoutes(options: {
  records: RecordService;
  /** 音频 / 视频存储：COS（直传）或本地 */
  media: MediaStore;
  /**
   * 图片存储：默认与 media 相同。COS 模式下仍留本地——
   * 控制台饮食记录直接读 `meal_logs.mediaPath` 的文件，照片留在磁盘不改变这条链路；
   * 音视频才进对象存储。后续控制台改成按媒体接口读取时再统一。
   */
  photoStore?: MediaStore;
}): H5RouteExtension[] {
  const photoStore = options.photoStore ?? options.media;
  /** POST /records */
  const create: H5RouteExtension = async (_req, _res, ctx) => {
    if (ctx.path !== '/records' || ctx.method !== 'POST') return false;
    ctx.checkOrigin();
    const view = await ctx.requireSession();
    const body = await ctx.readJson();
    const kind = body.kind;
    if (kind !== 'meal' && kind !== 'evening_review' && kind !== 'note') {
      throw new H5Error('VALIDATION_FAILED', 'kind 非法', [{ field: 'kind', issue: 'invalid' }]);
    }
    try {
      const record = await options.records.create({
        patientId: view.session.patientId,
        kind: kind as RecordKind,
        occurredAt: typeof body.occurredAt === 'number' ? body.occurredAt : Date.now(),
        ...(typeof body.idempotencyKey === 'string'
          ? { idempotencyKey: body.idempotencyKey }
          : {}),
        ...(body.meal && typeof body.meal === 'object'
          ? { meal: body.meal as never }
          : {}),
        ...(body.review && typeof body.review === 'object'
          ? { review: body.review as never }
          : {}),
        ...(body.note && typeof body.note === 'object' ? { note: body.note as never } : {}),
        ...(Array.isArray(body.linkedCalendarItemIds)
          ? {
              linkedCalendarItemIds: body.linkedCalendarItemIds.filter(
                (item: unknown): item is string => typeof item === 'string',
              ),
            }
          : {}),
      });
      ctx.ok(201, record);
    } catch (error) {
      toH5Error(error);
    }
    return true;
  };

  /** POST /records/:id/photo */
  const photo: H5RouteExtension = async (req, _res, ctx) => {
    const match = /^\/records\/([^/]+)\/photo$/.exec(ctx.path);
    if (!match || ctx.method !== 'POST') return false;
    ctx.checkOrigin();
    const view = await ctx.requireSession();
    const raw = await ctx.readRawBody(MAX_UPLOAD);
    const contentType = String(req.headers['content-type'] ?? 'application/octet-stream');
    const imageBody = extractImageBody(raw, contentType);
    if (!imageBody || imageBody.length === 0) {
      throw new H5Error('VALIDATION_FAILED', '没有收到图片数据', [
        { field: 'photo', issue: 'empty' },
      ]);
    }
    const prepared = prepareImage(imageBody);
    if (!prepared.ok) {
      throw new H5Error(
        'VALIDATION_FAILED',
        prepared.reason === 'TOO_LARGE' ? '照片不能超过 10MB' : '只支持 JPEG / PNG / WebP',
        [{ field: 'photo', issue: prepared.reason }],
      );
    }
    try {
      const result = await options.records.attachPhoto({
        patientId: view.session.patientId,
        recordId: match[1]!,
        media: {
          mimeType: prepared.image.mimeType,
          bytes: prepared.image.bytes,
          sha256: prepared.image.sha256,
          exifStripped: prepared.image.exifStripped,
        },
      });
      const mediaId = result.record.mediaIds[result.record.mediaIds.length - 1]!;
      await photoStore.put(mediaId, prepared.image.data, prepared.image.mimeType);
      ctx.ok(201, {
        mediaId,
        recognition: result.recognition,
        recordId: result.record.id,
      });
    } catch (error) {
      toH5Error(error);
    }
    return true;
  };

  /**
   * POST /records/:id/media?kind=audio|video&durationMs=12345
   *
   * 音频 / 视频只负责收、校验与存证，识别在队列里做（MM-01 之后接 worker）。
   * 30 秒与 50MB 是患者端录制上限；企微来件不走这个接口。
   */
  const attachMedia: H5RouteExtension = async (req, _res, ctx) => {
    const match = /^\/records\/([^/]+)\/media$/.exec(ctx.path);
    if (!match || ctx.method !== 'POST') return false;
    ctx.checkOrigin();
    const view = await ctx.requireSession();
    const kindRaw = ctx.query.get('kind');
    if (kindRaw !== 'audio' && kindRaw !== 'video') {
      throw new H5Error('VALIDATION_FAILED', 'kind 必须是 audio 或 video', [
        { field: 'kind', issue: 'invalid' },
      ]);
    }
    const durationRaw = ctx.query.get('durationMs');
    const durationMs = durationRaw === null ? undefined : Number(durationRaw);
    const raw = await ctx.readRawBody(MAX_AV_UPLOAD);
    const contentType = String(req.headers['content-type'] ?? 'application/octet-stream');
    const body = extractImageBody(raw, contentType);
    if (!body || body.length === 0) {
      throw new H5Error('VALIDATION_FAILED', '没有收到音视频数据', [{ field: 'file', issue: 'empty' }]);
    }
    const container = detectMediaContainer(body);
    const mimeType = container ? mimeForContainer(container, kindRaw) : null;
    if (!container || !mimeType) {
      throw new H5Error(
        'VALIDATION_FAILED',
        kindRaw === 'video'
          ? '只支持 MP4 / MOV / WebM 视频'
          : '只支持 MP4 / WebM / OGG / WAV / MP3 / AMR 音频',
        [{ field: 'file', issue: 'unsupported' }],
      );
    }
    try {
      const result = await options.records.attachMedia({
        patientId: view.session.patientId,
        recordId: match[1]!,
        media: {
          kind: kindRaw,
          mimeType,
          bytes: body.length,
          ...(durationMs === undefined ? {} : { durationMs }),
          sha256: createHash('sha256').update(body).digest('hex'),
        },
      });
      await options.media.put(result.media.id, body, mimeType);
      ctx.ok(201, {
        mediaId: result.media.id,
        media: result.media,
        recordId: result.record.id,
      });
    } catch (error) {
      toH5Error(error);
    }
    return true;
  };

  /**
   * POST /records/:id/media/presign
   *
   * 浏览器直传：存储支持预签名（COS）时返回上传地址；本地存储返回
   * `{ mode: 'server' }`，前端回退到上面的 multipart 接口。
   */
  const presignMedia: H5RouteExtension = async (_req, _res, ctx) => {
    const match = /^\/records\/([^/]+)\/media\/presign$/.exec(ctx.path);
    if (!match || ctx.method !== 'POST') return false;
    ctx.checkOrigin();
    const view = await ctx.requireSession();
    if (!options.media.presignPut) {
      ctx.ok(200, { mode: 'server' });
      return true;
    }
    const body = await ctx.readJson();
    const kind = body.kind === 'audio' || body.kind === 'video' ? body.kind : undefined;
    if (!kind) {
      throw new H5Error('VALIDATION_FAILED', 'kind 必须是 audio 或 video', [
        { field: 'kind', issue: 'invalid' },
      ]);
    }
    const mimeType = typeof body.contentType === 'string' ? body.contentType.trim() : '';
    const allowed =
      kind === 'video'
        ? ['video/mp4', 'video/quicktime', 'video/webm']
        : ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/wav', 'audio/mpeg', 'audio/amr'];
    if (!allowed.includes(mimeType)) {
      throw new H5Error('VALIDATION_FAILED', '不支持的音视频类型', [
        { field: 'contentType', issue: 'unsupported' },
      ]);
    }
    const bytes = typeof body.bytes === 'number' ? body.bytes : undefined;
    const durationMs = typeof body.durationMs === 'number' ? body.durationMs : undefined;
    try {
      const reservation = await options.records.reserveMedia({
        patientId: view.session.patientId,
        recordId: match[1]!,
        media: {
          kind,
          mimeType,
          bytes: bytes ?? 0,
          ...(durationMs === undefined ? {} : { durationMs }),
        },
      });
      const upload = await options.media.presignPut(reservation.media.id, mimeType);
      ctx.ok(201, {
        mode: options.media.kind,
        mediaId: reservation.media.id,
        recordId: reservation.record.id,
        media: reservation.media,
        upload,
      });
    } catch (error) {
      toH5Error(error);
    }
    return true;
  };

  /**
   * POST /media/:id/uploaded
   *
   * 直传完成后由前端回调：服务端 HEAD 对象确认存在，回填真实大小。
   * 本地存储模式不会走到这里（presign 返回 server）。
   */
  const mediaUploaded: H5RouteExtension = async (_req, _res, ctx) => {
    const match = /^\/media\/([^/]+)\/uploaded$/.exec(ctx.path);
    if (!match || ctx.method !== 'POST') return false;
    ctx.checkOrigin();
    const view = await ctx.requireSession();
    const mediaId = match[1]!;
    const media = options.records.mediaById(view.session.patientId, mediaId);
    if (!media) throw new H5Error('NOT_FOUND', '媒体不存在');
    if (!options.media.head) {
      throw new H5Error('VALIDATION_FAILED', '当前存储不支持直传确认');
    }
    const head = await options.media.head(mediaId);
    if (!head) {
      throw new H5Error('NOT_FOUND', '文件还没上传完成');
    }
    try {
      const updated = await options.records.markMediaUploaded({
        patientId: view.session.patientId,
        mediaId,
        bytes: head.bytes,
      });
      ctx.ok(200, { media: updated });
    } catch (error) {
      toH5Error(error);
    }
    return true;
  };

  /** POST /records/:id/confirm */
  const confirm: H5RouteExtension = async (_req, _res, ctx) => {
    const match = /^\/records\/([^/]+)\/confirm$/.exec(ctx.path);
    if (!match || ctx.method !== 'POST') return false;
    ctx.checkOrigin();
    const view = await ctx.requireSession();
    const body = await ctx.readJson();
    if (!Array.isArray(body.confirmedFoods)) {
      throw new H5Error('VALIDATION_FAILED', 'confirmedFoods 必须是数组', [
        { field: 'confirmedFoods', issue: 'invalid' },
      ]);
    }
    try {
      const record = await options.records.confirm({
        patientId: view.session.patientId,
        recordId: match[1]!,
        confirmedFoods: body.confirmedFoods.filter(
          (item: unknown): item is { name: string } =>
            Boolean(item) && typeof (item as { name?: unknown }).name === 'string',
        ),
      });
      ctx.ok(200, record);
    } catch (error) {
      toH5Error(error);
    }
    return true;
  };

  /** GET /records/recorded-dates?from=&to= —— 日历格子标记哪天记过餐 */
  const recordedDates: H5RouteExtension = async (_req, _res, ctx) => {
    if (ctx.path !== '/records/recorded-dates' || ctx.method !== 'GET') return false;
    const view = await ctx.requireSession();
    const from = ctx.query.get('from') ?? '';
    const to = ctx.query.get('to') ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      throw new H5Error('VALIDATION_FAILED', 'from / to 需要 YYYY-MM-DD', [
        { field: 'from', issue: 'invalid' },
      ]);
    }
    const counts = options.records.mealCounts(view.session.patientId, from, to);
    ctx.ok(200, {
      dates: Object.entries(counts).map(([date, meals]) => ({ date, meals })),
    });
    return true;
  };

  /** GET /records/:id —— 附带全部媒体元数据（种类、时长、识别状态） */
  const detail: H5RouteExtension = async (_req, _res, ctx) => {
    const match = /^\/records\/([^/]+)$/.exec(ctx.path);
    if (!match || ctx.method !== 'GET') return false;
    const view = await ctx.requireSession();
    try {
      const record = options.records.get(view.session.patientId, match[1]!);
      ctx.ok(200, {
        ...record,
        media: options.records.mediaFor(view.session.patientId, record.id),
      });
    } catch (error) {
      toH5Error(error);
    }
    return true;
  };

  /** GET /records?date=&kind= */
  const list: H5RouteExtension = async (_req, _res, ctx) => {
    if (ctx.path !== '/records' || ctx.method !== 'GET') return false;
    const view = await ctx.requireSession();
    const date = ctx.query.get('date') ?? undefined;
    const kindRaw = ctx.query.get('kind');
    const kind =
      kindRaw === 'meal' || kindRaw === 'evening_review' || kindRaw === 'note'
        ? (kindRaw as RecordKind)
        : undefined;
    const items = options.records
      .list(view.session.patientId, {
        ...(date ? { date } : {}),
        ...(kind ? { kind } : {}),
      })
      .map((record) => ({
        ...record,
        media: options.records.mediaFor(view.session.patientId, record.id),
      }));
    ctx.ok(200, { items });
    return true;
  };

  /** PATCH /records/:id */
  const correct: H5RouteExtension = async (_req, _res, ctx) => {
    const match = /^\/records\/([^/]+)$/.exec(ctx.path);
    if (!match || ctx.method !== 'PATCH') return false;
    ctx.checkOrigin();
    const view = await ctx.requireSession();
    const body = await ctx.readJson();
    try {
      const record = await options.records.correct({
        patientId: view.session.patientId,
        recordId: match[1]!,
        content: body,
      });
      ctx.ok(200, record);
    } catch (error) {
      toH5Error(error);
    }
    return true;
  };

  /** GET /records/history/archive/:id/photo —— 群存档餐食照片，本人鉴权读取 */
  const archiveMealPhoto: H5RouteExtension = async (_req, res, ctx) => {
    const match = /^\/records\/history\/archive\/([^/]+)\/photo$/.exec(ctx.path);
    if (!match || ctx.method !== 'GET') return false;
    const view = await ctx.requireSession();
    const filePath = options.records.archiveMealPhotoPath(view.session.patientId, match[1]!);
    if (!filePath) throw new H5Error('NOT_FOUND', '照片不存在');
    let data: Buffer;
    try {
      data = await readFile(filePath);
    } catch {
      throw new H5Error('NOT_FOUND', '照片不存在');
    }
    const mime = prepareImage(data);
    res.writeHead(200, {
      'Content-Type': mime.ok ? mime.image.mimeType : 'application/octet-stream',
      'Cache-Control': 'private, max-age=300',
      'Content-Length': data.length,
      'X-Request-Id': ctx.requestId,
    });
    res.end(data as unknown as string);
    return true;
  };

  /** GET /media/:id —— 本人鉴权读取；图片、音频、视频共用 */
  const media: H5RouteExtension = async (_req, res, ctx) => {
    const match = /^\/media\/([^/]+)$/.exec(ctx.path);
    if (!match || ctx.method !== 'GET') return false;
    const view = await ctx.requireSession();
    const mediaId = match[1]!;
    const meta: MediaRecord | undefined = options.records.mediaById(
      view.session.patientId,
      mediaId,
    );
    // 旧记录：媒体元数据可能在迁移前写入，仍然按 mediaIds 校验归属
    const owned =
      meta !== undefined ||
      options.records
        .list(view.session.patientId)
        .some((item) => item.mediaIds.includes(mediaId));
    if (!owned) throw new H5Error('NOT_FOUND', '媒体不存在');
    // ?playback=1 优先用 H.264 兼容副本；?poster=1 取首帧封面
    const playback = ctx.query.get('playback') === '1';
    const poster = ctx.query.get('poster') === '1';
    const objectKey =
      poster && meta?.posterKey
        ? meta.posterKey
        : playback && meta?.playbackKey
          ? meta.playbackKey
          : mediaId;
    // 图片留在本地（控制台按路径回读）；音视频在对象存储，直接 302 到预签名地址
    const store = meta?.kind === 'image' || meta === undefined ? photoStore : options.media;
    if (store.presignGet) {
      const url = await store.presignGet(objectKey);
      if (url) {
        res.writeHead(302, {
          Location: url,
          'Cache-Control': 'no-store',
          'X-Request-Id': ctx.requestId,
        });
        res.end();
        return true;
      }
    }
    const data = await store.get(objectKey);
    if (!data) throw new H5Error('NOT_FOUND', '媒体不存在');
    const image = meta ? undefined : prepareImage(data);
    const contentType =
      poster && meta?.posterKey
        ? 'image/jpeg'
        : playback && meta?.playbackKey
          ? 'video/mp4'
          : meta?.mimeType ?? (image?.ok ? image.image.mimeType : 'application/octet-stream');
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Disposition': 'inline',
      'Cache-Control': 'private, max-age=300',
      'Content-Length': data.length,
      'X-Request-Id': ctx.requestId,
    });
    res.end(data as unknown as string);
    return true;
  };

  return [
    photo,
    attachMedia,
    presignMedia,
    mediaUploaded,
    confirm,
    recordedDates,
    detail,
    correct,
    list,
    media,
    archiveMealPhoto,
    create,
  ];
}
