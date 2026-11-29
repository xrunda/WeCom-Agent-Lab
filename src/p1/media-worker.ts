/**
 * 音视频识别 worker（MM-01 第一版：只做口述转写）。
 *
 * 患者在 H5 里录一段语音或视频，说说这餐吃了什么——第一版不抽帧、不做菜名结构化，
 * 只把话转成文字（`media.transcript`），让记录页能把「你说的」显示给患者确认。
 * 菜名抽取用模型做，后续单独接入；这里先把「听得见」跑通。
 *
 * 失败有界重试（`MEDIA_MAX_ATTEMPTS`），退避 30s / 2min；用尽后停在 `failed`，
 * 错误码可见，不静默丢。日志只记媒体 id 尾号与错误码，不记转写正文。
 */
import type { MediaRecord } from './patient-h5-record.ts';
import { MEDIA_MAX_ATTEMPTS } from './patient-h5-record.ts';
import { extractTranscriptFacts } from './transcript-facts.ts';
import type { TranscriptFact } from './transcript-facts.ts';

export type TranscriptFormat = 'wav' | 'mp3' | 'amr' | 'm4a' | 'aac' | 'ogg-opus' | 'pcm';

export interface ExtractedAudio {
  audio: Buffer;
  format: TranscriptFormat;
}

export interface AudioExtractor {
  /** ffmpeg 不可用时返回 false，worker 不启动 */
  available(): Promise<boolean>;
  extract(input: Buffer, mimeType: string): Promise<ExtractedAudio>;
}

export interface TranscriptRecognizer {
  transcribe(audio: Buffer, format: TranscriptFormat): Promise<string>;
}

export interface MediaRecognitionDeps {
  now: () => number;
  pending(limit: number): MediaRecord[];
  storage: {
    get(key: string): Promise<Buffer | undefined>;
    put?(key: string, data: Buffer, contentType?: string): Promise<void>;
  };
  /** 视频转 H.264 副本与首帧封面；失败不影响转写 */
  transcoder?: {
    toH264Mp4(input: Buffer): Promise<Buffer>;
    firstFrameJpeg?(input: Buffer): Promise<Buffer>;
  };
  extractor: AudioExtractor;
  recognizer: TranscriptRecognizer;
  save(media: MediaRecord): Promise<void>;
  /** 转写完成后把体征写入慢病档案；失败只记日志，不影响媒体状态 */
  saveFacts?(input: {
    patientId: string;
    mediaId: string;
    recordId?: string;
    measuredAt: number;
    facts: TranscriptFact[];
  }): Promise<void> | void;
  /** 只允许写一行不含正文的日志 */
  log?(line: string): void;
}

export interface TickResult {
  processed: number;
  failed: number;
}

/** 退避：第 2 次等 30 秒，第 3 次等 2 分钟 */
const RETRY_DELAYS_MS = [30_000, 120_000];

export class MediaRecognitionWorker {
  private readonly deps: MediaRecognitionDeps;
  private running = false;

  constructor(deps: MediaRecognitionDeps) {
    this.deps = deps;
  }

  /**
   * 处理一批到期媒体。同一进程内单飞：上一轮没跑完时直接返回 0，
   * 避免 setInterval 重叠导致同一条媒体被处理两次。
   */
  async tick(limit = 3): Promise<TickResult> {
    if (this.running) return { processed: 0, failed: 0 };
    this.running = true;
    let processed = 0;
    let failed = 0;
    try {
      for (const media of this.deps.pending(limit)) {
        const ok = await this.processOne(media);
        processed += 1;
        if (!ok) failed += 1;
      }
    } finally {
      this.running = false;
    }
    return { processed, failed };
  }

  private async processOne(original: MediaRecord): Promise<boolean> {
    const now = this.deps.now();
    const media: MediaRecord = {
      ...original,
      status: 'processing',
      attempts: original.attempts + 1,
      nextRetryAt: undefined,
      updatedAt: now,
    };
    await this.deps.save(media);

    try {
      const bytes = await this.deps.storage.get(media.id);
      if (!bytes || bytes.length === 0) {
        throw new WorkerError('MEDIA_NOT_FOUND', '媒体文件不存在');
      }
      // 先把视频转一份 H.264：安卓 webview 解不了 HEVC，转写与播放互不阻塞
      if (media.kind === 'video' && this.deps.transcoder && this.deps.storage.put) {
        try {
          const mp4 = await this.deps.transcoder.toH264Mp4(bytes);
          const playbackKey = `${media.id}-h264.mp4`;
          await this.deps.storage.put(playbackKey, mp4, 'video/mp4');
          media.playbackKey = playbackKey;
        } catch {
          this.log(`视频转码失败 media=${tail(media.id)}`);
        }
        if (this.deps.transcoder.firstFrameJpeg) {
          try {
            const jpeg = await this.deps.transcoder.firstFrameJpeg(bytes);
            const posterKey = `${media.id}-poster.jpg`;
            await this.deps.storage.put(posterKey, jpeg, 'image/jpeg');
            media.posterKey = posterKey;
          } catch {
            this.log(`视频封面失败 media=${tail(media.id)}`);
          }
        }
      }
      const extracted = await this.deps.extractor.extract(bytes, media.mimeType);
      // 前端读不到时长时（安卓 webview + HEVC），用 16k 单声道 WAV 的实际长度补上
      if (media.durationMs === undefined && extracted.format === 'wav') {
        media.durationMs = Math.round((extracted.audio.length / 32_000) * 1000);
        if (media.durationMs > 30_000) {
          throw new WorkerError('MEDIA_TOO_LONG', '音频 / 视频超过 30 秒');
        }
      }
      const transcript = (await this.deps.recognizer.transcribe(extracted.audio, extracted.format)).trim();
      if (transcript === '') {
        throw new WorkerError('EMPTY_TRANSCRIPT', '没有识别出语音内容');
      }
      media.transcript = transcript.slice(0, 500);
      // 口述里的血糖/血压写进慢病档案；不打断转写成功
      const facts = extractTranscriptFacts(media.transcript);
      if (facts.length > 0 && this.deps.saveFacts) {
        try {
          await this.deps.saveFacts({
            patientId: media.patientId,
            mediaId: media.id,
            ...(media.recordId ? { recordId: media.recordId } : {}),
            measuredAt: media.uploadedAt ?? media.createdAt,
            facts,
          });
        } catch {
          this.log(`体征写入失败 media=${tail(media.id)} count=${facts.length}`);
        }
      }
      media.status = 'done';
      media.errorCode = undefined;
      media.updatedAt = this.deps.now();
      await this.deps.save(media);
      this.log(
        `音视频转写完成 media=${tail(media.id)} kind=${media.kind} attempts=${media.attempts}`,
      );
      return true;
    } catch (error) {
      const code = error instanceof WorkerError ? error.code : errorCodeOf(error);
      media.errorCode = code;
      media.status = 'failed';
      media.updatedAt = this.deps.now();
      if (!isRetryable(code)) {
        // 没音轨 / 没听到人声 / 输入损坏：重试只会再花一次 ASR 钱
        media.attempts = MEDIA_MAX_ATTEMPTS;
      } else if (media.attempts < MEDIA_MAX_ATTEMPTS) {
        media.nextRetryAt = media.updatedAt + RETRY_DELAYS_MS[media.attempts - 1]!;
      }
      await this.deps.save(media);
      this.log(
        `音视频转写失败 media=${tail(media.id)} attempts=${media.attempts} code=${code}`,
      );
      return false;
    }
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }
}

export class WorkerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkerError';
    this.code = code;
  }
}

/** 输入本身有问题（没音轨、没听到人声、格式损坏）时不重试 */
const NON_RETRYABLE = new Set([
  'MEDIA_TOO_LONG',
  'EMPTY_TRANSCRIPT',
  'EXTRACT_EMPTY',
  'FFMPEG_FAILED',
  'FFMPEG_UNAVAILABLE',
  'ASR_EMPTY_AUDIO',
  'ASR_UNKNOWN_FORMAT',
  'ASR_TOO_LARGE',
]);

function isRetryable(code: string): boolean {
  if (NON_RETRYABLE.has(code)) return false;
  // 腾讯云把「这段音频识别不出内容」也放在 FailedOperation 下
  if (code.startsWith('ASR_FailedOperation')) return false;
  return true;
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
  }
  return 'RECOGNITION_FAILED';
}

function tail(id: string): string {
  return id.length <= 6 ? id : id.slice(-6);
}
