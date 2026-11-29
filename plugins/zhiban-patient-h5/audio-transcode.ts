/**
 * 音视频 → ASR 可吃的音频（MM-01 语音转写）。
 *
 * H5 录出来的格式随浏览器不同：安卓 Chrome 是 WebM/Opus，iOS Safari 是 MP4。
 * 腾讯云一句话识别只吃 wav / mp3 / m4a / amr 等，WebM 和视频容器必须先抽音轨转码。
 * 统一转成 16k 单声道 WAV：30 秒约 960KB，远低于 3MB 的 Base64 上限。
 *
 * 输入先落到系统临时目录再交给 ffmpeg：iOS 的 HEVC/MP4 常把 moov 放在文件末尾，
 * 从管道读时 ffmpeg 无法回跳，抽出来只有 WAV 头（真实踩过），转码会静默变空。
 * 临时文件用完即删；ffmpeg 缺失时 `available()` 返回 false，worker 不启动。
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
/** WAV 头约 44 字节；低于这个量级说明根本没抽到音轨 */
const MIN_WAV_BYTES = 1_024;

/** 直接透传的容器：已经是 ASR 支持的格式，不必转码 */
const PASSTHROUGH: Record<string, TranscriptFormat> = {
  'audio/wav': 'wav',
  'audio/amr': 'amr',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
};

/** 把 HEVC 等安卓 webview 解不了的视频转成 H.264 MP4，用于 H5 / 控制台播放 */
export class FfmpegMediaTranscoder {
  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly runner: FfmpegRunner;

  constructor(options: FfmpegExtractorOptions = {}) {
    this.bin = options.bin ?? 'ffmpeg';
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.runner = options.runner ?? ((args, input, timeoutMs) =>
      runFfmpeg(this.bin, args, input, timeoutMs));
  }

  /** 取视频首帧做封面（JPEG），餐卡缩略图用 */
  async firstFrameJpeg(input: Buffer): Promise<Buffer> {
    const jpeg = await this.runner(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-vf',
        'scale=320:-2',
        '-q:v',
        '4',
        '-f',
        'mjpeg',
        'pipe:1',
      ],
      input,
      20_000,
    );
    if (jpeg.length < 512) {
      throw new WorkerError('POSTER_EMPTY', '没有取到视频封面');
    }
    return jpeg;
  }

  async toH264Mp4(input: Buffer): Promise<Buffer> {
    const mp4 = await this.runner(
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        'pipe:1',
      ],
      input,
      this.timeoutMs,
    );
    if (mp4.length < 1_024) {
      throw new WorkerError('TRANSCODE_EMPTY', '转码结果为空');
    }
    return mp4;
  }
}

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
    if (audio.length < MIN_WAV_BYTES) {
      throw new WorkerError('EXTRACT_EMPTY', '没有从媒体里抽出音轨');
    }
    return { audio, format: 'wav' };
  }
}

async function runFfmpeg(
  bin: string,
  args: string[],
  input: Buffer,
  timeoutMs: number,
): Promise<Buffer> {
  const needsFiles = args.includes('pipe:0') || args.includes('pipe:1');
  if (!needsFiles) {
    await runProcess(bin, args, timeoutMs);
    return Buffer.alloc(0);
  }
  const dir = await mkdtemp(join(tmpdir(), 'zhiban-av-'));
  try {
    const inputPath = join(dir, 'input');
    const outputPath = join(dir, 'output.wav');
    await writeFile(inputPath, input);
    const replaced = args.map((arg) => {
      if (arg === 'pipe:0') return inputPath;
      if (arg === 'pipe:1') return outputPath;
      return arg;
    });
    await runProcess(bin, replaced, timeoutMs);
    return await readFile(outputPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runProcess(bin: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new WorkerError('FFMPEG_TIMEOUT', 'ffmpeg 超时'));
    }, timeoutMs);
    timer.unref?.();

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
        resolve();
        return;
      }
      reject(new WorkerError('FFMPEG_FAILED', `ffmpeg 退出码 ${code}：${stderr.slice(0, 200)}`));
    });
  });
}
