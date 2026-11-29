/**
 * 音视频 → ASR 可吃的音频（MM-01 语音转写）。
 *
 * H5 录出来的格式随浏览器不同：安卓 Chrome 是 WebM/Opus，iOS Safari 是 MP4。
 * 腾讯云一句话识别只吃 wav / mp3 / m4a / amr 等，WebM 和视频容器必须先抽音轨转码。
 * 统一转成 16k 单声道 WAV：30 秒约 960KB，远低于 3MB 的 Base64 上限。
 *
 * 只在内存里转，不落盘；ffmpeg 缺失时 `available()` 返回 false，worker 不启动。
 */
import { spawn } from 'node:child_process';

import type { AudioExtractor, ExtractedAudio, TranscriptFormat } from '../../src/p1/media-worker.ts';
import { WorkerError } from '../../src/p1/media-worker.ts';

export type FfmpegRunner = (args: string[], input: Buffer, timeoutMs: number) => Promise<Buffer>;

export interface FfmpegExtractorOptions {
  bin?: string;
  timeoutMs?: number;
  /** 测试注入 */
  runner?: FfmpegRunner;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** 直接透传的容器：已经是 ASR 支持的格式，不必转码 */
const PASSTHROUGH: Record<string, TranscriptFormat> = {
  'audio/wav': 'wav',
  'audio/amr': 'amr',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
};

export class FfmpegAudioExtractor implements AudioExtractor {
  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly runner: FfmpegRunner;

  constructor(options: FfmpegExtractorOptions = {}) {
    this.bin = options.bin ?? 'ffmpeg';
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.runner = options.runner ?? ((args, input, timeoutMs) =>
      runFfmpeg(this.bin, args, input, timeoutMs));
  }

  async available(): Promise<boolean> {
    try {
      await this.runner(['-version'], Buffer.alloc(0), 5_000);
      return true;
    } catch {
      return false;
    }
  }

  async extract(input: Buffer, mimeType: string): Promise<ExtractedAudio> {
    const passthrough = PASSTHROUGH[mimeType];
    if (passthrough) return { audio: input, format: passthrough };

    const audio = await this.runner(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-f',
        'wav',
        'pipe:1',
      ],
      input,
      this.timeoutMs,
    );
    if (audio.length === 0) {
      throw new WorkerError('EXTRACT_EMPTY', '没有从媒体里抽出音轨');
    }
    return { audio, format: 'wav' };
  }
}

function runFfmpeg(bin: string, args: string[], input: Buffer, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new WorkerError('FFMPEG_TIMEOUT', 'ffmpeg 超时'));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2_000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new WorkerError('FFMPEG_UNAVAILABLE', error.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(chunks));
        return;
      }
      reject(new WorkerError('FFMPEG_FAILED', `ffmpeg 退出码 ${code}：${stderr.slice(0, 200)}`));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}
