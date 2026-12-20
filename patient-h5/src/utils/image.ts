/**
 * 餐食照片预处理：相册原图可能是 HEIC 或十几 MB，服务端只收
 * JPEG / PNG / WebP 且 ≤ 10MB（见 plugins/zhiban-patient-h5/routes/records.ts）。
 *
 * 小图原样上传；大图或非白名单格式在本地缩到最长边 1600px、转成 JPEG 再传。
 * 压不动时不拦着患者，返回可行动的提示，文字记录照常可用。
 */
export const PHOTO_ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
/** 超过这个大小就先在本地压一下，避免上传超时与超限 */
export const PHOTO_COMPRESS_ABOVE_BYTES = 8 * 1024 * 1024;
export const PHOTO_MAX_EDGE = 1600;
const JPEG_QUALITY = 0.85;

export type PhotoPrepareErrorCode = 'PHOTO_UNSUPPORTED' | 'PHOTO_TOO_LARGE' | 'PHOTO_PREPARE_FAILED';

export class PhotoPrepareError extends Error {
  readonly code: PhotoPrepareErrorCode;

  constructor(code: PhotoPrepareErrorCode, message: string) {
    super(message);
    this.name = 'PhotoPrepareError';
    this.code = code;
  }
}

export function needsPhotoCompression(file: Pick<File, 'type' | 'size'>): boolean {
  const allowed = (PHOTO_ALLOWED_TYPES as readonly string[]).includes(file.type);
  return !allowed || file.size > PHOTO_COMPRESS_ABOVE_BYTES;
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

function loadImageElement(file: File): Promise<DecodedImage> {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return Promise.reject(new Error('当前环境不支持读取相册图片'));
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      resolve({
        source: image,
        width: image.naturalWidth || image.width,
        height: image.naturalHeight || image.height,
        // 画出画布后再释放，这里等压缩完成后由调用方统一清理
        cleanup: () => URL.revokeObjectURL(url),
      });
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片解码失败'));
    };
    image.src = url;
  });
}

async function decodePhoto(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch {
      // 某些 WebView 对 HEIC 不认 createImageBitmap，退回 <img> 再试一次
    }
  }
  return loadImageElement(file);
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('图片压缩失败'))),
      'image/jpeg',
      JPEG_QUALITY,
    );
  });
}

function toJpegName(name: string): string {
  const base = name.replace(/\.[^.]+$/, '').trim();
  return `${base || 'meal-photo'}.jpg`;
}

export async function compressPhoto(file: File): Promise<File> {
  let decoded: DecodedImage | null = null;
  try {
    decoded = await decodePhoto(file);
    if (!decoded.width || !decoded.height) throw new Error('图片尺寸无效');
    const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(decoded.width, decoded.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(decoded.width * scale));
    canvas.height = Math.max(1, Math.round(decoded.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('当前环境不支持图片压缩');
    // PNG 透明底转 JPEG 会变黑，先铺白底
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
    const blob = await canvasToBlob(canvas);
    return new File([blob], toJpegName(file.name), {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });
  } catch (error) {
    if (error instanceof PhotoPrepareError) throw error;
    throw new PhotoPrepareError('PHOTO_PREPARE_FAILED', '这张照片暂时处理不了');
  } finally {
    decoded?.cleanup();
  }
}

export async function preparePhotoForUpload(file: File): Promise<File> {
  if (!needsPhotoCompression(file)) return file;
  const compressed = await compressPhoto(file);
  if (compressed.size > PHOTO_MAX_BYTES) {
    throw new PhotoPrepareError('PHOTO_TOO_LARGE', '这张照片压缩后仍超过 10MB');
  }
  return compressed;
}

export function photoPrepareErrorMessage(error: unknown): string {
  if (error instanceof PhotoPrepareError && error.code === 'PHOTO_TOO_LARGE') {
    return '这张照片超过 10MB，压缩后还是太大，请换一张';
  }
  return '这张照片暂时处理不了，请换一张，或者直接写字';
}
