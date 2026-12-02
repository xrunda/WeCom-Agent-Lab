/**
 * 患者端 Agent 感的统一口径：只从真实档案与今日数据里取话术。
 *
 * - 记忆点用于「我的」页的 Agent 卡与今天页的晨间简报；
 * - 每句话都必须能回指一条患者填写的档案，不编造「它记得」；
 * - 空数据时返回空数组/占位句，页面自己决定是否隐藏。
 */
import type { ProfileEntryView, TodayView } from '../api.ts';

export interface AgentMemory {
  key: string;
  /** 用于卡片上的短标签 */
  chip: string;
  /** 用于今天页第一人称简报的自然句 */
  sentence: string;
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
}

function shortList(items: string[], max = 2): string {
  return items.slice(0, max).join('、');
}

function entryOf(entries: ProfileEntryView[], fieldKey: ProfileEntryView['fieldKey']) {
  return entries.find((item) => item.fieldKey === fieldKey && item.status !== 'disputed');
}

/** 最多 3 条：忌口 / 口味 / 作息 / 目标，按安全相关程度排序。 */
export function agentMemories(entries: ProfileEntryView[]): AgentMemory[] {
  const memories: AgentMemory[] = [];

  const allergy = entryOf(entries, 'allergy');
  if (allergy && allergy.value.unknown === false) {
    const items = stringsOf(allergy.value.items);
    if (items.length > 0) {
      memories.push({
        key: 'allergy',
        chip: `忌口 · ${shortList(items)}`,
        sentence: `记得你忌口${shortList(items)}`,
      });
    }
  }

  const food = entryOf(entries, 'food_preference');
  if (food) {
    const dislikes = stringsOf(food.value.dislikes);
    const likes = stringsOf(food.value.likes);
    if (dislikes.length > 0) {
      memories.push({
        key: 'dislikes',
        chip: `不吃 · ${shortList(dislikes)}`,
        sentence: `记得你不吃${shortList(dislikes)}`,
      });
    } else if (likes.length > 0) {
      memories.push({
        key: 'likes',
        chip: `喜欢 · ${shortList(likes)}`,
        sentence: `记得你喜欢${shortList(likes)}`,
      });
    }
  }

  const sleep = entryOf(entries, 'sleep_time');
  if (sleep) {
    const bedtime = typeof sleep.value.bedtime === 'string' ? sleep.value.bedtime.trim() : '';
    if (bedtime) {
      memories.push({
        key: 'sleep',
        chip: `作息 · ${bedtime} 入睡`,
        sentence: `记得你通常 ${bedtime} 睡`,
      });
    }
  }

  const goal = entryOf(entries, 'goal');
  if (goal) {
    const items = stringsOf(goal.value.items);
    if (items.length > 0) {
      memories.push({
        key: 'goal',
        chip: `目标 · ${shortList(items)}`,
        sentence: `记得你想${shortList(items)}`,
      });
    }
  }

  return memories.slice(0, 3);
}

function formatTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * 今天页第一人称简报：按时段说「今天有什么 / 做到哪了 / 没做的怎么办」。
 * 只用 /today 的真实进度与 nextItem，不生成没有发生的事。
 */
export function agentBrief(input: {
  today: TodayView | null;
  memories: AgentMemory[];
  now?: number;
}): string {
  const { today, memories } = input;
  const memory = memories[0]?.sentence;
  const memorySuffix = memory ? ` ${memory}。` : '';

  if (!today) return '我在看今天的安排，马上就好。';

  const { done, missed, pending, total } = today.progress;
  if (total === 0) return '今天的计划还没排好，排好了我会放在这里。';

  if (pending === 0 && missed === 0) {
    return `今天的事都完成了，做得很好。早点休息，明天我再来。${memorySuffix}`.trim();
  }

  if (pending === 0 && missed > 0) {
    return `今天完成了 ${done} 件，有 ${missed} 件没做到。没做到的不用急，明天再接着来。`;
  }

  const hour = new Date(input.now ?? Date.now()).getHours();
  if (hour >= 18) {
    return `今天完成了 ${done} 件，还有 ${pending} 件没做。没做完的不用急，明天再接着来。`;
  }

  const next = today.nextItem;
  if (next) {
    const lead = `今天有 ${pending} 件小事，第一件 ${formatTime(next.scheduledAt)} ${next.title}。`;
    return `${lead}${memorySuffix}`.trim();
  }

  return memory ? `今天的安排都在这里，${memory}。` : '今天的安排都在这里，我陪你一件一件来。';
}
