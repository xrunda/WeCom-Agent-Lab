/**
 * PH5-06（#235）患者照片：类型判定、EXIF 剥离与摘要。
 *
 * 安全约定（PRD §13）：
 * - 类型按魔数判断，扩展名不可信
 * - JPEG 入库前剥离 APP1（Exif，含 GPS/拍摄设备）
 * - 只接受 JPEG / PNG / WebP，单张 ≤10MB
 */
import { createHash } from 'node:crypto';

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp';

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** 音视频容器：只认文件头，不信任客户端声明的 MIME */
export type MediaContainer = 'webm' | 'ogg' | 'mp4' | 'quicktime' | 'wav' | 'mp3' | 'amr';

/**
 * 按文件头识别容器。
 *
 * iOS Safari 录出来是 video/mp4 或 audio/mp4，安卓 Chrome 是 webm；企微内置浏览器
 * 两者都可能出现。具体的 audio/*、video/* 前缀由调用方按业务类型（用户选的是音频
 * 还是视频补录）决定，容器本身不区分。
 */
export function detectMediaContainer(buffer: Buffer): MediaContainer | null {
  if (buffer.length < 12) return null;
  // EBML（WebM / Matroska）
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'webm';
  }
  // Ogg
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';
  // ISO BMFF：box size + 'ftyp'，再按 brand 区分 QuickTime / 其他
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('ascii');
    if (brand === 'qt  ') return 'quicktime';
    return 'mp4';
  }
  // WAV
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'wav';
  }
  // MP3：ID3 标签或帧同步
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return 'mp3';
  if (buffer[0] === 0xff && (buffer[1]! & 0xe0) === 0xe0) return 'mp3';
  // AMR（企微语音常见格式）
  if (buffer.subarray(0, 5).toString('ascii') === '#!AMR') return 'amr';
  return null;
}

/** 容器 + 业务类型 → 存库用 MIME；不支持的组合返回 null */
export function mimeForContainer(
  container: MediaContainer,
  kind: 'audio' | 'video',
): string | null {
  if (kind === 'video') {
    if (container === 'webm') return 'video/webm';
    if (container === 'mp4') return 'video/mp4';
    if (container === 'quicktime') return 'video/quicktime';
    return null;
  }
  switch (container) {
    case 'webm':
      return 'audio/webm';
    case 'ogg':
      return 'audio/ogg';
    case 'mp4':
      return 'audio/mp4';
    case 'wav':
      return 'audio/wav';
    case 'mp3':
      return 'audio/mpeg';
    case 'amr':
      return 'audio/amr';
    default:
      return null;
  }
}

export function detectImageMime(buffer: Buffer): ImageMime | null {
  if (buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * 剥离 JPEG 中的 APP1（Exif）段。返回新缓冲区与是否真的剥离过。
 * 非 JPEG 原样返回（PNG/WebP 的设备信息风险较低，保留原字节并在元数据里注明）。
 */
export function stripJpegExif(buffer: Buffer): { buffer: Buffer; stripped: boolean } {
  if (detectImageMime(buffer) !== 'image/jpeg') return { buffer, stripped: false };

  const parts: Buffer[] = [buffer.subarray(0, 2)]; // SOI
  let offset = 2;
  let stripped = false;

  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) break; // 遇到非法标记，停止解析，原样保留剩余
    const marker = buffer[offset + 1]!;
    // SOS 之后是压缩数据，直接拷贝剩余全部
    if (marker === 0xda) {
      parts.push(buffer.subarray(offset));
      offset = buffer.length;
      break;
    }
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buffer.length) break;

    const isExif = marker === 0xe1; // APP1
    if (!isExif) {
      parts.push(buffer.subarray(offset, offset + 2 + length));
    } else {
      stripped = true;
    }
    offset += 2 + length;
  }

  if (offset < buffer.length && parts.length === 1) {
    // 解析没走完（例如异常文件），为保证可用性原样返回
    return { buffer, stripped: false };
  }
  return { buffer: Buffer.concat(parts), stripped };
}

export function sha256Of(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export interface PreparedImage {
  mimeType: ImageMime;
  bytes: number;
  sha256: string;
  exifStripped: boolean;
  data: Buffer;
}

/** 校验 + 剥 Exif + 摘要，一步完成；不合法时返回原因 */
export function prepareImage(
  raw: Buffer,
): { ok: true; image: PreparedImage } | { ok: false; reason: 'TOO_LARGE' | 'UNSUPPORTED' } {
  if (raw.length > IMAGE_MAX_BYTES) return { ok: false, reason: 'TOO_LARGE' };
  const mime = detectImageMime(raw);
  if (!mime) return { ok: false, reason: 'UNSUPPORTED' };
  const { buffer, stripped } = stripJpegExif(raw);
  return {
    ok: true,
    image: {
      mimeType: mime,
      bytes: buffer.length,
      sha256: sha256Of(buffer),
      exifStripped: stripped,
      data: buffer,
    },
  };
}
