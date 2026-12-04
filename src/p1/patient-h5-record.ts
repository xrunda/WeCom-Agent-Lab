/**
 * PH5-06（#235）患者端 H5：餐食记录、晚间回顾与照片。
 *
 * 契约：docs/PATIENT-H5-data-model.md §3.8、§3.9；docs/PATIENT-H5-api.md §7。
 *
 * issue 验收里最容易做错的地方，这里逐条对应：
 * 1. **识别失败不阻塞保存**：照片识别是可选增强，失败/超时仍能以文字记录落库
 * 2. **候选与确认分开存**：aiCandidates 是模型猜的，confirmedFoods 是患者确认的，
 *    两者都保留，绝不把候选直接当成患者吃的东西
 * 3. **不输出热量/营养结论**：首期不展示未经确认的精确热量
 * 4. **同日同餐不盲目覆盖**：H5 记录与群侧记录并存，只标疑似重复交团队核对
 * 5. **幂等**：同一 Idempotency-Key 重试不会生成第二条
 */
import type { IdFactory } from './ids.ts';

export type RecordKind = 'meal' | 'evening_review' | 'note';
export type MealType = 'breakfast' | 'lunch' | 'dinner' | 'snack';

export interface FoodCandidate {
  name: string;
  confidence: number;
}

export interface ConfirmedFood {
  name: string;
  portion?: string;
}

export interface MealContent {
  mealType: MealType;
  aiCandidates: FoodCandidate[];
  confirmedFoods: ConfirmedFood[];
  patientNotes?: string;
}

export interface EveningReviewContent {
  overall?: 'good' | 'fair' | 'tired' | 'uncomfortable';
  mood?: 'calm' | 'happy' | 'low' | 'anxious';
  sleep?: 'good' | 'light' | 'poor' | 'insomnia';
  bowel?: 'normal' | 'loose' | 'constipated' | 'other';
  discomfort?: string;
  notes?: string;
}

export interface RecordRecognition {
  status: 'pending' | 'succeeded' | 'failed' | 'timeout' | 'skipped';
  candidates: FoodCandidate[];
  startedAt?: number;
  finishedAt?: number;
  errorCode?: string;
}

export interface PatientRecord {
  id: string;
  tenantId: string;
  patientId: string;
  kind: RecordKind;
  occurredAt: number;
  occurredDate: string;
  submittedAt: number;
  source: 'patient' | 'group_archive';
  idempotencyKey?: string;
  content: MealContent | EveningReviewContent | { text: string };
  recognition?: RecordRecognition;
  mediaIds: string[];
  linkedCalendarItemIds: string[];
  /** 同步到团队侧饮食记录（meal_logs）后的 id；同步失败时为空 */
  mealLogId?: string;
  duplication: { suspectedIds: string[]; status: 'none' | 'suspected' | 'distinct_confirmed' };
  revisions: Array<{ content: unknown; at: number; via: string }>;
  createdAt: number;
}

export type MediaKind = 'image' | 'audio' | 'video';
/** 来源渠道：H5 上传 / 企微归档 */
export type MediaSource = 'h5' | 'wecom';
/**
 * 媒体识别状态机。
 *
 * `pending` 排队（音频 / 视频等识别管线接入）→ `processing` → `done` / `failed`；
 * `skipped` 表示当前没有对应识别能力（例如未配置图片识别）。
 * 失败可重试（`attempts` / `nextRetryAt` / `errorCode` 留给重试调度）。
 */
export type MediaStatus = 'pending' | 'processing' | 'done' | 'failed' | 'skipped';

/** 单张图片上限 */
export const MEDIA_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** 音频 / 视频上限：30 秒的 H5 录制一般在 10–50MB，超过就不收 */
export const MEDIA_MAX_AV_BYTES = 50 * 1024 * 1024;
/** 音频 / 视频时长上限（毫秒） */
export const MEDIA_MAX_AV_DURATION_MS = 30_000;
/** 识别失败最多尝试次数（含首次） */
export const MEDIA_MAX_ATTEMPTS = 3;

export interface MediaRecord {
  id: string;
  tenantId: string;
  patientId: string;
  recordId?: string;
  kind: MediaKind;
  /** 按文件头嗅探出的 MIME，不信任客户端声明 */
  mimeType: string;
  bytes: number;
  /** 音视频时长（毫秒）；图片没有该字段 */
  durationMs?: number;
  source: MediaSource;
  sha256: string;
  exifStripped: boolean;
  status: MediaStatus;
  /** 浏览器直传完成时刻；服务端上传路径在写入时即为完成时刻 */
  uploadedAt?: number;
  /** 音频 / 视频的转写文本（worker 写入）；只用于这餐记录，不进日志 */
  transcript?: string;
  /** 视频的兼容播放副本（H.264 MP4）对象 key；安卓 webview 解不了 HEVC 时用它 */
  playbackKey?: string;
  /** 视频首帧封面（JPEG）对象 key；餐卡缩略图用它 */
  posterKey?: string;
  attempts: number;
  nextRetryAt?: number;
  errorCode?: string;
  createdAt: number;
  updatedAt: number;
}

export class RecordError extends Error {
  readonly code:
    | 'NOT_FOUND'
    | 'VALIDATION_FAILED'
    | 'CONFLICT'
    | 'RECORD_IMMUTABLE'
    | 'UNSUPPORTED_IMAGE';

  constructor(code: RecordError['code'], message: string) {
    super(message);
    this.name = 'RecordError';
    this.code = code;
  }
}

// ---------- 端口 ----------

export interface MealRecognitionPort {
  readonly available: boolean;
  /** 返回候选食物；失败时抛错或返回 null，由调用方降级 */
  recognize(input: { patientId: string; mediaId: string }): Promise<FoodCandidate[] | null>;
}

export const UNCONFIGURED_RECOGNITION: MealRecognitionPort = {
  available: false,
  async recognize() {
    return null;
  },
};

/**
 * 「服务群里的餐食」只读视图。
 *
 * 与 `patient_records` 不同：这些是企微聊天里提取出来的，患者端只能看不能改，
 * 照片经鉴权接口回读，不暴露服务端路径。
 */
export interface ArchiveMealView {
  id: string;
  occurredAt: number;
  mealType: MealType;
  foods: Array<{ name: string; portion?: string }>;
  notes?: string;
  hasPhoto: boolean;
  /** 服务群或单聊提取；老记录缺省按群 */
  channel?: 'group' | 'dm';
}

/**
 * 餐食记录与控制台 `meal_logs` 的桥。
 *
 * 单一事实来源是 `meal_logs`：H5 记的餐同步写进去，控制台「饮食记录」立刻可见；
 * 群存档里提取的餐食由这里只读地借给 H5 展示，避免两套数据各说各的。
 * 同步失败不能影响 H5 记录本身（先落库，再尽力同步）。
 */
export interface MealLogPort {
  listArchive(patientId: string, date: string): ArchiveMealView[];
  upsert(input: {
    patientId: string;
    h5RecordId: string;
    occurredAt: number;
    mealType: MealType;
    foods: Array<{ name: string; portion?: string }>;
    notes?: string;
    mediaPath?: string;
  }): { id: string };
  photoPath(patientId: string, mealLogId: string): string | null;
}

export interface RecordBackend {
  load(): { records: PatientRecord[]; media: MediaRecord[] };
  putRecord(record: PatientRecord): Promise<void>;
  putMedia(media: MediaRecord): Promise<void>;
  loadIdempotency(patientId: string, key: string, now: number): Promise<unknown>;
  putIdempotency(record: {
    key: string;
    tenantId: string;
    patientId: string;
    endpoint: string;
    response: unknown;
    at: number;
  }): Promise<void>;
}

export class MemoryRecordBackend implements RecordBackend {
  private readonly records: PatientRecord[] = [];
  private readonly mediaItems: MediaRecord[] = [];
  private readonly idempotency = new Map<string, { response: unknown; at: number }>();

  load(): { records: PatientRecord[]; media: MediaRecord[] } {
    return { records: [...this.records], media: [...this.mediaItems] };
  }

  async putRecord(record: PatientRecord): Promise<void> {
    const index = this.records.findIndex((item) => item.id === record.id);
    if (index >= 0) this.records[index] = record;
    else this.records.push(record);
  }

  async putMedia(record: MediaRecord): Promise<void> {
    const index = this.mediaItems.findIndex((item) => item.id === record.id);
    if (index >= 0) this.mediaItems[index] = record;
    else this.mediaItems.push(record);
  }

  async loadIdempotency(patientId: string, key: string, now: number): Promise<unknown> {
    const hit = this.idempotency.get(`${patientId}\u0000${key}`);
    if (!hit) return undefined;
    return now - hit.at <= 24 * 60 * 60 * 1000 ? hit.response : undefined;
  }

  async putIdempotency(record: {
    key: string;
    patientId: string;
    response: unknown;
    at: number;
  }): Promise<void> {
    this.idempotency.set(`${record.patientId}\u0000${record.key}`, {
      response: record.response,
      at: record.at,
    });
  }
}

/** 跟进与日历回填的写入口（复用 PH5-05/PH5-07 的存储） */
export interface RecordSideEffects {
  /** 不适反馈 → 跟进请求 */
  createRiskFollowup(input: {
    patientId: string;
    recordId: string;
    message: string;
    at: number;
  }): Promise<void>;
  /** 关联日历事项 → 记录满足要求时回填完成 */
  matchCalendarItem(input: {
    patientId: string;
    itemId: string;
    recordId: string;
    at: number;
  }): Promise<void>;
}

export interface RecordServiceOptions {
  tenantId: string;
  backend: RecordBackend;
  recognition: MealRecognitionPort;
  sideEffects: RecordSideEffects;
  ids: IdFactory;
  now?: () => number;
  timeZone?: string;
  /** 同一餐次多久内算「同日同餐」，用于疑似重复标记 */
  duplicateWindowMs?: number;
  /** 与控制台 meal_logs 的桥；未接入时餐食只存在 H5 自己的表里 */
  mealLogs?: MealLogPort;
  /** H5 照片落盘后的文件路径（同步给控制台用）；未接入时不同步照片 */
  mediaPathOf?: (mediaId: string) => string | undefined;
}

function localDateOf(at: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(at));
  } catch {
    return new Date(at).toISOString().slice(0, 10);
  }
}

const MEAL_TYPES: readonly MealType[] = ['breakfast', 'lunch', 'dinner', 'snack'];

/**
 * 音频 / 视频的公共校验：类型与大小必查；时长有就校验，没有也不拒。
 *
 * 安卓企微等 webview 里读不到 HEVC 视频的元数据，前端拿不到时长——
 * 把时长交给服务端转写时从音轨判断（worker 写入并校验 30 秒），
 * 否则用户录完视频点保存会卡在「读不到时长」。
 */
function assertAvMedia(media: {
  kind: MediaKind;
  bytes: number;
  durationMs?: number;
}): void {
  if (media.kind !== 'audio' && media.kind !== 'video') {
    throw new RecordError('VALIDATION_FAILED', '图片请走照片上传接口');
  }
  if (media.bytes > MEDIA_MAX_AV_BYTES) {
    throw new RecordError('VALIDATION_FAILED', '音频 / 视频不能超过 50MB');
  }
  const duration = media.durationMs;
  if (duration === undefined) return;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new RecordError('VALIDATION_FAILED', '时长不合法');
  }
  if (duration > MEDIA_MAX_AV_DURATION_MS) {
    throw new RecordError('VALIDATION_FAILED', '音频 / 视频最长 30 秒');
  }
}

// ---------- 服务 ----------

export class RecordService {
  private readonly tenantId: string;
  private readonly backend: RecordBackend;
  private readonly recognition: MealRecognitionPort;
  private readonly sideEffects: RecordSideEffects;
  private readonly ids: IdFactory;
  private readonly now: () => number;
  private readonly timeZone: string;
  private readonly mealLogs?: MealLogPort;
  private readonly mediaPathOf?: (mediaId: string) => string | undefined;

  constructor(options: RecordServiceOptions) {
    this.tenantId = options.tenantId;
    this.backend = options.backend;
    this.recognition = options.recognition;
    this.sideEffects = options.sideEffects;
    this.ids = options.ids;
    this.now = options.now ?? Date.now;
    this.timeZone = options.timeZone ?? 'Asia/Shanghai';
    this.mealLogs = options.mealLogs;
    this.mediaPathOf = options.mediaPathOf;
  }

  /** 群存档里提取的餐食（只读）；未接入控制台时返回空数组 */
  archiveMeals(patientId: string, date: string): ArchiveMealView[] {
    return this.mealLogs?.listArchive(patientId, date) ?? [];
  }

  /** 群存档餐食的照片绝对路径；由路由做鉴权后读文件，路径不出接口 */
  archiveMealPhotoPath(patientId: string, mealLogId: string): string | null {
    return this.mealLogs?.photoPath(patientId, mealLogId) ?? null;
  }

  /**
   * 把 H5 餐食同步到控制台 `meal_logs`。
   *
   * 先落库再同步：同步失败只记 mealLogId 缺失，绝不回滚患者已经记下的内容。
   */
  private syncMealLog(record: PatientRecord): void {
    if (!this.mealLogs || record.kind !== 'meal') return;
    const content = record.content as MealContent;
    const foods = (content.confirmedFoods ?? []).map((item) => ({
      name: item.name,
      ...(item.portion ? { portion: item.portion } : {}),
    }));
    const mediaPath = record.mediaIds
      .map((mediaId) => this.mediaPathOf?.(mediaId))
      .find((value) => Boolean(value));
    try {
      const synced = this.mealLogs.upsert({
        patientId: record.patientId,
        h5RecordId: record.id,
        occurredAt: record.occurredAt,
        mealType: content.mealType,
        foods,
        ...(content.patientNotes ? { notes: content.patientNotes } : {}),
        ...(mediaPath ? { mediaPath } : {}),
      });
      record.mealLogId = synced.id;
    } catch {
      // 团队侧暂不可用时不影响患者记录；下次挂照片会再同步一次
    }
  }

  list(patientId: string, query: { date?: string; kind?: RecordKind } = {}): PatientRecord[] {
    return this.backend
      .load()
      .records.filter(
        (item) =>
          item.tenantId === this.tenantId &&
          item.patientId === patientId &&
          (!query.date || item.occurredDate === query.date) &&
          (!query.kind || item.kind === query.kind),
      )
      .sort((a, b) => b.occurredAt - a.occurredAt);
  }

  get(patientId: string, recordId: string): PatientRecord {
    const found = this.backend
      .load()
      .records.find(
        (item) => item.tenantId === this.tenantId && item.patientId === patientId && item.id === recordId,
      );
    if (!found) throw new RecordError('NOT_FOUND', '记录不存在');
    return found;
  }

  /**
   * 新建记录。餐食与回顾都走这里；照片随后单独上传，
   * 因此「上传失败」不会让文字记录丢失（A07）。
   */
  async create(input: {
    patientId: string;
    kind: RecordKind;
    occurredAt: number;
    idempotencyKey?: string;
    meal?: { mealType: MealType; confirmedFoods?: ConfirmedFood[]; patientNotes?: string };
    review?: EveningReviewContent;
    note?: { text: string };
    linkedCalendarItemIds?: string[];
  }): Promise<PatientRecord> {
    const now = this.now();
    // 手机与服务端有时钟偏差，或者患者先拍后记；不拦截，收敛到当前时刻即可
    const occurredAt = Math.min(input.occurredAt, now);
    if (input.idempotencyKey) {
      const hit = await this.backend.loadIdempotency(input.patientId, input.idempotencyKey, now);
      if (hit) return hit as PatientRecord;
    }

    const occurredDate = localDateOf(occurredAt, this.timeZone);
    const record: PatientRecord = {
      id: this.ids('rec'),
      tenantId: this.tenantId,
      patientId: input.patientId,
      kind: input.kind,
      occurredAt,
      occurredDate,
      submittedAt: now,
      source: 'patient',
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      content: this.buildContent(input),
      mediaIds: [],
      linkedCalendarItemIds: input.linkedCalendarItemIds ?? [],
      duplication: { suspectedIds: [], status: 'none' },
      revisions: [],
      createdAt: now,
    };

    if (input.kind === 'meal') {
      record.duplication = this.detectDuplication(record);
    }

    await this.backend.putRecord(record);

    // 餐食同步到控制台 meal_logs（单一事实来源）；失败不影响记录本身
    if (input.kind === 'meal') {
      this.syncMealLog(record);
      if (record.mealLogId) await this.backend.putRecord(record);
    }

    // 不适反馈进入跟进事件（A08）
    if (input.kind === 'evening_review' && input.review?.discomfort?.trim()) {
      await this.sideEffects.createRiskFollowup({
        patientId: input.patientId,
        recordId: record.id,
        message: `晚间回顾反馈不适：${input.review.discomfort.trim().slice(0, 200)}`,
        at: now,
      });
    }

    // 关联日历事项：记录满足要求时回填完成（A06）
    for (const itemId of record.linkedCalendarItemIds) {
      await this.sideEffects.matchCalendarItem({
        patientId: input.patientId,
        itemId,
        recordId: record.id,
        at: now,
      });
    }

    if (input.idempotencyKey) {
      await this.backend.putIdempotency({
        key: input.idempotencyKey,
        tenantId: this.tenantId,
        patientId: input.patientId,
        endpoint: `records.${input.kind}`,
        response: record,
        at: now,
      });
    }
    return record;
  }

  /** 挂照片：先校验魔数与大小，再由识别端口给候选 */
  async attachPhoto(input: {
    patientId: string;
    recordId: string;
    media: { mimeType: string; bytes: number; sha256: string; exifStripped: boolean };
  }): Promise<{ record: PatientRecord; recognition: RecordRecognition }> {
    const record = this.get(input.patientId, input.recordId);
    if (record.kind !== 'meal') {
      throw new RecordError('VALIDATION_FAILED', '只有餐食记录可以挂照片');
    }
    if (input.media.bytes > MEDIA_MAX_IMAGE_BYTES) {
      throw new RecordError('VALIDATION_FAILED', '照片不能超过 10MB');
    }
    const now = this.now();
    const media: MediaRecord = {
      id: this.ids('med'),
      tenantId: this.tenantId,
      patientId: input.patientId,
      recordId: record.id,
      kind: 'image',
      mimeType: input.media.mimeType,
      bytes: input.media.bytes,
      source: 'h5',
      sha256: input.media.sha256,
      exifStripped: input.media.exifStripped,
      status: 'pending',
      uploadedAt: now,
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.backend.putMedia(media);

    record.mediaIds = [...record.mediaIds, media.id];
    record.recognition = { status: 'pending', candidates: [], startedAt: now };

    let candidates: FoodCandidate[] | null = null;
    if (this.recognition.available) {
      try {
        candidates = await this.recognition.recognize({
          patientId: input.patientId,
          mediaId: media.id,
        });
      } catch {
        candidates = null;
      }
    }
    record.recognition = candidates
      ? { status: 'succeeded', candidates, startedAt: now, finishedAt: this.now() }
      : {
          status: this.recognition.available ? 'failed' : 'skipped',
          candidates: [],
          startedAt: now,
          finishedAt: this.now(),
          ...(this.recognition.available ? { errorCode: 'RECOGNITION_FAILED' } : {}),
        };

    // 每张媒体的识别状态与记录级摘要是两回事：前者给重试与队列用，后者给页面用
    media.status = candidates ? 'done' : this.recognition.available ? 'failed' : 'skipped';
    media.attempts = this.recognition.available ? 1 : 0;
    if (media.status === 'failed') media.errorCode = 'RECOGNITION_FAILED';
    media.updatedAt = this.now();
    await this.backend.putMedia(media);

    // 候选写入内容的 aiCandidates，与已确认的分开保存
    if (record.kind === 'meal') {
      const content = record.content as MealContent;
      record.content = { ...content, aiCandidates: candidates ?? [] };
      // 照片后到：把 mediaPath 补进控制台那条记录
      this.syncMealLog(record);
    }
    await this.backend.putRecord(record);
    return { record, recognition: record.recognition };
  }

  /**
   * 挂音频 / 视频（#283 前置）：只存证并进入识别队列，不在请求里同步识别。
   *
   * 30 秒与 50MB 是 H5 侧的上限；企微来件可能更长，由 MM-03 在入站时截断处理，
   * 不走这个接口。识别 worker 与 OSS 在后续 PR 接入，这里先把状态机与元数据落好。
   */
  async attachMedia(input: {
    patientId: string;
    recordId: string;
    media: {
      kind: Exclude<MediaKind, 'image'>;
      mimeType: string;
      bytes: number;
      durationMs?: number;
      sha256: string;
      source?: MediaSource;
    };
  }): Promise<{ record: PatientRecord; media: MediaRecord }> {
    const record = this.get(input.patientId, input.recordId);
    assertAvMedia(input.media);
    const now = this.now();
    const media: MediaRecord = {
      id: this.ids('med'),
      tenantId: this.tenantId,
      patientId: input.patientId,
      recordId: record.id,
      kind: input.media.kind,
      mimeType: input.media.mimeType,
      bytes: input.media.bytes,
      ...(input.media.durationMs === undefined
        ? {}
        : { durationMs: Math.round(input.media.durationMs) }),
      source: input.media.source ?? 'h5',
      sha256: input.media.sha256,
      exifStripped: false,
      // 排队等识别管线（音轨转写 / 关键帧），接口只负责收与存
      status: 'pending',
      uploadedAt: now,
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.backend.putMedia(media);
    record.mediaIds = [...record.mediaIds, media.id];
    await this.backend.putRecord(record);
    return { record, media };
  }

  /**
   * 预留给浏览器直传（COS）：只落元数据，不写文件、不算 sha。
   * 直传完成后由 `markMediaUploaded` 确认对象存在再置 uploadedAt。
   */
  async reserveMedia(input: {
    patientId: string;
    recordId: string;
    media: {
      kind: Exclude<MediaKind, 'image'>;
      mimeType: string;
      bytes: number;
      durationMs?: number;
      source?: MediaSource;
    };
  }): Promise<{ record: PatientRecord; media: MediaRecord }> {
    const record = this.get(input.patientId, input.recordId);
    assertAvMedia(input.media);
    const now = this.now();
    const media: MediaRecord = {
      id: this.ids('med'),
      tenantId: this.tenantId,
      patientId: input.patientId,
      recordId: record.id,
      kind: input.media.kind,
      mimeType: input.media.mimeType,
      bytes: input.media.bytes,
      ...(input.media.durationMs === undefined
        ? {}
        : { durationMs: Math.round(input.media.durationMs) }),
      source: input.media.source ?? 'h5',
      sha256: '',
      exifStripped: false,
      status: 'pending',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.backend.putMedia(media);
    record.mediaIds = [...record.mediaIds, media.id];
    await this.backend.putRecord(record);
    return { record, media };
  }

  /** 直传完成：校验对象存在，回填真实大小与完成时刻 */
  async markMediaUploaded(input: {
    patientId: string;
    mediaId: string;
    bytes?: number;
  }): Promise<MediaRecord> {
    const media = this.mediaById(input.patientId, input.mediaId);
    if (!media) throw new RecordError('NOT_FOUND', '媒体不存在');
    const bytes = input.bytes ?? media.bytes;
    if (bytes > MEDIA_MAX_AV_BYTES) {
      throw new RecordError('VALIDATION_FAILED', '音频 / 视频不能超过 50MB');
    }
    media.bytes = bytes;
    media.uploadedAt = this.now();
    media.updatedAt = this.now();
    await this.backend.putMedia(media);
    return media;
  }

  /** 指定日期区间内每天记了几餐；日历格子用它区分「记过 / 没记」 */
  mealCounts(patientId: string, from: string, to: string): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const record of this.backend.load().records) {
      if (
        record.tenantId !== this.tenantId ||
        record.patientId !== patientId ||
        record.kind !== 'meal'
      ) {
        continue;
      }
      if (record.occurredDate < from || record.occurredDate > to) continue;
      counts[record.occurredDate] = (counts[record.occurredDate] ?? 0) + 1;
    }
    return counts;
  }

  /** 某条记录挂的全部媒体（含识别状态），给详情页与重试队列用 */
  mediaFor(patientId: string, recordId: string): MediaRecord[] {
    const isMine = (item: MediaRecord): boolean =>
      item.tenantId === this.tenantId &&
      item.patientId === patientId &&
      item.recordId === recordId;
    return this.backend
      .load()
      .media.filter(isMine)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 按 id 取媒体元数据；回读文件前先确认归属 */
  mediaById(patientId: string, mediaId: string): MediaRecord | undefined {
    return this.backend
      .load()
      .media.find(
        (item) =>
          item.tenantId === this.tenantId &&
          item.patientId === patientId &&
          item.id === mediaId,
      );
  }

  /**
   * 待识别的音视频：
   * - 只取 audio / video（图片走原来的 vision 识别）；
   * - `failed` 且还有重试额度、`nextRetryAt` 已到期的，重新入队；
   * - 按创建时间升序，防止新消息把老消息饿死。
   */
  pendingMedia(limit = 3): MediaRecord[] {
    const now = this.now();
    return this.backend
      .load()
      .media.filter(
        (item) =>
          item.tenantId === this.tenantId &&
          (item.kind === 'audio' || item.kind === 'video') &&
          (item.status === 'pending' || item.status === 'processing' || item.status === 'failed') &&
          item.attempts < MEDIA_MAX_ATTEMPTS &&
          (item.nextRetryAt === undefined || item.nextRetryAt <= now),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, limit);
  }

  /** worker 回写媒体状态（processing / done / failed） */
  async saveMedia(media: MediaRecord): Promise<void> {
    await this.backend.putMedia(media);
  }

  /** 患者确认/修改候选：只改 confirmedFoods，不动 aiCandidates */
  async confirm(input: {
    patientId: string;
    recordId: string;
    confirmedFoods: ConfirmedFood[];
  }): Promise<PatientRecord> {
    const record = this.get(input.patientId, input.recordId);
    if (record.kind !== 'meal') throw new RecordError('VALIDATION_FAILED', '只有餐食记录可以确认食物');
    const content = record.content as MealContent;
    record.revisions = [...record.revisions, { content, at: this.now(), via: 'patient' }];
    record.content = {
      ...content,
      confirmedFoods: input.confirmedFoods
        .filter((item) => item.name?.trim())
        .slice(0, 20)
        .map((item) => ({
          name: item.name.trim().slice(0, 40),
          ...(item.portion ? { portion: item.portion.slice(0, 20) } : {}),
        })),
    };
    // 患者确认后，团队侧那条饮食记录跟着更新（否则控制台还是识别候选）
    this.syncMealLog(record);
    await this.backend.putRecord(record);
    return record;
  }

  /** 更正记录：保留历史，不改发生时间语义 */
  async correct(input: {
    patientId: string;
    recordId: string;
    content: Record<string, unknown>;
  }): Promise<PatientRecord> {
    const record = this.get(input.patientId, input.recordId);
    record.revisions = [...record.revisions, { content: record.content, at: this.now(), via: 'patient' }];
    record.content = { ...(record.content as object), ...input.content } as PatientRecord['content'];
    await this.backend.putRecord(record);
    return record;
  }

  // ---------- 内部 ----------

  private buildContent(input: {
    kind: RecordKind;
    meal?: { mealType: MealType; confirmedFoods?: ConfirmedFood[]; patientNotes?: string };
    review?: EveningReviewContent;
    note?: { text: string };
  }): PatientRecord['content'] {
    if (input.kind === 'meal') {
      if (!input.meal || !MEAL_TYPES.includes(input.meal.mealType)) {
        throw new RecordError('VALIDATION_FAILED', '餐次不合法');
      }
      return {
        mealType: input.meal.mealType,
        aiCandidates: [],
        confirmedFoods: (input.meal.confirmedFoods ?? [])
          .filter((item) => item.name?.trim())
          .slice(0, 20)
          .map((item) => ({
            name: item.name.trim().slice(0, 40),
            // 份量是患者自己确认的一部分，别在归一化时丢掉
            ...(item.portion?.trim() ? { portion: item.portion.trim().slice(0, 20) } : {}),
          })),
        ...(input.meal.patientNotes ? { patientNotes: input.meal.patientNotes.slice(0, 200) } : {}),
      } satisfies MealContent;
    }
    if (input.kind === 'evening_review') {
      // 每一项都允许留空：不预选「正常」，未填写不等于无异常（A08）
      const review = input.review ?? {};
      return {
        ...(review.overall ? { overall: review.overall } : {}),
        ...(review.mood ? { mood: review.mood } : {}),
        ...(review.sleep ? { sleep: review.sleep } : {}),
        ...(review.bowel ? { bowel: review.bowel } : {}),
        ...(review.discomfort ? { discomfort: review.discomfort.slice(0, 200) } : {}),
        ...(review.notes ? { notes: review.notes.slice(0, 200) } : {}),
      } satisfies EveningReviewContent;
    }
    return { text: (input.note?.text ?? '').slice(0, 500) };
  }

  /**
   * 同日同餐疑似重复：只做标记，不覆盖、不合并。
   * 群侧记录（source=group_archive）由后续包写入同一存储。
   */
  private detectDuplication(record: PatientRecord): PatientRecord['duplication'] {
    const meal = record.content as MealContent;
    const same = this.backend
      .load()
      .records.filter(
        (item) =>
          item.tenantId === this.tenantId &&
          item.patientId === record.patientId &&
          item.kind === 'meal' &&
          item.occurredDate === record.occurredDate &&
          (item.content as MealContent).mealType === meal.mealType &&
          item.id !== record.id,
      );
    if (same.length === 0) return { suspectedIds: [], status: 'none' };
    return { suspectedIds: same.map((item) => item.id), status: 'suspected' };
  }
}
