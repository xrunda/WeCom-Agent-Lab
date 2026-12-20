/**
 * H05 日历：一天三餐卡片、记录入口、已记录展示。
 *
 * 产品口径：日历不做作息/打卡事项，只回答「今天吃什么、记了没有」。
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CalendarPage } from '../src/pages/CalendarPage.tsx';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const today = new Date();
const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cal_1',
    title: '两份蔬菜、主食一拳',
    purpose: '把蔬菜和主食的量稳定下来',
    method: '',
    scheduledAt: new Date(`${todayStr}T12:00:00`).getTime(),
    scheduledDate: todayStr,
    status: 'pending',
    feedbackKind: 'record_meal',
    overdue: false,
    cancelReason: null,
    canFeedback: true,
    ...overrides,
  };
}

function calendarBody(items: unknown[], dailyTip: { title: string; text: string } | null = null) {
  return { days: [{ date: todayStr, items }], from: todayStr, to: todayStr, dailyTip };
}

function mockApi(
  options: {
    items?: unknown[];
    records?: unknown[];
    dailyTip?: { title: string; text: string } | null;
    recorded?: Array<{ date: string; meals: number }>;
  } = {},
): void {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/me')) {
      return Promise.resolve(
        jsonResponse(200, { status: 'plan_active', displayName: null, reminderEnabled: true, serverTime: 0 }),
      );
    }
    if (url.endsWith('/calendar')) {
      return Promise.resolve(jsonResponse(200, calendarBody(options.items ?? [], options.dailyTip ?? null)));
    }
    if (url.includes('/records/recorded-dates')) {
      return Promise.resolve(jsonResponse(200, { dates: options.recorded ?? [] }));
    }
    if (url.includes('/records?date=')) {
      return Promise.resolve(jsonResponse(200, { items: options.records ?? [] }));
    }
    return Promise.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'x' } }));
  });
}

beforeEach(() => fetchMock.mockReset());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('CalendarPage（一天三餐）', () => {
  it('只展示三餐卡片，建议来自计划里的餐食事项', async () => {
    mockApi({ items: [item()] });
    render(<CalendarPage onUnauthorized={vi.fn()} onBackToNurture={vi.fn()} onOpenTeam={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('今天吃什么')).toBeInTheDocument());
    expect(screen.getByText('早餐')).toBeInTheDocument();
    expect(screen.getByText('午餐')).toBeInTheDocument();
    expect(screen.getByText('晚餐')).toBeInTheDocument();
    // 作息类事项不再出现在日历里
    expect(screen.queryByText('固定起床')).not.toBeInTheDocument();
    expect(screen.getByText(/两份蔬菜、主食一拳/)).toBeInTheDocument();
  });

  it('保留日历本身：节气倒计时、展开整月、日期条都在，下面的三餐入口也在', async () => {
    mockApi({ items: [item()] });
    render(<CalendarPage onUnauthorized={vi.fn()} onBackToNurture={vi.fn()} onOpenTeam={vi.fn()} />);

    await waitFor(() => expect(screen.getByLabelText('下一个节气')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: '展开整月' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: '本周' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '展开整月' }));
    expect(screen.getByRole('grid', { name: '本月日历' })).toBeInTheDocument();
    // 下半部分的三餐入口仍然保留
    expect(screen.getByText('今天吃什么')).toBeInTheDocument();
  });

  it('记过餐的日期在日历上有标记，没记的不标', async () => {
    mockApi({
      items: [item()],
      recorded: [{ date: todayStr, meals: 2 }],
    });
    const { container } = render(
      <CalendarPage onUnauthorized={vi.fn()} onBackToNurture={vi.fn()} onOpenTeam={vi.fn()} />,
    );
    await waitFor(() => expect(container.querySelector('.wd-meal')).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: '展开整月' }));
    const marked = container.querySelector('.day-cell__meal');
    expect(marked).toBeTruthy();
    const selectedCell = container.querySelector('.day-cell--selected');
    expect(selectedCell?.getAttribute('aria-label')).toContain('已记 2 餐');
  });

  it('恢复「今日食养提示」卡片', async () => {
    mockApi({
      items: [item()],
      dailyTip: { title: '饮食有节，贵在日常', text: '三餐按点吃，比偶尔大补更重要。' },
    });
    render(<CalendarPage onUnauthorized={vi.fn()} onBackToNurture={vi.fn()} onOpenTeam={vi.fn()} />);
    expect(await screen.findByText('今日食养提示')).toBeInTheDocument();
    expect(screen.getByText('饮食有节，贵在日常')).toBeInTheDocument();
    expect(screen.getByText(/了解这条安排的食养思路/)).toBeInTheDocument();
  });

  it('只录了视频、没填文字时，餐卡展示口述转写，不再显示「未填食物」', async () => {
    mockApi({
      items: [item()],
      records: [
        {
          id: 'rec_voice',
          kind: 'meal',
          occurredAt: Date.now(),
          occurredDate: todayStr,
          submittedAt: Date.now(),
          content: { mealType: 'lunch', confirmedFoods: [] },
          mediaIds: ['med_v'],
          media: [
            {
              id: 'med_v',
              kind: 'video',
              mimeType: 'video/mp4',
              bytes: 1024,
              status: 'done',
              transcript: '这是我中午的牛肉面，然后餐后血糖8.8。',
              posterKey: 'med_v-poster.jpg',
            },
          ],
        },
      ],
    });
    render(<CalendarPage onUnauthorized={vi.fn()} onBackToNurture={vi.fn()} onOpenTeam={vi.fn()} />);
    await waitFor(() =>
      expect(screen.getByText(/你说的：这是我中午的牛肉面/)).toBeInTheDocument(),
    );
    expect(screen.queryByText('已记录（没有文字内容）')).not.toBeInTheDocument();
    // 视频用可点击的播放入口，不再是黑框
    expect(screen.getByRole('button', { name: '播放这餐的视频或语音' })).toBeInTheDocument();
  });

  it('点「记录这一餐」直接打开对应餐次的面板，并显示建议事项', async () => {
    mockApi({ items: [item()] });
    render(<CalendarPage onUnauthorized={vi.fn()} onBackToNurture={vi.fn()} onOpenTeam={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('今天吃什么')).toBeInTheDocument());
    const lunchCard = screen.getByText('午餐').closest('article')!;
    await userEvent.click(within(lunchCard).getByRole('button', { name: '记录这一餐' }));

    expect(await screen.findByRole('dialog', { name: '记录这一餐' })).toBeInTheDocument();
    expect(screen.getAllByText(/两份蔬菜、主食一拳/).length).toBeGreaterThan(0);
    expect(screen.getByText(/落到这一项上/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '午餐' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('已记录的餐次显示食物与「再记一份」', async () => {
    mockApi({
      items: [item()],
      records: [
        {
          id: 'rec_1',
          kind: 'meal',
          occurredAt: Date.now(),
          occurredDate: todayStr,
          submittedAt: Date.now(),
          content: { mealType: 'lunch', confirmedFoods: [{ name: '牛肉面' }] },
          mediaIds: [],
          media: [],
        },
      ],
    });
    render(<CalendarPage onUnauthorized={vi.fn()} onBackToNurture={vi.fn()} onOpenTeam={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(/牛肉面/)).toBeInTheDocument());
    const lunchCard = screen.getByText('午餐').closest('article')!;
    expect(within(lunchCard).getByRole('button', { name: '再记一份' })).toBeInTheDocument();
  });

  it('保存后面板停留显示回执，关闭后日历已刷新出这餐', async () => {
    let saved = false;
    const savedRecord = {
      id: 'rec_new',
      kind: 'meal',
      occurredAt: new Date(`${todayStr}T12:05:00`).getTime(),
      occurredDate: todayStr,
      submittedAt: Date.now(),
      content: { mealType: 'lunch', confirmedFoods: [{ name: '牛肉面' }] },
      mediaIds: [],
      media: [],
    };
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/me')) {
        return Promise.resolve(
          jsonResponse(200, { status: 'plan_active', displayName: null, reminderEnabled: true, serverTime: 0 }),
        );
      }
      if (url.endsWith('/calendar')) {
        return Promise.resolve(jsonResponse(200, calendarBody([item()])));
      }
      if (url.includes('/records/recorded-dates')) {
        return Promise.resolve(jsonResponse(200, { dates: [] }));
      }
      if (url.endsWith('/records') && init?.method === 'POST') {
        saved = true;
        return Promise.resolve(jsonResponse(201, savedRecord));
      }
      if (url.includes('/records/history')) {
        return Promise.resolve(
          jsonResponse(200, { items: saved ? [savedRecord] : [], archiveMeals: [] }),
        );
      }
      if (url.includes('/records?date=')) {
        return Promise.resolve(jsonResponse(200, { items: saved ? [savedRecord] : [] }));
      }
      return Promise.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'x' } }));
    });

    render(<CalendarPage onUnauthorized={vi.fn()} onBackToNurture={vi.fn()} onOpenTeam={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('今天吃什么')).toBeInTheDocument());
    const lunchCard = screen.getByText('午餐').closest('article')!;
    await userEvent.click(within(lunchCard).getByRole('button', { name: '记录这一餐' }));
    await screen.findByRole('dialog', { name: '记录这一餐' });

    await userEvent.type(screen.getByLabelText(/今天吃了什么/), '牛肉面');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    // 面板不关闭，回执可见
    expect(await screen.findByText(/已记下 · 今天第 1 餐（午餐）/)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '记录这一餐' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => {
      const refreshed = screen.getByText('午餐').closest('article')!;
      expect(within(refreshed).getByText(/牛肉面/)).toBeInTheDocument();
    });
  });
});
