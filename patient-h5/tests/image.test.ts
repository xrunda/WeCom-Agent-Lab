/**
 * 相册照片预处理：小图直传、大图/非白名单格式走压缩，压不动给可行动提示。
 */
import { describe, expect, it } from 'vitest';

import {
  PHOTO_COMPRESS_ABOVE_BYTES,
  PhotoPrepareError,
  needsPhotoCompression,
  photoPrepareErrorMessage,
  preparePhotoForUpload,
} from '../src/utils/image.ts';

describe('照片预处理', () => {
  it('小体积 JPEG/PNG/WebP 原样上传，不折腾', () => {
    expect(needsPhotoCompression({ type: 'image/jpeg', size: 1024 })).toBe(false);
    expect(needsPhotoCompression({ type: 'image/png', size: 1024 })).toBe(false);
    expect(needsPhotoCompression({ type: 'image/webp', size: 1024 })).toBe(false);
  });

  it('超过阈值或非白名单格式（如 HEIC）需要压缩', () => {
    expect(
      needsPhotoCompression({ type: 'image/jpeg', size: PHOTO_COMPRESS_ABOVE_BYTES + 1 }),
    ).toBe(true);
    expect(needsPhotoCompression({ type: 'image/heic', size: 1024 })).toBe(true);
    expect(needsPhotoCompression({ type: '', size: 1024 })).toBe(true);
  });

  it('小图原样返回同一个文件对象', async () => {
    const file = new File([new Uint8Array(1024)], 'lunch.jpg', { type: 'image/jpeg' });
    await expect(preparePhotoForUpload(file)).resolves.toBe(file);
  });

  it('处理不了的格式抛 PhotoPrepareError，并给出换图或写字的提示', async () => {
    const file = new File([new Uint8Array(1024)], 'lunch.heic', { type: 'image/heic' });
    const error = await preparePhotoForUpload(file).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PhotoPrepareError);
    expect(photoPrepareErrorMessage(error)).toContain('请换一张，或者直接写字');
  });

  it('超限提示单独说清楚，不笼统报错', () => {
    const error = new PhotoPrepareError('PHOTO_TOO_LARGE', '太大');
    expect(photoPrepareErrorMessage(error)).toContain('超过 10MB');
  });
});
