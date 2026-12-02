/**
 * 草稿借鉴话术：按本轮消息从启用话术里挑几条，作为语气与表达结构的参考。
 *
 * 为什么不是全量注入：话术正文单条可达 2000 字，全量塞进每轮提示词既费 token，
 * 也会让草稿退化成模板腔。这里只挑与本轮话题相关的少数几条，查不到就不注入。
 *
 * 为什么不能只靠分类名匹配：客户不会说「饮食」，只会说「中午吃什么好」，
 * 所以内置一份常见分类的触发词；自定义分类仍可靠分类名与标签命中。
 */

export interface ScriptHintRecord {
  id: string;
  category: string;
  title: string;
  content: string;
  tags?: string[];
}

export interface ScriptHintPort {
  /** 只含本租户、启用且未删除的话术 */
  listEnabled(): ScriptHintRecord[];
}

/** 单轮最多带几条 / 单条最多取多少字 / 整块字数上限 */
export const SCRIPT_HINT_MAX = 3;
export const SCRIPT_HINT_CHARS = 300;
const SCRIPT_HINT_TOTAL_CHARS = 900;

/** 常见分类的触发词：客户不会直接说分类名，靠这张表把话题对上 */
const CATEGORY_TRIGGERS: Record<string, readonly string[]> = {
  饮食: ['吃', '饭', '餐', '饿', '喝', '零食', '水果', '主食', '外卖', '加餐', '菜'],
  运动: ['运动', '跑步', '散步', '走路', '锻炼', '健身', '跳', '出汗', '腿'],
  情绪: ['焦虑', '烦', '难过', '紧张', '担心', '害怕', '压力', '哭', '情绪'],
  作息: ['睡', '熬夜', '失眠', '起夜', '作息', '困', '几点起'],
  复诊: ['复诊', '复查', '门诊', '挂号', '检查报告', '化验', '看医生'],
  转人工: ['转人工', '人工', '找顾问', '联系医生'],
  开场: ['你好', '您好', '在吗'],
};

function scoreScript(script: ScriptHintRecord, lowered: string): number {
  let score = 0;
  const category = script.category.trim();
  if (category !== '' && lowered.includes(category.toLowerCase())) score = 4;
  for (const trigger of CATEGORY_TRIGGERS[category] ?? []) {
    if (lowered.includes(trigger)) {
      score = Math.max(score, 3);
      break;
    }
  }
  for (const tag of script.tags ?? []) {
    const normalized = tag.trim().toLowerCase();
    if (normalized !== '' && lowered.includes(normalized)) {
      score = Math.max(score, 2);
      break;
    }
  }
  return score;
}

/** 命中本轮话题的话术，最多 max 条；全都不相关时返回空数组，宁可不注入 */
export function selectScriptHints(
  scripts: readonly ScriptHintRecord[],
  text: string,
  max: number = SCRIPT_HINT_MAX,
): ScriptHintRecord[] {
  const lowered = text.toLowerCase().trim();
  if (lowered === '') return [];
  return scripts
    .map((script) => ({ script, score: scoreScript(script, lowered) }))
    .filter((item) => item.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.script.title.localeCompare(b.script.title, 'zh-CN'),
    )
    .slice(0, max)
    .map((item) => item.script);
}

/**
 * 渲染成提示词片段。带上条目 id 是为了让模型能把用到的填进
 * reply_draft.citedScriptIds，命中统计才有口径。
 */
export function renderScriptHints(scripts: readonly ScriptHintRecord[]): string[] {
  if (scripts.length === 0) return [];
  const lines = [
    '【团队话术参考（只参考语气和说话结构，不要逐字照搬；与患者事实卡冲突时以事实卡为准）】',
  ];
  let budget = SCRIPT_HINT_TOTAL_CHARS;
  for (const script of scripts) {
    const content = script.content.trim().replace(/\s+/g, ' ');
    const clipped =
      content.length > SCRIPT_HINT_CHARS ? `${content.slice(0, SCRIPT_HINT_CHARS)}…` : content;
    if (clipped.length > budget) break;
    budget -= clipped.length;
    lines.push(`- [${script.category}] ${script.title}（${script.id}）：${clipped}`);
  }
  return lines.length > 1 ? lines : [];
}
