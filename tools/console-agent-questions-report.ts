/**
 * 管理 Agent 问题日志离线汇总（OPS-M1 / #335）。
 *
 * 读取 zhiban-console-agent 写入的 JSONL 问题日志，按归一化问题文本聚合，
 * 输出状态统计、疑似未支持数量和重复问题 Top N。不依赖后台/网络/凭据。
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { normalizeQuestionText } from '../src/p1/console-agent/question-log.ts';

export interface QuestionLogRecord {
  at: number;
  text: string;
  status: string;
  likelyUnsupported: boolean;
  unsupportedReason?: string;
  role?: string;
}

export interface ReportCliOptions {
  file: string;
  days?: number;
  top: number;
  help: boolean;
}

export type ParseReportArgsResult =
  | { ok: true; options: ReportCliOptions }
  | { ok: false; error: string };

export interface QuestionReportGroup {
  normalized: string;
  count: number;
  likelyUnsupportedCount: number;
  statuses: Record<string, number>;
  roles: Record<string, number>;
  lastAt: number;
  sample: string;
}

export interface QuestionReport {
  total: number;
  skipped: number;
  statusCounts: Record<string, number>;
  likelyUnsupported: number;
  topQuestions: QuestionReportGroup[];
  topUnsupported: QuestionReportGroup[];
}

export const REPORT_USAGE = `用法：
  node tools/console-agent-questions-report.ts [options]

选项：
  --file <path>   问题日志 JSONL 路径（默认取环境变量 ZHIBAN_CONSOLE_AGENT_QUESTION_LOG，未设置时为 console-agent-questions.jsonl）
  --days <n>      只统计最近 n 天（正整数；默认不过滤）
  --top <n>       每组输出前 n 个问题（正整数；默认 20）
  --help, -h      显示本帮助`;

function parsePositiveInt(raw: string, flag: string): { value?: number; error?: string } {
  if (!/^\d+$/.test(raw)) return { error: `${flag} 需为正整数` };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) return { error: `${flag} 需为正整数` };
  return { value };
}

export function parseQuestionReportArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): ParseReportArgsResult {
  const defaultFile =
    env.ZHIBAN_CONSOLE_AGENT_QUESTION_LOG?.trim() || 'console-agent-questions.jsonl';
  let file = defaultFile;
  let days: number | undefined;
  let top = 20;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--file' || arg.startsWith('--file=')) {
      const value = arg === '--file' ? argv[++i] : arg.slice('--file='.length);
      if (value === undefined || value.trim() === '') return { ok: false, error: '--file 需要非空路径' };
      file = value.trim();
      continue;
    }
    if (arg === '--days' || arg.startsWith('--days=')) {
      const raw = arg === '--days' ? argv[++i] : arg.slice('--days='.length);
      if (raw === undefined) return { ok: false, error: '--days 需要正整数' };
      const parsed = parsePositiveInt(raw, '--days');
      if (parsed.error) return { ok: false, error: parsed.error };
      days = parsed.value;
      continue;
    }
    if (arg === '--top' || arg.startsWith('--top=')) {
      const raw = arg === '--top' ? argv[++i] : arg.slice('--top='.length);
      if (raw === undefined) return { ok: false, error: '--top 需要正整数' };
      const parsed = parsePositiveInt(raw, '--top');
      if (parsed.error) return { ok: false, error: parsed.error };
      top = parsed.value!;
      continue;
    }
    return { ok: false, error: `未知参数：${arg}` };
  }

  return {
    ok: true,
    options: {
      file,
      ...(days !== undefined ? { days } : {}),
      top,
      help,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseQuestionLogContent(content: string): {
  records: QuestionLogRecord[];
  skipped: number;
} {
  const records: QuestionLogRecord[] = [];
  let skipped = 0;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skipped += 1;
      continue;
    }
    if (
      !isRecord(parsed) ||
      typeof parsed.text !== 'string' ||
      typeof parsed.at !== 'number' ||
      !Number.isFinite(parsed.at) ||
      typeof parsed.status !== 'string'
    ) {
      skipped += 1;
      continue;
    }
    records.push({
      at: parsed.at,
      text: parsed.text,
      status: parsed.status,
      likelyUnsupported: parsed.likelyUnsupported === true,
      ...(typeof parsed.unsupportedReason === 'string'
        ? { unsupportedReason: parsed.unsupportedReason }
        : {}),
      ...(typeof parsed.role === 'string' ? { role: parsed.role } : {}),
    });
  }
  return { records, skipped };
}

function increment(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function compareGroup(a: QuestionReportGroup, b: QuestionReportGroup): number {
  return (
    b.count - a.count ||
    b.lastAt - a.lastAt ||
    a.normalized.localeCompare(b.normalized, 'zh-CN')
  );
}

export function buildQuestionReport(
  records: QuestionLogRecord[],
  options: { days?: number; top: number; now?: number; skipped?: number },
): QuestionReport {
  const now = options.now ?? Date.now();
  const cutoff = options.days !== undefined ? now - options.days * 86_400_000 : undefined;
  const filtered =
    cutoff === undefined ? records : records.filter((record) => record.at >= cutoff);

  const statusCounts: Record<string, number> = {};
  let likelyUnsupported = 0;
  const groups = new Map<string, QuestionReportGroup>();
  for (const record of filtered) {
    increment(statusCounts, record.status);
    if (record.likelyUnsupported) likelyUnsupported += 1;
    const normalized = normalizeQuestionText(record.text) || '(空问题)';
    let group = groups.get(normalized);
    if (!group) {
      group = {
        normalized,
        count: 0,
        likelyUnsupportedCount: 0,
        statuses: {},
        roles: {},
        lastAt: record.at,
        sample: record.text,
      };
      groups.set(normalized, group);
    }
    group.count += 1;
    if (record.likelyUnsupported) group.likelyUnsupportedCount += 1;
    increment(group.statuses, record.status);
    if (record.role) increment(group.roles, record.role);
    if (record.at > group.lastAt) group.lastAt = record.at;
  }

  const allGroups = [...groups.values()];
  const topQuestions = [...allGroups].sort(compareGroup).slice(0, options.top);
  const topUnsupported = allGroups
    .filter((group) => group.likelyUnsupportedCount > 0)
    .sort(
      (a, b) =>
        b.likelyUnsupportedCount - a.likelyUnsupportedCount ||
        b.count - a.count ||
        b.lastAt - a.lastAt ||
        a.normalized.localeCompare(b.normalized, 'zh-CN'),
    )
    .slice(0, options.top);

  return {
    total: filtered.length,
    skipped: options.skipped ?? 0,
    statusCounts,
    likelyUnsupported,
    topQuestions,
    topUnsupported,
  };
}

function formatTime(at: number): string {
  return new Date(at).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z');
}

function truncate(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function formatGroupLine(group: QuestionReportGroup, index: number, markUnsupported: boolean): string {
  const roles = Object.entries(group.roles)
    .map(([role, count]) => `${role}×${count}`)
    .join(',');
  const statuses = Object.entries(group.statuses)
    .map(([status, count]) => `${status}×${count}`)
    .join(',');
  const parts = [
    `${index + 1}. ${group.count} 次`,
    markUnsupported ? `疑似未支持 ${group.likelyUnsupportedCount}` : null,
    `最近 ${formatTime(group.lastAt)}`,
    statuses ? `状态 ${statuses}` : null,
    roles ? `角色 ${roles}` : null,
    `归一化：${group.normalized}`,
    `示例：${truncate(group.sample)}`,
  ].filter((part): part is string => part !== null);
  return parts.join(' | ');
}

export function formatQuestionReport(
  report: QuestionReport,
  options: { file: string; days?: number; top: number },
): string {
  const lines: string[] = [];
  lines.push(`问题日志：${options.file}`);
  lines.push(
    `总问题数：${report.total}${report.skipped > 0 ? `（解析跳过坏行：${report.skipped}）` : ''}`,
  );
  if (options.days !== undefined) lines.push(`时间范围：最近 ${options.days} 天`);
  const statuses = Object.entries(report.statusCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, count]) => `${status}=${count}`)
    .join(', ');
  lines.push(`按状态：${statuses || '（无）'}`);
  lines.push(`疑似未支持：${report.likelyUnsupported}`);
  lines.push('');
  lines.push(`【疑似未支持问题 Top ${options.top}】`);
  if (report.topUnsupported.length === 0) lines.push('（无）');
  report.topUnsupported.forEach((group, index) => {
    lines.push(formatGroupLine(group, index, true));
  });
  lines.push('');
  lines.push(`【问题 Top ${options.top}（按重复次数）】`);
  if (report.topQuestions.length === 0) lines.push('（无）');
  report.topQuestions.forEach((group, index) => {
    lines.push(formatGroupLine(group, index, false));
  });
  return lines.join('\n');
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseQuestionReportArgs(argv);
  if (!parsed.ok) {
    console.error(`参数错误：${parsed.error}`);
    console.error(REPORT_USAGE);
    return 2;
  }
  if (parsed.options.help) {
    console.log(REPORT_USAGE);
    return 0;
  }
  const { file, days, top } = parsed.options;
  let content: string;
  try {
    content = await readFile(file, 'utf8');
  } catch (error) {
    console.error(`读取日志失败：${error instanceof Error ? error.name : 'UNKNOWN'}`);
    return 1;
  }
  const { records, skipped } = parseQuestionLogContent(content);
  const report = buildQuestionReport(records, {
    ...(days !== undefined ? { days } : {}),
    top,
    skipped,
  });
  console.log(formatQuestionReport(report, { file, ...(days !== undefined ? { days } : {}), top }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
