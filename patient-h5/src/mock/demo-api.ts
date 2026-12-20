/**
 * 演示模式接口实现（VITE_API_MODE=demo）。
 *
 * 只负责把 `demo-data.ts` 的虚构数据拼成契约形状返回，
 * 不含任何业务规则；真实模式下这些接口由 `zhiban-patient-h5` 提供。
 */
import type {
  ArticleView,
  CalendarItemView,
  CalendarView,
  MeResponse,
  PlanView,
  TodayView,
} from '../api.ts';
import {
  DEMO_ARTICLES,
  DEMO_COMPANION_DAYS,
  DEMO_DAILY_TIP,
  DEMO_PLAN,
  demoCalendarItems,
  localDate,
  localDateOf,
  weekDates,
} from './demo-data.ts';

const personalize = import.meta.env.VITE_DEMO_GREETING === '1';

function greeting(): string {
  const hour = new Date().getHours();
  const base = hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
  return personalize ? `林女士，${base}` : base;
}

function toView(item: ReturnType<typeof demoCalendarItems>[number]): CalendarItemView {
  return {
    id: item.id,
    title: item.title,
    purpose: item.purpose,
    method: item.method,
    scheduledAt: item.scheduledAt,
    status: item.status,
    feedbackKind: item.feedbackKind,
    overdue: item.overdue,
    cancelReason: item.cancelReason,
  };
}

function articleView(article: (typeof DEMO_ARTICLES)[number]): ArticleView {
  return {
    id: article.id,
    title: article.title,
    summary: article.summary,
    category: article.category,
    publishedAt: article.publishedAt,
    ...(article.coverUrl ? { coverUrl: article.coverUrl } : {}),
    ...(article.microAction ? { microAction: article.microAction } : {}),
    ...(article.scenarioTags ? { scenarioTags: article.scenarioTags } : {}),
  };
}

export function demoMe(): Promise<MeResponse> {
  return Promise.resolve({
    status: 'plan_active',
    displayName: '林女士',
    reminderEnabled: true,
    serverTime: Date.now(),
    companionDays: DEMO_COMPANION_DAYS,
    agentName: '小安',
    profile: { completeness: 1, safetyMissing: false, conflicts: [] },
    plan: {
      planId: DEMO_PLAN.id,
      version: DEMO_PLAN.version,
      status: DEMO_PLAN.status,
      endDate: DEMO_PLAN.endDate,
    },
  });
}

export function demoToday(): Promise<TodayView> {
  const items = demoTodayItems();
  const done = items.filter((item) => item.status === 'done').length;
  const missed = items.filter((item) => item.status === 'missed').length;
  const needsHelp = items.filter((item) => item.status === 'needs_help').length;
  const pending = items.filter((item) => item.status === 'pending').length;
  const next = items.find((item) => item.status === 'pending') ?? null;
  return Promise.resolve({
    date: localDate(),
    greeting: greeting(),
    nextItem: next,
    items,
    progress: { done, missed, needsHelp, pending, total: items.length },
    quickRecord: { meal: true, review: true },
    relatedArticles: [articleView(DEMO_ARTICLES[0]!), articleView(DEMO_ARTICLES[1]!)],
    allDone: pending === 0 && items.length > 0,
    companionDays: DEMO_COMPANION_DAYS,
  });
}

/** 演示模式的反馈：只改内存副本，刷新页面即还原 */
const demoFeedbackState = new Map<string, CalendarItemView['status']>();

export async function demoFeedback(input: {
  itemId: string;
  kind: 'patient_confirmed' | 'missed' | 'needs_help';
}): Promise<CalendarItemView> {
  const status =
    input.kind === 'patient_confirmed' ? 'done' : input.kind === 'missed' ? 'missed' : 'needs_help';
  demoFeedbackState.set(input.itemId, status);
  const item = demoTodayItems().find((entry) => entry.id === input.itemId);
  if (!item) throw new Error('事项不存在');
  return { ...item, status, canFeedback: status !== 'done' };
}

function demoTodayItems(): CalendarItemView[] {
  return demoCalendarItems().map((item) => {
    const status = demoFeedbackState.get(item.id) ?? item.status;
    return { ...toView(item), status, canFeedback: status !== 'done' && status !== 'cancelled' };
  });
}

export function demoCalendar(): Promise<CalendarView> {
  const items = demoTodayItems();
  const days = weekDates().map((date) => ({
    date,
    // 只有今天有完整事项；其余日期给空数组，页面按「暂无安排」渲染
    items: date === localDate() ? items : [],
  }));
  return Promise.resolve({
    days,
    from: days[0] ? new Date(`${days[0].date}T00:00:00`).getTime() : Date.now(),
    to: Date.now() + 7 * 24 * 60 * 60 * 1000,
    dailyTip: DEMO_DAILY_TIP,
  });
}

export function demoArticles(): Promise<{ items: ArticleView[] }> {
  return Promise.resolve({ items: DEMO_ARTICLES.map(articleView) });
}

let demoRecordSeq = 0;

export async function demoCreateRecord(input: {
  kind: 'meal' | 'evening_review';
  occurredAt: number;
  meal?: Record<string, unknown>;
  review?: Record<string, unknown>;
}): Promise<import('../api.ts').RecordView> {
  demoRecordSeq += 1;
  return {
    id: `rec_demo_${demoRecordSeq}`,
    kind: input.kind,
    occurredAt: input.occurredAt,
    occurredDate: localDateOf(input.occurredAt),
    submittedAt: Date.now(),
    content: (input.kind === 'meal' ? input.meal : input.review) ?? {},
    recognition: input.kind === 'meal' ? { status: 'skipped', candidates: [] } : undefined,
    mediaIds: [],
    duplication: { status: 'none', suspectedIds: [] },
  };
}

const demoFollowupList: import('../api.ts').FollowupView[] = [];

export async function demoCreateFollowup(input: {
  category: string;
  message: string;
}): Promise<{ id: string; status: string; acknowledged: boolean }> {
  const id = `fup_demo_${demoFollowupList.length + 1}`;
  demoFollowupList.unshift({
    id,
    kind: 'question',
    message: input.message,
    riskLevel: 'low',
    status: 'pending',
    assigneeName: null,
    claimedAt: null,
    resolvedAt: null,
    createdAt: Date.now(),
    overdue: false,
  });
  return { id, status: 'pending', acknowledged: true };
}

export function demoFollowups(): import('../api.ts').FollowupView[] {
  return [...demoFollowupList];
}

export function demoStats(): import('../api.ts').ProfileCenterStats {
  return { companionDays: DEMO_COMPANION_DAYS, mealRecords: 12, reviewDays: 4, basis: { startedAt: null, mealWindowDays: 0 } };
}

export function demoHistory(date?: string): import('../api.ts').RecordHistoryItem[] {
  if (date && date !== localDate()) return [];
  return [
    {
      id: 'rec_h1',
      kind: 'meal',
      occurredAt: Date.now() - 3 * 60 * 60 * 1000,
      occurredDate: localDate(),
      source: 'patient',
      content: { mealType: 'breakfast', confirmedFoods: [{ name: '小米粥' }, { name: '鸡蛋' }] },
    },
    {
      id: 'rec_h2',
      kind: 'evening_review',
      occurredAt: Date.now() - 14 * 60 * 60 * 1000,
      occurredDate: localDate(),
      content: { sleep: 'light', notes: '睡得还行' },
    },
  ];
}

/** 群聊/单聊里提取的餐食（只读），演示「今日饮食」合并两条通道 */
export function demoArchiveMeals(date?: string): import('../api.ts').ArchiveMealView[] {
  if (date && date !== localDate()) return [];
  return [
    {
      id: 'archive_h1',
      occurredAt: Date.now() - 6 * 60 * 60 * 1000,
      mealType: 'lunch',
      foods: [{ name: '清蒸鲈鱼' }, { name: '米饭' }, { name: '清炒菠菜' }],
      hasPhoto: true,
      channel: 'group',
    },
  ];
}

let demoPrefsState: import('../api.ts').ReminderPrefs = {
  enabled: true,
  dailyLimit: 2,
  quietHours: { start: '21:00', end: '08:00' },
  gentleInquiry: true,
  tenantDefaults: { dailyLimit: 2, quietHours: { start: '21:00', end: '08:00' } },
};

export function demoPrefs(): import('../api.ts').ReminderPrefs {
  return demoPrefsState;
}

export function demoUpdatePrefs(
  patch: Partial<import('../api.ts').ReminderPrefs>,
): import('../api.ts').ReminderPrefs {
  demoPrefsState = { ...demoPrefsState, ...patch };
  return demoPrefsState;
}

export function demoArticleDetail(id: string): import('../api.ts').ArticleDetailView {
  const base = DEMO_ARTICLES.find((item) => item.id === id) ?? DEMO_ARTICLES[0]!;
  return {
    ...base,
    sections: [
      {
        kind: 'classic_quote',
        text: '五谷为养，五果为助，五畜为益，五菜为充',
        citation: '《黄帝内经·素问·脏气法时论》',
        verified: true,
      },
      { kind: 'plain_explanation', text: '主食养身，果菜相助；把种类吃全、份量适当，就是日常的食养。' },
      { kind: 'practice', text: '今天的早餐可以多加一种蔬菜，主食保持七分饱。' },
    ],
    authorName: '编辑部',
    citations: [
      {
        text: '五谷为养，五果为助，五畜为益，五菜为充',
        source: '《黄帝内经·素问·脏气法时论》',
        verified: true,
      },
    ],
    version: 2,
  };
}

/** 与后端 DEFAULT_MANIFESTO 保持一致，逐字核对过的经典引用 */
export function demoProfile(): {
  items: import('../api.ts').ProfileEntryView[];
  status: import('../api.ts').ProfileStatusView;
} {
  const base = { status: 'confirmed' as const, updatedAt: Date.now() };
  return {
    items: [
      { ...base, id: 'ppe_demo_goal', fieldKey: 'goal', value: { items: ['改善睡眠'] }, valueText: '改善睡眠', source: 'patient' },
      { ...base, id: 'ppe_demo_food', fieldKey: 'food_preference', value: { likes: ['清淡'] }, valueText: '喜欢 清淡', source: 'patient' },
    ],
    status: { completeness: 1, safetyMissing: false, conflicts: [] },
  };
}

export function demoManifesto(): import('../api.ts').Manifesto {
  return {
    version: 1,
    slogans: ['饮食有养', '起居有常', '健康有伴'],
    sections: [
      {
        kind: 'classic_quote',
        text: '五谷为养，五果为助，五畜为益，五菜为充',
        citation: '《黄帝内经·素问·脏气法时论》',
      },
      {
        kind: 'plain_explanation',
        text: '主食养身、果菜相助：一日三餐里，把种类吃全、份量适当，就是日常的食养。',
      },
      { kind: 'brand_copy', text: '食养融入日常，健康关怀更早一点。' },
    ],
  };
}

export function demoPlan(): Promise<PlanView> {
  return Promise.resolve({
    id: DEMO_PLAN.id,
    version: DEMO_PLAN.version,
    status: DEMO_PLAN.status,
    stageGoal: DEMO_PLAN.stageGoal,
    startDate: DEMO_PLAN.startDate,
    endDate: DEMO_PLAN.endDate,
    foodTherapyRationale: DEMO_PLAN.foodTherapyRationale,
    focusPoints: DEMO_PLAN.focusPoints,
    rationale: DEMO_PLAN.rationale,
    actions: DEMO_PLAN.actions,
    feedbackRequirements: ['每晚回顾睡眠与整体感受'],
    review: DEMO_PLAN.review,
    publishedAt: DEMO_PLAN.publishedAt,
    acknowledgedAt: DEMO_PLAN.acknowledgedAt,
  });
}
