/**
 * 语音转写 worker（MM-01）：口述音频 → 转写文本，失败有界重试。
 *
 * 不联网：ASR 与 ffmpeg 都是注入的假实现。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { idFactory } from '../src/p1/ids.ts';
import {
  MEDIA_MAX_ATTEMPTS,
  MemoryRecordBackend,
  RecordService,
} from '../src/p1/patient-h5-record.ts';
import type { MediaRecord, RecordServiceOptions } from '../src/p1/patient-h5-record.ts';
import { MediaRecognitionWorker, WorkerError } from '../src/p1/media-worker.ts';
import type { MediaRecognitionDeps } from '../src/p1/media-worker.ts';
import { FfmpegAudioExtractor } from '../plugins/zhiban-patient-h5/audio-transcode.ts';

const NOW = 1_700_000_000_000;

function media(overrides: Partial<MediaRecord> = {}): MediaRecord {
  return {
    id: 'med_voice_1',
    tenantId: 'tn',
    patientId: 'pat_a',
    recordId: 'rec_1',
    kind: 'audio',
    mimeType: 'audio/webm',
    bytes: 1024,
    durationMs: 8000,
    source: 'h5',
    sha256: '',
    exifStripped: false,
    status: 'pending',
    attempts: 0,
    createdAt: NOW - 1000,
    updatedAt: NOW - 1000,
    ...overrides,
  };
}

function harness(options: {
  items?: MediaRecord[];
  bytes?: Buffer | undefined;
  transcript?: string | (() => Promise<string>);
  now?: number;
  saveFacts?: (input: { facts: Array<{ metric: string; value: number }> }) => void;
} = {}) {
  let now = options.now ?? NOW;
  const saved: MediaRecord[] = [];
  const logs: string[] = [];
  const pending = options.items ?? [media()];
  const transcript = options.transcript ?? '今天中午吃了红烧肉和一碗米饭';
  const deps: MediaRecognitionDeps = {
    now: () => now,
    pending: (limit) => pending.filter((item) => item.attempts < MEDIA_MAX_ATTEMPTS).slice(0, limit),
    storage: {
      async get() {
        return 'bytes' in options ? options.bytes : Buffer.from('fake-webm-bytes');
      },
    },
    extractor: {
      async available() {
        return true;
      },
      async extract() {
        return { audio: Buffer.alloc(2_048, 1), format: 'wav' as const };
      },
    },
    recognizer: {
      async transcribe() {
        return typeof transcript === 'function' ? await transcript() : transcript;
      },
    },
    save: async (item) => {
      saved.push({ ...item });
      const index = pending.findIndex((entry) => entry.id === item.id);
      if (index >= 0) pending[index] = { ...item };
    },
    ...(options.saveFacts ? { saveFacts: options.saveFacts } : {}),
    log: (line) => logs.push(line),
  };
  const worker = new MediaRecognitionWorker(deps);
  return { worker, saved, logs, pending, advance: (ms: number) => { now += ms; } };
}

test('转写成功：写 transcript、状态 done、attempts 加一，日志不含正文', async () => {
  const h = harness();
  const result = await h.worker.tick();
  assert.deepEqual(result, { processed: 1, failed: 0 });
  const final = h.saved[h.saved.length - 1]!;
  assert.equal(final.status, 'done');
  assert.equal(final.transcript, '今天中午吃了红烧肉和一碗米饭');
  assert.equal(final.attempts, 1);
  assert.equal(final.errorCode, undefined);
  assert.match(h.logs.join('\n'), /转写完成/);
  assert.equal(h.logs.join('\n').includes('红烧肉'), false, '日志不含转写正文');
});

test('转写失败：状态 failed、记错误码、30 秒后重试', async () => {
  const h = harness({
    transcript: async () => {
      const error = new Error('timeout') as Error & { code: string };
      error.code = 'ASR_TIMEOUT';
      throw error;
    },
  });
  const result = await h.worker.tick();
  assert.deepEqual(result, { processed: 1, failed: 1 });
  const final = h.saved[h.saved.length - 1]!;
  assert.equal(final.status, 'failed');
  assert.equal(final.errorCode, 'ASR_TIMEOUT');
  assert.equal(final.attempts, 1);
  assert.equal(final.nextRetryAt, NOW + 30_000);
  assert.match(h.logs.join('\n'), /转写失败/);
});

test('前端没给时长：从 WAV 实际长度补齐；超过 30 秒直接判失败不重试', async () => {
  const short = harness({ items: [media({ durationMs: undefined })] });
  await short.worker.tick();
  assert.equal(short.saved.at(-1)?.status, 'done');
  assert.equal(short.saved.at(-1)?.durationMs, 64, '2048 字节 / 32KB 每秒');

  const long = harness({ items: [media({ durationMs: undefined })] });
  long.worker = new MediaRecognitionWorker({
    now: () => NOW,
    pending: () => [media({ durationMs: undefined })],
    storage: { get: async () => Buffer.alloc(32_000 * 31, 1) },
    extractor: {
      available: async () => true,
      extract: async () => ({ audio: Buffer.alloc(32_000 * 31, 1), format: 'wav' as const }),
    },
    recognizer: { transcribe: async () => 'x' },
    save: async (item) => {
      long.saved.push({ ...item });
    },
  });
  await long.worker.tick();
  const final = long.saved.at(-1)!;
  assert.equal(final.status, 'failed');
  assert.equal(final.errorCode, 'MEDIA_TOO_LONG');
  assert.equal(final.attempts, MEDIA_MAX_ATTEMPTS);
  assert.equal(final.nextRetryAt, undefined);
});

test('转写里提到血糖/血压时写入慢病档案；写入失败不影响媒体状态', async () => {
  const facts: Array<{ metric: string; value: number }> = [];
  const h = harness({
    transcript: '这是我中午的牛肉面，然后餐后血糖8.8。',
    saveFacts: (input) => {
      facts.push(...input.facts);
    },
  });
  await h.worker.tick();
  assert.deepEqual(facts, [{ metric: 'glucose', value: 8.8, context: '餐后' }]);
  assert.equal(h.saved.at(-1)?.status, 'done');

  const failing = harness({
    transcript: '餐后血糖8.8',
    saveFacts: () => {
      throw new Error('CHRONIC_WRITE_FAILED');
    },
  });
  await failing.worker.tick();
  assert.equal(failing.saved.at(-1)?.status, 'done');
});

test('视频先转 H.264 副本再转写：playbackKey 落库；转码失败不影响转写', async () => {
  const puts: Array<{ key: string; bytes: number; type?: string }> = [];
  const calls: Buffer[] = [];
  const base = media({ kind: 'video', mimeType: 'video/mp4', durationMs: 5000 });
  const worker = new MediaRecognitionWorker({
    now: () => NOW,
    pending: () => [base],
    storage: {
      get: async () => Buffer.from('original-hevc'),
      put: async (key, data, type) => {
        puts.push({ key, bytes: data.length, ...(type ? { type } : {}) });
      },
    },
    transcoder: {
      async toH264Mp4(input) {
        calls.push(input);
        return Buffer.alloc(4_096, 1);
      },
      async firstFrameJpeg() {
        return Buffer.alloc(1_024, 2);
      },
    },
    extractor: {
      available: async () => true,
      extract: async () => ({ audio: Buffer.alloc(2_048, 1), format: 'wav' as const }),
    },
    recognizer: { transcribe: async () => '中午吃了牛肉面' },
    save: async () => undefined,
  });
  await worker.tick();
  assert.deepEqual(puts, [
    { key: 'med_voice_1-h264.mp4', bytes: 4_096, type: 'video/mp4' },
    { key: 'med_voice_1-poster.jpg', bytes: 1_024, type: 'image/jpeg' },
  ]);
  assert.equal(calls[0]?.toString(), 'original-hevc');

  // 转码失败：转写照常完成
  const tolerant = new MediaRecognitionWorker({
    now: () => NOW,
    pending: () => [base],
    storage: { get: async () => Buffer.from('x') },
    transcoder: {
      async toH264Mp4() {
        throw new WorkerError('TRANSCODE_EMPTY', 'empty');
      },
    },
    extractor: {
      available: async () => true,
      extract: async () => ({ audio: Buffer.alloc(2_048, 1), format: 'wav' as const }),
    },
    recognizer: { transcribe: async () => '牛肉面' },
    save: async () => undefined,
  });
  const result = await tolerant.tick();
  assert.deepEqual(result, { processed: 1, failed: 0 });
});

test('输入本身有问题（例如视频没人声）不再重试，避免反复花钱', async () => {
  const h = harness({
    transcript: async () => {
      const error = new Error('audio data empty') as Error & { code: string };
      error.code = 'ASR_FailedOperation.ErrorRecognize';
      throw error;
    },
  });
  await h.worker.tick();
  const final = h.saved[h.saved.length - 1]!;
  assert.equal(final.status, 'failed');
  assert.equal(final.errorCode, 'ASR_FailedOperation.ErrorRecognize');
  assert.equal(final.attempts, MEDIA_MAX_ATTEMPTS);
  assert.equal(final.nextRetryAt, undefined);
});

test('第 3 次仍失败：不再排重试；识别为空也算失败', async () => {
  const h = harness({ items: [media({ attempts: 2 })], transcript: '' });
  await h.worker.tick();
  const final = h.saved[h.saved.length - 1]!;
  assert.equal(final.status, 'failed');
  assert.equal(final.errorCode, 'EMPTY_TRANSCRIPT');
  assert.equal(final.attempts, 3);
  assert.equal(final.nextRetryAt, undefined);
});

test('媒体文件不存在 / 抽取失败：错误码可见，不静默', async () => {
  const missing = harness({ bytes: undefined });
  await missing.worker.tick();
  assert.equal(missing.saved.at(-1)?.errorCode, 'MEDIA_NOT_FOUND');

  const extractFail = harness();
  extractFail.worker = new MediaRecognitionWorker({
    now: () => NOW,
    pending: () => [media()],
    storage: { get: async () => Buffer.from('x') },
    extractor: {
      available: async () => true,
      extract: async () => {
        throw new WorkerError('FFMPEG_FAILED', 'bad input');
      },
    },
    recognizer: { transcribe: async () => 'x' },
    save: async (item) => {
      extractFail.saved.push({ ...item });
    },
  });
  await extractFail.worker.tick();
  assert.equal(extractFail.saved.at(-1)?.errorCode, 'FFMPEG_FAILED');
});

// ---------- 服务层：待识别队列 ----------

function setupService() {
  let now = NOW;
  const backend = new MemoryRecordBackend();
  const options: RecordServiceOptions = {
    tenantId: 'tn',
    backend,
    recognition: { available: false, async recognize() { return null; } },
    sideEffects: { async createRiskFollowup() {}, async matchCalendarItem() {} },
    ids: idFactory(() => now),
    now: () => now,
  };
  const service = new RecordService(options);
  return { service, advance: (ms: number) => { now += ms; } };
}

test('pendingMedia：只取音视频、按尝试次数与重试时间过滤', async () => {
  const { service, advance } = setupService();
  const record = await service.create({
    patientId: 'pat_a',
    kind: 'meal',
    occurredAt: NOW - 60_000,
    meal: { mealType: 'lunch' },
  });
  const audio = await service.attachMedia({
    patientId: 'pat_a',
    recordId: record.id,
    media: { kind: 'audio', mimeType: 'audio/webm', bytes: 10, durationMs: 5000, sha256: '' },
  });
  await service.attachPhoto({
    patientId: 'pat_a',
    recordId: record.id,
    media: { mimeType: 'image/jpeg', bytes: 10, sha256: 'x', exifStripped: true },
  });

  const pending = service.pendingMedia();
  assert.deepEqual(pending.map((item) => item.id), [audio.media.id]);

  // 失败但还没到重试时间：不取
  const failed = {
    ...audio.media,
    status: 'failed' as const,
    attempts: 1,
    nextRetryAt: NOW + 30_000,
  };
  await service.saveMedia(failed);
  assert.equal(service.pendingMedia().length, 0);
  advance(30_000);
  assert.equal(service.pendingMedia().length, 1);

  // 用尽次数：不再取
  await service.saveMedia({ ...failed, attempts: MEDIA_MAX_ATTEMPTS, nextRetryAt: NOW });
  assert.equal(service.pendingMedia().length, 0);
});

// ---------- ffmpeg 封装 ----------

test('音频抽取：已是 ASR 格式直接透传，WebM 视频走 ffmpeg 转 16k 单声道 WAV', async () => {
  const calls: string[][] = [];
  const extractor = new FfmpegAudioExtractor({
    runner: async (args, input) => {
      calls.push(args);
      if (args[0] === '-version') return Buffer.from('ffmpeg version');
      assert.equal(input.toString(), 'webm');
      return Buffer.alloc(2_048, 7);
    },
  });
  assert.equal(await extractor.available(), true);

  const wav = await extractor.extract(Buffer.from('already-wav'), 'audio/wav');
  assert.equal(wav.format, 'wav');
  assert.equal(calls.length, 1, '透传不调用 ffmpeg');

  const converted = await extractor.extract(Buffer.from('webm'), 'video/webm');
  assert.equal(converted.format, 'wav');
  const joined = calls[1]!.join(' ');
  assert.match(joined, /-vn -ac 1 -ar 16000 -f wav pipe:1/);
});

test('视频转码：输出 H.264 + faststart，结果过小视为失败', async () => {
  const calls: string[][] = [];
  const { FfmpegMediaTranscoder } = await import('../plugins/zhiban-patient-h5/audio-transcode.ts');
  const transcoder = new FfmpegMediaTranscoder({
    runner: async (args) => {
      calls.push(args);
      return Buffer.alloc(4_096, 1);
    },
  });
  const mp4 = await transcoder.toH264Mp4(Buffer.from('hevc'));
  assert.equal(mp4.length, 4_096);
  const joined = calls[0]!.join(' ');
  assert.match(joined, /-c:v libx264/);
  assert.match(joined, /-movflags \+faststart/);
  assert.match(joined, /-f mp4 pipe:1/);

  // 首帧封面
  const posters: string[][] = [];
  const poster = new FfmpegMediaTranscoder({
    runner: async (args) => {
      posters.push(args);
      return Buffer.alloc(1_024, 1);
    },
  });
  const jpeg = await poster.firstFrameJpeg(Buffer.from('hevc'));
  assert.equal(jpeg.length, 1_024);
  assert.match(posters[0]!.join(' '), /-frames:v 1/);
  assert.match(posters[0]!.join(' '), /-f mjpeg pipe:1/);
  const noPoster = new FfmpegMediaTranscoder({ runner: async () => Buffer.alloc(10) });
  await assert.rejects(
    () => noPoster.firstFrameJpeg(Buffer.from('x')),
    (error: unknown) => error instanceof WorkerError && error.code === 'POSTER_EMPTY',
  );

  const empty = new FfmpegMediaTranscoder({ runner: async () => Buffer.alloc(10) });
  await assert.rejects(
    () => empty.toH264Mp4(Buffer.from('x')),
    (error: unknown) => error instanceof WorkerError && error.code === 'TRANSCODE_EMPTY',
  );
});

test('音频抽取：ffmpeg 不可用时 available=false；抽不出音轨报 EXTRACT_EMPTY', async () => {
  const missing = new FfmpegAudioExtractor({
    runner: async () => {
      throw new WorkerError('FFMPEG_UNAVAILABLE', 'not found');
    },
  });
  assert.equal(await missing.available(), false);

  const empty = new FfmpegAudioExtractor({
    runner: async () => Buffer.alloc(0),
  });
  await assert.rejects(
    () => empty.extract(Buffer.from('webm'), 'video/webm'),
    (error: unknown) => error instanceof WorkerError && error.code === 'EXTRACT_EMPTY',
  );
});
