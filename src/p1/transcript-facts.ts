/**
 * 从口述转写里提取体征（血糖 / 血压）。
 *
 * 视频/语音报备里常带数值：「餐后血糖 8.8」「血压 111/77」。
 * 数字类事实用确定性规则提取，不交给模型猜；提取不到就什么都不写。
 * 食物内容不做结构化——转写文本原样展示给患者确认，避免拆错菜名。
 */
export interface TranscriptFact {
  metric: 'glucose' | 'bp';
  value: number;
  secondaryValue?: number;
  /** 空腹 / 餐后 / 睡前 / 晨起 / 随机 */
  context?: string;
}

const CONTEXTS: Array<{ pattern: string; label: string }> = [
  { pattern: '空腹', label: '空腹' },
  { pattern: '餐前', label: '餐前' },
  { pattern: '餐后', label: '餐后' },
  { pattern: '饭后', label: '餐后' },
  { pattern: '睡前', label: '睡前' },
  { pattern: '晨起', label: '晨起' },
  { pattern: '早起', label: '晨起' },
  { pattern: '午后', label: '随机' },
  { pattern: '随机', label: '随机' },
];

function contextBefore(text: string, index: number): string | undefined {
  const window = text.slice(Math.max(0, index - 10), index);
  for (const item of CONTEXTS) {
    if (window.includes(item.pattern)) return item.label;
  }
  return undefined;
}

/** 血糖：2.0–30.0 mmol/L；取「血糖」附近最近的一个数 */
function parseGlucose(text: string): TranscriptFact[] {
  const facts: TranscriptFact[] = [];
  const pattern = /(?:血糖|血糖值)[^0-9]{0,8}(\d{1,2}(?:\.\d)?)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value < 2 || value > 30) continue;
    facts.push({ metric: 'glucose', value, ...(contextBefore(text, match.index) ? { context: contextBefore(text, match.index)! } : {}) });
  }
  return facts;
}

/** 血压：收缩压 70–250、舒张压 40–150；必须成对出现 */
function parseBloodPressure(text: string): TranscriptFact[] {
  const facts: TranscriptFact[] = [];
  const pattern = /(\d{2,3})\s*[\/／]\s*(\d{2,3})/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const systolic = Number(match[1]);
    const diastolic = Number(match[2]);
    if (systolic < 70 || systolic > 250) continue;
    if (diastolic < 40 || diastolic > 150 || diastolic >= systolic) continue;
    facts.push({
      metric: 'bp',
      value: systolic,
      secondaryValue: diastolic,
      ...(contextBefore(text, match.index) ? { context: contextBefore(text, match.index)! } : {}),
    });
  }
  return facts;
}

/** 有没有提到体征关键词；没提到就不解析，避免把「吃了 2 两」当血糖 */
export function extractTranscriptFacts(transcript: string): TranscriptFact[] {
  if (typeof transcript !== 'string' || transcript.trim() === '') return [];
  const text = transcript.trim();
  if (!text.includes('血糖') && !text.includes('血压') && !/[\/／]/.test(text)) return [];
  return [...parseGlucose(text), ...parseBloodPressure(text)];
}
