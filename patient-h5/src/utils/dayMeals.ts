/**
 * 今日饮食汇总（件③）：把 H5 记的餐（这里）和企微群聊/单聊存档里的餐（群里 / 单聊）
 * 合并成一份按时间排序的清单。
 *
 * 两条通道本来就是同一份数据的两个入口：H5 记的餐会同步进 meal_logs，
 * 群侧 listArchive 又把 H5 来源过滤掉了，所以这里合并不会重复计数。
 * 只做展示与计数，不做热量/营养结论，也不合并同日同餐。
 */
import type { ArchiveMealView, RecordHistoryItem } from '../api.ts';

export type DayMealSourceLabel = '群里' | '单聊' | '这里';

export interface DayMealEntry {
  id: string;
  occurredAt: number;
  mealType: string;
  mealLabel: string;
  foods: string[];
  sourceLabel: DayMealSourceLabel;
  hasPhoto: boolean;
  /** 同日同餐疑似重复：只提示，不合并、不删除 */
  suspectedDuplicate: boolean;
}

export interface DayMealsSummary {
  meals: DayMealEntry[];
  count: number;
  /** 出现过的餐次（去重，按早/午/晚/加餐顺序） */
  mealTypes: string[];
  /** 例如「早餐、午餐」；没有记录时为空串 */
  mealTypesLabel: string;
}

const MEAL_ORDER = ['breakfast', 'lunch', 'dinner', 'snack'] as const;

const MEAL_LABELS: Record<string, string> = {
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
  snack: '加餐',
};

export function mealTypeLabel(mealType: string): string {
  return MEAL_LABELS[mealType] ?? '餐食';
}

export function localDateKey(at: Date = new Date()): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(
    at.getDate(),
  ).padStart(2, '0')}`;
}

interface MealContentShape {
  mealType?: string;
  confirmedFoods?: Array<{ name?: string }>;
}

export function summarizeDayMeals(
  items: RecordHistoryItem[],
  archiveMeals: ArchiveMealView[],
): DayMealsSummary {
  const meals: DayMealEntry[] = [];

  for (const item of items ?? []) {
    if (item.kind !== 'meal') continue;
    const content = (item.content ?? {}) as MealContentShape;
    const mealType = content.mealType ?? '';
    meals.push({
      id: item.id,
      occurredAt: item.occurredAt,
      mealType,
      mealLabel: mealTypeLabel(mealType),
      foods: (content.confirmedFoods ?? [])
        .map((food) => (food.name ?? '').trim())
        .filter(Boolean),
      sourceLabel: '这里',
      hasPhoto: false,
      suspectedDuplicate: item.duplication?.status === 'suspected',
    });
  }

  for (const meal of archiveMeals ?? []) {
    meals.push({
      id: meal.id,
      occurredAt: meal.occurredAt,
      mealType: meal.mealType,
      mealLabel: mealTypeLabel(meal.mealType),
      foods: (meal.foods ?? []).map((food) => food.name).filter(Boolean),
      sourceLabel: meal.channel === 'dm' ? '单聊' : '群里',
      hasPhoto: meal.hasPhoto,
      suspectedDuplicate: false,
    });
  }

  meals.sort((a, b) => a.occurredAt - b.occurredAt);

  const seen = new Set(meals.map((meal) => meal.mealType).filter(Boolean));
  const mealTypes: string[] = MEAL_ORDER.filter((type) => seen.has(type));
  for (const meal of meals) {
    if (meal.mealType && !mealTypes.includes(meal.mealType)) mealTypes.push(meal.mealType);
  }

  return {
    meals,
    count: meals.length,
    mealTypes,
    mealTypesLabel: mealTypes.map(mealTypeLabel).join('、'),
  };
}
