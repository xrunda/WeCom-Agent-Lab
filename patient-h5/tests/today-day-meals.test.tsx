/**
 * 今天页「今日饮食」卡：结构常显、空态可行动，H5 保存后与群里存档同列。
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TodayPage } from '../src/pages/TodayPage.tsx';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function todayPayload() {
  return {
    date: '2026-12-20',
    greeting: '早上好',
    nextItem: null,
    items: [],
    progress: { done: 0, missed: 0, needsHelp: 0, pending: 0, total: 0 },
    quickRecord: { meal: true, review: true },
    relatedArticles: [],
    allDone: false,
    companionDays: 3,
  };
}

function renderToday() {
  return render(
    <TodayPage
      statusHint={null}
      needOnboarding={false}
      onStartOnboarding={vi.fn()}
      onOpenCalendar={vi.fn()}
      onOpenNurture={vi.fn()}
      onOpenTeam={vi.fn()}
      onUnauthorized={vi.fn()}
    />,
  );
}

function mockApi(history: () => { items: unknown[]; archiveMeals: unknown[] }) {
  fetchMock.mockImplementation((input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/me')) {
      return Promise.resolve(
        jsonResponse(200, { status: 'plan_active', displayName: null, reminderEnabled: true, serverTime: 0 }),
      );
    }
    if (url.endsWith('/profile')) return Promise.resolve(jsonResponse(200, { items: [], status: {} }));
    if (url.endsWith('/today')) return Promise.resolve(jsonResponse(200, todayPayload()));
    if (url.includes('/records/history')) return Promise.resolve(jsonResponse(200, history()));
    return Promise.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'no' } }));
  });
}

beforeEach(() => fetchMock.mockReset());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('今天页「今日饮食」', () => {
  it('把群里的早餐、单聊的晚餐和这里的午餐放在同一份清单里', async () => {
    mockApi(() => ({
      items: [
        {
          id: 'h5_lunch',
          kind: 'meal',
          occurredAt: new Date(2026, 11, 20, 12, 5).getTime(),
          occurredDate: '2026-12-20',
          source: 'patient',
          content: { mealType: 'lunch', confirmedFoods: [{ name: '清蒸鲈鱼' }, { name: '米饭' }] },
        },
      ],
      archiveMeals: [
        {
          id: 'archive_breakfast',
          occurredAt: new Date(2026, 11, 20, 7, 40).getTime(),
          mealType: 'breakfast',
          foods: [{ name: '小米粥' }],
          hasPhoto: true,
          channel: 'group',
        },
        {
          id: 'archive_dinner',
          occurredAt: new Date(2026, 11, 20, 18, 30).getTime(),
          mealType: 'dinner',
          foods: [{ name: '山药排骨汤' }],
          hasPhoto: false,
          channel: 'dm',
        },
      ],
    }));

    renderToday();

    expect(await screen.findByText(/今天已记 3 餐：早餐、午餐、晚餐/)).toBeInTheDocument();
    expect(screen.getByText('群里')).toBeInTheDocument();
    expect(screen.getByText('这里')).toBeInTheDocument();
    expect(screen.getByText('单聊')).toBeInTheDocument();
    expect(screen.getByText(/清蒸鲈鱼、米饭/)).toBeInTheDocument();
  });

  it('没有记录时卡片仍在，空态说明群里发也一样并可点记这一餐', async () => {
    mockApi(() => ({ items: [], archiveMeals: [] }));
    renderToday();

    expect(await screen.findByRole('heading', { name: '今日饮食' })).toBeInTheDocument();
    expect(await screen.findByText(/今天还没有记录。在服务群里发照片、语音或文字/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '记这一餐' }));
    expect(await screen.findByRole('button', { name: '保存' })).toBeInTheDocument();
  });

  it('在 H5 记一餐后，今日饮食卡同步更新', async () => {
    let saved = false;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/me')) {
        return Promise.resolve(
          jsonResponse(200, { status: 'plan_active', displayName: null, reminderEnabled: true, serverTime: 0 }),
        );
      }
      if (url.endsWith('/profile')) return Promise.resolve(jsonResponse(200, { items: [], status: {} }));
      if (url.endsWith('/today')) return Promise.resolve(jsonResponse(200, todayPayload()));
      if (url.endsWith('/records') && init?.method === 'POST') {
        saved = true;
        return Promise.resolve(
          jsonResponse(201, {
            id: 'rec_new',
            kind: 'meal',
            occurredAt: Date.now(),
            occurredDate: '2026-12-20',
            submittedAt: Date.now(),
            content: {},
            mediaIds: [],
          }),
        );
      }
      if (url.includes('/records/history')) {
        return Promise.resolve(
          jsonResponse(
            200,
            saved
              ? {
                  items: [
                    {
                      id: 'rec_new',
                      kind: 'meal',
                      occurredAt: Date.now(),
                      occurredDate: '2026-12-20',
                      source: 'patient',
                      content: { mealType: 'lunch', confirmedFoods: [{ name: '米饭' }] },
                    },
                  ],
                  archiveMeals: [],
                }
              : { items: [], archiveMeals: [] },
          ),
        );
      }
      return Promise.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'no' } }));
    });

    renderToday();
    await screen.findByText(/今天还没有记录/);
    await userEvent.click(screen.getByRole('button', { name: '记这一餐' }));
    await userEvent.type(screen.getByLabelText(/今天吃了什么/), '米饭');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText(/今天已记 1 餐：午餐/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText('这里').length).toBeGreaterThan(0));
  });
});
