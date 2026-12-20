/**
 * PH5-06 记录面板：餐食保存、回顾可跳过、照片失败不影响已保存记录。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RecordSheet } from '../src/components/RecordSheet.tsx';

// 转写轮询有 2s 间隔、最长 60s；单测里直接短路，避免用例结束后还挂着定时器
vi.mock('../src/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.ts')>();
  return { ...actual, waitForTranscript: vi.fn().mockResolvedValue(undefined) };
});

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const record = {
  id: 'rec_1',
  kind: 'meal',
  occurredAt: Date.now(),
  occurredDate: '2026-11-25',
  submittedAt: Date.now(),
  content: {},
  mediaIds: [],
};

beforeEach(() => fetchMock.mockReset());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RecordSheet', () => {
  it('餐食记录：填内容后提交，带幂等键与关联事项', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, record));
    const onSaved = vi.fn();
    render(
      <RecordSheet mode="meal" defaultMealType="lunch" linkedCalendarItemId="cal_1" onClose={vi.fn()} onSaved={onSaved} />,
    );
    // 文字框常显，不用先点切换入口
    await userEvent.type(screen.getByLabelText(/今天吃了什么/), '米饭、清蒸鱼');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('已记录这一餐', 'rec_1'));
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.kind).toBe('meal');
    expect(body.meal.mealType).toBe('lunch');
    expect(body.meal.confirmedFoods).toEqual([{ name: '米饭' }, { name: '清蒸鱼' }]);
    expect(body.linkedCalendarItemIds).toEqual(['cal_1']);
    expect(typeof body.idempotencyKey).toBe('string');
  });

  it('从日历事项进来时，顶部明确显示正在记录哪一项、几点', () => {
    render(
      <RecordSheet
        mode="meal"
        defaultMealType="breakfast"
        context={{ title: '三餐按点开饭', scheduledAt: new Date(2026, 10, 29, 7, 30).getTime() }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByText(/07:30 · 三餐按点开饭/)).toBeInTheDocument();
    expect(screen.getByText(/落到这一项上/)).toBeInTheDocument();
    // 餐次默认跟随事项时间，不是写死午餐
    expect(screen.getByRole('button', { name: '早餐' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('选中的视频真正出错（error）时才用文件信息替代黑框，并说明保存后会转文字', async () => {
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:test'),
      revokeObjectURL: vi.fn(),
    });
    const file = new File([new Uint8Array(2 * 1024 * 1024)], 'lunch.mp4', { type: 'video/mp4' });
    const { container } = render(
      <RecordSheet
        mode="meal"
        defaultMealType="lunch"
        initialMedia={{ kind: 'video', file }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByText(/已选好这段视频（2\.0 MB）/)).toBeInTheDocument();
    const video = container.querySelector('video')!;
    expect(video).toBeTruthy();
    fireEvent.error(video);
    expect(await screen.findByText(/无法预览这种视频格式/)).toBeInTheDocument();
    expect(screen.getByText(/保存后会自动转成文字/)).toBeInTheDocument();
  });

  it('iOS 微信不自动加载元数据时，视频仍留在预览里，给出点预览按钮而不是误判失败', async () => {
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:test'),
      revokeObjectURL: vi.fn(),
    });
    const file = new File([new Uint8Array(1024)], 'lunch.mov', { type: 'video/quicktime' });
    render(
      <RecordSheet
        mode="meal"
        defaultMealType="lunch"
        initialMedia={{ kind: 'video', file }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(document.querySelector('.record-preview video')).toBeTruthy();
    expect(screen.getByRole('button', { name: /点这里预览视频/ })).toBeInTheDocument();
    expect(screen.queryByText(/无法预览这种视频格式/)).not.toBeInTheDocument();
  });

  it('点预览视频播放失败时退回文件卡，不假装能播', async () => {
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:test'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(new Error('no decoder'));
    const file = new File([new Uint8Array(1024)], 'lunch.mov', { type: 'video/quicktime' });
    render(
      <RecordSheet
        mode="meal"
        defaultMealType="lunch"
        initialMedia={{ kind: 'video', file }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /点这里预览视频/ }));
    expect(await screen.findByText(/无法预览这种视频格式/)).toBeInTheDocument();
  });

  it('首屏就有文字框、示例占位和拍照 / 相册 / 录像入口', () => {
    render(<RecordSheet mode="meal" defaultMealType="lunch" onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByLabelText(/今天吃了什么/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/清蒸鲈鱼、米饭和清炒菠菜/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '拍照' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '相册选图' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '录像' })).toBeInTheDocument();
    expect(screen.getByText(/选一个就行/)).toBeInTheDocument();
    // 说明群里发也一样，H5 只是静默补充
    expect(screen.getByText(/在服务群里发照片、语音或文字也会记下/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '改用文字记录' })).not.toBeInTheDocument();
  });

  it('相册选图不吊起相机，拍照入口仍直接调起相机', () => {
    render(<RecordSheet mode="meal" defaultMealType="lunch" onClose={vi.fn()} onSaved={vi.fn()} />);
    const photoInput = screen.getByTestId('meal-photo-input');
    const galleryInput = screen.getByTestId('meal-gallery-input');
    expect(photoInput).toHaveAttribute('capture', 'environment');
    expect(galleryInput).not.toHaveAttribute('capture');
    expect(galleryInput).toHaveAttribute('accept', 'image/*');
  });

  it('什么都没选也没填时，提示先拍/说/写，而不是提交空记录', async () => {
    render(<RecordSheet mode="meal" defaultMealType="lunch" onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByRole('alert')).toHaveTextContent('先拍一张、从相册选一张、说一句，或者写几个字');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('晚间回顾：可以不选任何项直接保存（不预选正常）', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { ...record, kind: 'evening_review' }));
    const onSaved = vi.fn();
    render(<RecordSheet mode="review" defaultMealType="dinner" onClose={vi.fn()} onSaved={onSaved} />);

    // 没有任何项默认选中
    for (const button of screen.getAllByRole('button')) {
      if (['不错', '一般', '有点累', '不太舒服'].includes(button.textContent ?? '')) {
        expect(button).toHaveAttribute('aria-pressed', 'false');
      }
    }
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.review).toEqual({});
  });

  it('不适描述随回顾一起提交', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { ...record, kind: 'evening_review' }));
    render(<RecordSheet mode="review" defaultMealType="dinner" onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByLabelText(/有没有不舒服/), '晚饭后有点胀');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.review.discomfort).toBe('晚饭后有点胀');
  });

  it('保存后回执显示今天第几餐（含群里已入账的餐）与下一餐', async () => {
    const now = Date.now();
    fetchMock.mockResolvedValueOnce(jsonResponse(201, record));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        items: [
          {
            id: 'rec_1',
            kind: 'meal',
            occurredAt: now,
            occurredDate: '2026-11-25',
            content: { mealType: 'lunch', confirmedFoods: [{ name: '米饭' }] },
          },
        ],
        archiveMeals: [
          {
            id: 'archive_1',
            occurredAt: now - 3 * 60 * 60 * 1000,
            mealType: 'breakfast',
            foods: [{ name: '小米粥' }],
            hasPhoto: false,
            channel: 'group',
          },
        ],
      }),
    );
    render(
      <RecordSheet
        mode="meal"
        defaultMealType="lunch"
        nextMeal={{ scheduledAt: new Date(2026, 11, 20, 18, 30).getTime(), title: '晚餐' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await userEvent.type(screen.getByLabelText(/今天吃了什么/), '米饭');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(/已记下 · 今天第 2 餐（早餐、午餐）/)).toBeInTheDocument();
    expect(screen.getByText(/下一餐 18:30 晚餐/)).toBeInTheDocument();
  });

  it('已选媒体预览置顶在输入框和快捷入口之前，一打开就看得到', () => {
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:test'),
      revokeObjectURL: vi.fn(),
    });
    const file = new File([new Uint8Array(1024)], 'lunch.jpg', { type: 'image/jpeg' });
    const { container } = render(
      <RecordSheet
        mode="meal"
        defaultMealType="lunch"
        initialMedia={{ kind: 'image', file }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const preview = container.querySelector('.record-preview')!;
    const foodInput = screen.getByLabelText(/今天吃了什么/);
    const photoButton = screen.getByRole('button', { name: '拍照' });
    expect(preview).toBeTruthy();
    expect(preview.compareDocumentPosition(foodInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(preview.compareDocumentPosition(photoButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 感受默认折叠，不占首屏
    expect(screen.getByText('加一句感受（可选）')).toBeInTheDocument();
  });

  it('保存视频后轮询服务端转码，转好显示可回放预览', async () => {
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:test'),
      revokeObjectURL: vi.fn(),
    });
    const videoFile = new File([new Uint8Array(2 * 1024 * 1024)], 'lunch.mp4', {
      type: 'video/mp4',
    });
    const detail = {
      ...record,
      media: [
        {
          id: 'med_1',
          kind: 'video',
          mimeType: 'video/mp4',
          bytes: videoFile.size,
          status: 'done',
          transcript: '红烧肉、米饭',
          posterKey: 'med_1-poster.jpg',
          playbackKey: 'med_1-h264.mp4',
        },
      ],
    };
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/records') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse(201, record));
      }
      if (url.includes('/records/rec_1/media')) {
        return Promise.resolve(jsonResponse(201, { mediaId: 'med_1', mode: 'server' }));
      }
      if (url.endsWith('/records/rec_1')) {
        return Promise.resolve(jsonResponse(200, detail));
      }
      if (url.includes('/records/history')) {
        return Promise.resolve(jsonResponse(200, { items: [], archiveMeals: [] }));
      }
      return Promise.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'x' } }));
    });

    render(
      <RecordSheet
        mode="meal"
        defaultMealType="lunch"
        initialMedia={{ kind: 'video', file: videoFile }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('视频已转好，可以回放', {}, { timeout: 3_000 })).toBeInTheDocument();
    const player = document.querySelector('.record-preview--saved video')!;
    expect(player).toBeTruthy();
    expect(player.getAttribute('src')).toBe('/zhiban/h5/media/med_1?playback=1');
    expect(player.getAttribute('poster')).toBe('/zhiban/h5/media/med_1?poster=1');
  });

  it('转码没成功时给出兜底说明，不假装能播放', async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/records') && init?.method === 'POST') {
        return Promise.resolve(jsonResponse(201, record));
      }
      if (url.includes('/records/rec_1/media')) {
        return Promise.resolve(jsonResponse(201, { mediaId: 'med_2', mode: 'server' }));
      }
      if (url.endsWith('/records/rec_1')) {
        return Promise.resolve(
          jsonResponse(200, {
            ...record,
            media: [
              { id: 'med_2', kind: 'video', mimeType: 'video/mp4', bytes: 2048, status: 'failed' },
            ],
          }),
        );
      }
      if (url.includes('/records/history')) {
        return Promise.resolve(jsonResponse(200, { items: [], archiveMeals: [] }));
      }
      return Promise.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'x' } }));
    });

    render(
      <RecordSheet
        mode="meal"
        defaultMealType="lunch"
        initialMedia={{ kind: 'video', file: new File([new Uint8Array(2048)], 'v.mp4', { type: 'video/mp4' }) }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(/暂时没能生成可播放版本/, {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(document.querySelector('.record-preview--saved video')).toBeNull();
  });

  it('保存失败时提示错误且不谎报成功', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(422, { error: { code: 'VALIDATION_FAILED', message: '发生时间不能晚于现在' } }),
    );
    const onSaved = vi.fn();
    render(<RecordSheet mode="meal" defaultMealType="lunch" onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByLabelText(/今天吃了什么/), '米饭');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('发生时间不能晚于现在'));
    expect(onSaved).not.toHaveBeenCalled();
  });
});
