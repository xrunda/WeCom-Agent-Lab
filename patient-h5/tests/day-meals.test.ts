/**
 * 今日饮食汇总（件③）：合并「这里」与群里/单聊的餐，只计数、不合并、不重复。
 */
import { describe, expect, it } from 'vitest';

import { mealTypeLabel, summarizeDayMeals } from '../src/utils/dayMeals.ts';

const base = 1_700_000_000_000;

describe('今日饮食汇总', () => {
  it('合并 H5 记录与群/单聊存档餐，按时间排序并标注来源', () => {
    const summary = summarizeDayMeals(
      [
        {
          id: 'h5_lunch',
          kind: 'meal',
          occurredAt: base + 4 * 3600_000,
          occurredDate: '2026-12-20',
          content: { mealType: 'lunch', confirmedFoods: [{ name: '米饭' }, { name: '清炒菠菜' }] },
        },
        {
          id: 'h5_review',
          kind: 'evening_review',
          occurredAt: base + 10 * 3600_000,
          occurredDate: '2026-12-20',
          content: { sleep: 'good' },
        },
      ],
      [
        {
          id: 'archive_breakfast',
          occurredAt: base,
          mealType: 'breakfast',
          foods: [{ name: '小米粥' }, { name: '鸡蛋' }],
          hasPhoto: true,
          channel: 'group',
        },
        {
          id: 'archive_dinner',
          occurredAt: base + 9 * 3600_000,
          mealType: 'dinner',
          foods: [{ name: '山药排骨汤' }],
          hasPhoto: false,
          channel: 'dm',
        },
      ],
    );

    expect(summary.count).toBe(3);
    expect(summary.meals.map((meal) => meal.sourceLabel)).toEqual(['群里', '这里', '单聊']);
    expect(summary.meals.map((meal) => meal.mealLabel)).toEqual(['早餐', '午餐', '晚餐']);
    expect(summary.meals[1]!.foods).toEqual(['米饭', '清炒菠菜']);
    expect(summary.mealTypesLabel).toBe('早餐、午餐、晚餐');
    // 晚间回顾不算一餐
    expect(summary.meals.some((meal) => meal.id === 'h5_review')).toBe(false);
  });

  it('没有记录时返回稳定空结果', () => {
    const summary = summarizeDayMeals([], []);
    expect(summary).toEqual({ meals: [], count: 0, mealTypes: [], mealTypesLabel: '' });
  });

  it('同日同餐疑似重复只打标记，不合并、不删除', () => {
    const summary = summarizeDayMeals(
      [
        {
          id: 'h5_lunch',
          kind: 'meal',
          occurredAt: base,
          occurredDate: '2026-12-20',
          content: { mealType: 'lunch', confirmedFoods: [{ name: '米饭' }] },
          duplication: { status: 'suspected', suspectedIds: ['archive_lunch'] },
        },
      ],
      [
        {
          id: 'archive_lunch',
          occurredAt: base + 60_000,
          mealType: 'lunch',
          foods: [{ name: '米饭' }],
          hasPhoto: true,
          channel: 'group',
        },
      ],
    );
    expect(summary.count).toBe(2);
    expect(summary.meals.find((meal) => meal.id === 'h5_lunch')?.suspectedDuplicate).toBe(true);
    expect(summary.meals.find((meal) => meal.id === 'archive_lunch')?.suspectedDuplicate).toBe(false);
    // 餐次去重后仍只列一次
    expect(summary.mealTypesLabel).toBe('午餐');
  });

  it('餐次中文标签兜底', () => {
    expect(mealTypeLabel('breakfast')).toBe('早餐');
    expect(mealTypeLabel('unknown')).toBe('餐食');
  });
});
