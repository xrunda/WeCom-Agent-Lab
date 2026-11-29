import { describe, expect, it } from 'vitest';
import { mealTypeForTime } from '../src/utils/meals.ts';

describe('mealTypeForTime', () => {
  it('按事项的计划时间判断餐次，而不是按当前时间', () => {
    const at = (hour: number): number => new Date(2026, 10, 29, hour, 30).getTime();
    expect(mealTypeForTime(at(7))).toBe('breakfast');
    expect(mealTypeForTime(at(9))).toBe('breakfast');
    expect(mealTypeForTime(at(10))).toBe('lunch');
    expect(mealTypeForTime(at(14))).toBe('lunch');
    expect(mealTypeForTime(at(15))).toBe('dinner');
    expect(mealTypeForTime(at(20))).toBe('dinner');
    expect(mealTypeForTime(at(21))).toBe('snack');
  });
});
