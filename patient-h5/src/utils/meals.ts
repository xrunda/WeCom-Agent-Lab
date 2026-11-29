import type { MealType } from '../api.ts';

export const MEAL_LABELS: Record<MealType, string> = {
  breakfast: '早餐',
  lunch: '午餐',
  dinner: '晚餐',
  snack: '加餐',
};

/** 按事项的计划时间判断这顿饭该记成什么，而不是按「现在几点」 */
export function mealTypeForTime(at: number): MealType {
  const hour = new Date(at).getHours();
  if (hour < 10) return 'breakfast';
  if (hour < 15) return 'lunch';
  if (hour < 21) return 'dinner';
  return 'snack';
}
