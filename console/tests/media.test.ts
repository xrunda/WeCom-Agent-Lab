import { describe, expect, it } from 'vitest';

import { mediaKindLabel } from '../src/mock/media.ts';

describe('mediaKindLabel', () => {
  it('image_classify 的 other 有中文兜底', () => {
    expect(mediaKindLabel('other')).toBe('其他');
  });

  it('前端枚举没有的媒体类型回退原值，不抛错', () => {
    expect(mediaKindLabel('document')).toBe('document');
  });
});
