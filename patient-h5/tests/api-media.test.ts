/**
 * MM-01 多媒体上传：COS 直传、本地回退、转写轮询。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { uploadRecordMedia, waitForTranscript } from '../src/api.ts';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => fetchMock.mockReset());
afterEach(() => vi.restoreAllMocks());

describe('uploadRecordMedia', () => {
  it('COS 模式：预签名直传后回调 uploaded，不经过应用服务器上传字节', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json(201, {
          mode: 'cos',
          mediaId: 'med_1',
          upload: {
            url: 'https://bucket.cos.ap-tokyo.myqcloud.com/med_1?sign=PUT',
            method: 'PUT',
            headers: { 'Content-Type': 'video/webm' },
            expiresAt: Date.now() + 600_000,
          },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(json(200, { media: { id: 'med_1' } }));

    const result = await uploadRecordMedia({
      recordId: 'rec_1',
      kind: 'video',
      blob: new Blob(['webm'], { type: 'video/webm' }),
      contentType: 'video/webm',
      durationMs: 8000,
    });

    expect(result).toEqual({ mediaId: 'med_1', mode: 'cos' });
    const presignCall = fetchMock.mock.calls[0]!;
    expect(String(presignCall[0])).toBe('/zhiban/h5/records/rec_1/media/presign');
    const putCall = fetchMock.mock.calls[1]!;
    expect(String(putCall[0])).toContain('sign=PUT');
    expect((putCall[1] as RequestInit).method).toBe('PUT');
    expect(String(fetchMock.mock.calls[2]![0])).toBe('/zhiban/h5/media/med_1/uploaded');
  });

  it('本地存储：返回 mode=server 时走 multipart，并带上时长', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { mode: 'server' }))
      .mockResolvedValueOnce(json(201, { mediaId: 'med_2' }));

    const result = await uploadRecordMedia({
      recordId: 'rec_1',
      kind: 'audio',
      blob: new Blob(['webm'], { type: 'audio/webm' }),
      contentType: 'audio/webm',
      durationMs: 12000,
    });

    expect(result).toEqual({ mediaId: 'med_2', mode: 'server' });
    const multipart = fetchMock.mock.calls[1]!;
    expect(String(multipart[0])).toBe(
      '/zhiban/h5/records/rec_1/media?kind=audio&durationMs=12000',
    );
    expect((multipart[1] as RequestInit).body).toBeInstanceOf(FormData);
  });

  it('直传失败时抛错，不谎报成功', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json(201, {
          mode: 'cos',
          mediaId: 'med_1',
          upload: { url: 'https://x/1', method: 'PUT', headers: {}, expiresAt: 0 },
        }),
      )
      .mockResolvedValueOnce(new Response('denied', { status: 403 }));

    await expect(
      uploadRecordMedia({
        recordId: 'rec_1',
        kind: 'video',
        blob: new Blob(['x']),
        contentType: 'video/webm',
        durationMs: 1000,
      }),
    ).rejects.toThrow(/上传失败/);
  });
});

describe('waitForTranscript', () => {
  it('轮询到 done 时返回转写；失败状态也返回，交给调用方提示', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json(200, {
          id: 'rec_1',
          kind: 'meal',
          occurredAt: 1,
          occurredDate: '',
          submittedAt: 1,
          content: {},
          mediaIds: ['med_1'],
          media: [
            { id: 'med_1', kind: 'video', mimeType: 'video/webm', bytes: 10, status: 'pending' },
          ],
        }),
      )
      .mockResolvedValueOnce(
        json(200, {
          id: 'rec_1',
          kind: 'meal',
          occurredAt: 1,
          occurredDate: '',
          submittedAt: 1,
          content: {},
          mediaIds: ['med_1'],
          media: [
            {
              id: 'med_1',
              kind: 'video',
              mimeType: 'video/webm',
              bytes: 10,
              status: 'done',
              transcript: '红烧肉、米饭、青菜',
            },
          ],
        }),
      );

    const result = await waitForTranscript('rec_1', { intervalMs: 0, timeoutMs: 1000 });
    expect(result?.transcript).toBe('红烧肉、米饭、青菜');
  });
});
