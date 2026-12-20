/**
 * #34 / #63 / #56 的运行时编排。
 *
 * 流程：
 *   存档消息 → PatientService.routeInbound → 合并窗口 → 患者长期会话 →
 *   Agent 回合 → reply_draft 工具 → PatientBridge → C2 入队 → 顾问卡片
 *
 * 降级：回合超时 / 模型报错 / 没调工具 → 模板草稿（fallback=true）。
 * 核验结果通过 injectContext 写回会话，不唤醒新回合。
 */
import { InboundMerger, mediaPaths, messageIds, summarizeMessages, videoPath } from './merge.ts';
import { buildPatientFacts } from './patient-facts.ts';
import {
  buildSystemPrompt,
  buildTurnPrompt,
  fallbackBody,
  speakerLabel,
} from './persona.ts';
import type { PatientService } from './patient-service.ts';
import type { PatientSessionPort, RuntimeStats } from './session-port.ts';
import type { PatientBridge } from './session-port.ts';
import type { DraftReviewInput, DraftReviewOptions, DraftReviewResult } from './guard.ts';
import { renderScriptHints, selectScriptHints, type ScriptHintPort } from './script-hints.ts';
import type {
  AgentCapabilities,
  AgentReplyDraftInput,
  AgentReplySkipInput,
  ConsentStatus,
  InboundMessage,
  ManagedGroup,
  MergedInbound,
  Patient,
  PatientMemoryPort,
  RouteDecision,
  Speaker,
  TenantAgentSettings,
} from './types.ts';
import { riskLabel } from '../c2/message.ts';
import { ReminderThrottle } from '../c2/reminders.ts';
import type { RiskLevel, VerifyOutcome } from '../c2/types.ts';
import type { ChronicProfile, ChronicRecordInput } from './chronic.ts';
import {
  IMAGE_MAX_BYTES,
  IMAGE_MAX_PER_TURN,
  MEAL_CONFIDENCE_ASK,
  imageFallbackBody,
  loadTurnImages,
  type ImageClassifyInput,
  type LoadedImages,
  type MealLogInput,
  type MealLogRecord,
} from './vision.ts';

interface GroupContextItem {
  speaker: Speaker;
  text: string;
  at: number;
}

interface RevisionRequest {
  draftId: string;
  instruction: string;
  currentVersion: number;
}

/** 侧边栏「草稿生成中」状态；超过这个时间没等到草稿就认为已经结束，避免异常路径卡住占位 */
const DRAFT_ACTIVITY_STALE_MS = 3 * 60_000;

/** 同一份草稿的风险提醒最短间隔：改稿可能逐版命中，提醒只发一次，由顾问看侧边栏 */
const GUARD_NOTIFY_REPEAT_MS = 30 * 60_000;

export interface DraftActivity {
  state: 'queued' | 'generating';
  since: number;
  /** 回合产出的草稿 id；草稿推到顾问侧后占位提示退出 */
  draftId?: string;
}

interface ActiveTurn {
  id: string;
  sessionId: string;
  patient: Patient;
  group: ManagedGroup;
  messages: InboundMessage[];
  speaker: Speaker;
  source: 'inbound' | 'proactive';
  startedAt: number;
  replied: boolean;
  skipped: boolean;
  closed: boolean;
  /** 本轮产出的草稿 id；改写时为新版本 */
  draftId?: string;
  draftVersion?: number;
  revision?: RevisionRequest;
  /** #40：沙盒回合，草稿回控制台而不是 C2 */
  sandbox?: SandboxDraftSink;
  /** #55：本轮实际注入的图片张数 / 加载失败张数 */
  imageCount?: number;
  imageFailed?: number;
  /** 读入成功的图片路径（按消息顺序）；多图餐食记录据此关联全部原图 */
  imageMediaPaths?: string[];
  /** 模型通过 image_classify 提交的类型 */
  imageKinds?: string[];
  /** 本轮写入的饮食记录 id；有值说明图片已被当作餐食处理 */
  mealLogIds?: string[];
}

/** #40 沙盒患者/群的最小视图，由控制台插件传入 */
export interface SandboxPatientLike {
  id: string;
  tenantId: string;
  displayName: string;
  externalUserId: string;
}

export interface SandboxGroupLike {
  id: string;
  roomId: string;
  name: string;
}

export interface SandboxTurnInput {
  sessionId: string;
  patient: SandboxPatientLike;
  group: SandboxGroupLike;
  text: string;
  /** #55：沙盒图片落盘路径（控制台上传后由 media store 提供） */
  mediaPaths: string[];
  at: number;
}

export interface SandboxDraftInput {
  sessionId: string;
  patientId: string;
  groupId: string;
  groupName: string;
  body: string;
  inboundSummary: string;
  riskLevel: 'low' | 'medium' | 'high';
  fallback: boolean;
  /** #55 / #64：图片类型，控制台沙盒展示与评测使用 */
  mediaKinds?: string[];
  advisorId?: string;
  citedMemoryIds?: string[];
  citedKnowledgeIds?: string[];
}

/** 由 zhiban-console 提供：沙盒草稿交回控制台，不进入 C2 队列 */
export interface SandboxDraftSink {
  enqueueDraft(input: SandboxDraftInput): { draftId: string; version: number };
}

export interface DraftGuardPort {
  review(input: DraftReviewInput, options?: DraftReviewOptions): DraftReviewResult;
  /** 关键词初筛（不产生副作用）；没有它时跳过语义复核 */
  checkDraft?(input: DraftReviewInput): {
    flagHits: string[];
    flagHitNames: string[];
  };
  /**
   * 初筛 → 语义复核 → 落判定的完整链路。
   * 有这一层时草稿入队会等它返回；没有就退回同步的 `review`（纯关键词）。
   */
  reviewDraft?(input: DraftReviewInput): Promise<DraftReviewResult>;
  /** 草稿入队后回填 draftId（guard 未实现时忽略） */
  linkDraft?(alertId: string, draftId: string): void;
}

export interface PatientAgentRuntimeOptions {
  service: PatientService;
  settings: TenantAgentSettings;
  bridge: PatientBridge;
  sessions: PatientSessionPort;
  emit: (type: string, data: unknown) => void;
  logger?: (line: string) => void;
  mergeWindowMs?: number;
  mergeMaxWaitMs?: number;
  turnTimeoutMs?: number;
  now?: () => number;
  schedule?: (fn: () => void, delayMs: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
  /** #37：草稿产出后的红线后校验；未安装 zhiban-guard 时为空 */
  guard?: DraftGuardPort;
  /** #35：长期记忆注入 */
  memory?: PatientMemoryPort;
  /** 团队话术参考：控制台插件后加载，懒取；未安装时不注入 */
  scripts?: () => ScriptHintPort | undefined;
  /** #35 / #36：已安装的能力，决定系统提示词里出现哪些工具约定 */
  capabilities?: () => AgentCapabilities;
  /** #36：同一顾问每小时最多主动草稿数，默认 6 */
  maxProactivePerHour?: number;
  /** 懒取控制台的沙盒接收端；控制台插件可能后加载 */
  sandboxSink?: () => SandboxDraftSink | undefined;
  /** #55：单张图片上限，默认 10 MB */
  imageMaxBytes?: number;
  /** #55：单轮最多注入图片数，默认 4 */
  imageMaxPerTurn?: number;
}

export type ProactiveTurnInput = {
  patientId: string;
  planId: string;
  title: string;
};

export type ProactiveTurnResult =
  | { status: 'draft'; draftId: string; version: number }
  | { status: 'skipped' }
  | { status: 'deferred'; retryAt: number; reason: 'ACTIVE_TURN' | 'HOURLY_LIMIT' }
  | { status: 'failed'; reason: string };

const VERIFY_TEXT: Record<VerifyOutcome, string> = {
  VERIFIED: '✅ 已核验：草稿正文已在群里找到',
  EDIT_SENT: '✏️ 已发送（内容有改动）：找到了相近正文',
  MISROUTE_ALERT: '⚠️ 发错群：回复出现在别的群，需要人工处理',
  UNVERIFIED: '❌ 未核验：没有在目标群找到这条正文',
};

function normalize(text: string): string {
  return text.replace(/\s+/g, '').trim();
}

export class PatientAgentRuntime {
  private readonly service: PatientService;
  private settings: TenantAgentSettings;
  private readonly bridge: PatientBridge;
  private readonly sessions: PatientSessionPort;
  private readonly emit: (type: string, data: unknown) => void;
  private readonly logger?: (line: string) => void;
  private readonly sandboxSink?: () => SandboxDraftSink | undefined;
  private readonly merger: InboundMerger;
  private readonly turnTimeoutMs: number;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, delayMs: number) => unknown;
  private readonly cancelSchedule: (handle: unknown) => void;
  private readonly guard?: DraftGuardPort;
  private readonly memory?: PatientMemoryPort;
  private readonly scripts?: () => ScriptHintPort | undefined;
  private readonly capabilities?: () => AgentCapabilities;
  private readonly maxProactivePerHour: number;
  private readonly imageMaxBytes: number;
  private readonly imageMaxPerTurn: number;

  private readonly flushTimers = new Map<string, unknown>();
  private readonly activeBySession = new Map<string, ActiveTurn>();
  private readonly activeByPatient = new Map<string, ActiveTurn>();
  private readonly queuedMessages = new Map<string, InboundMessage[]>();
  /** 客户消息已收到、草稿还没推到顾问侧：给侧边栏一个可展示的进度，不落盘 */
  private readonly draftActivity = new Map<string, DraftActivity>();
  /** #37：最近一次入站文本，改稿回合没有新消息时用于急症复核；不落盘、不进日志 */
  private readonly lastInboundText = new Map<string, string>();
  private readonly groupContext = new Map<string, GroupContextItem[]>();
  /** #36：顾问 → 最近一小时内已入队的主动草稿时间 */
  private readonly proactiveFiredAt = new Map<string, number[]>();
  /** 风险提醒按草稿去重：改稿逐版命中时不连发，事件与告警照旧 */
  private readonly guardThrottle = new ReminderThrottle(GUARD_NOTIFY_REPEAT_MS);
  private readonly localStats = {
    mergedBatches: 0,
    contextMessages: 0,
    revisions: 0,
    duplicatesSkipped: 0,
    proactiveDrafts: 0,
    proactiveSkipped: 0,
    proactiveDeferred: 0,
  };
  private turnSeq = 0;

  constructor(options: PatientAgentRuntimeOptions) {
    this.service = options.service;
    this.settings = options.settings;
    this.bridge = options.bridge;
    this.sessions = options.sessions;
    this.emit = options.emit;
    this.logger = options.logger;
    this.sandboxSink = options.sandboxSink;
    this.now = options.now ?? (() => Date.now());
    this.schedule =
      options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs));
    this.cancelSchedule =
      options.cancelSchedule ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.turnTimeoutMs = options.turnTimeoutMs ?? 15_000;
    this.guard = options.guard;
    this.memory = options.memory;
    this.scripts = options.scripts;
    this.capabilities = options.capabilities;
    this.maxProactivePerHour = options.maxProactivePerHour ?? 6;
    this.imageMaxBytes = options.imageMaxBytes ?? IMAGE_MAX_BYTES;
    this.imageMaxPerTurn = options.imageMaxPerTurn ?? IMAGE_MAX_PER_TURN;
    this.merger = new InboundMerger({
      windowMs: options.mergeWindowMs ?? 30_000,
      maxWaitMs: options.mergeMaxWaitMs ?? 120_000,
    });
  }

  /** 系统提示词由租户设置生成，插件启动时注册到 Agent 预设 */
  systemPrompt(): string {
    return buildSystemPrompt(
      this.settings,
      this.capabilities?.() ?? { memory: false, care: false },
    );
  }

  /** 患者端 H5 展示用：当前租户的 Agent 名称 */
  agentIdentity(): { agentName: string } {
    return { agentName: this.settings.agentName };
  }

  /**
   * #41 租户设置即时生效：人设字段下一轮回合使用。
   * 已存在的 DSH 会话系统提示词不会重建，插件会额外注入一条设置更新上下文。
   */
  applySettings(
    patch: Partial<Pick<TenantAgentSettings, 'agentName' | 'patientTerm' | 'tone'>>,
  ): void {
    if (typeof patch.agentName === 'string' && patch.agentName.trim() !== '') {
      this.settings.agentName = patch.agentName.trim();
    }
    if (typeof patch.patientTerm === 'string' && patch.patientTerm.trim() !== '') {
      this.settings.patientTerm = patch.patientTerm.trim();
    }
    if (typeof patch.tone === 'string' && patch.tone.trim() !== '') {
      this.settings.tone = patch.tone.trim();
    }
  }

  /** 插件卸载：取消合并定时器，丢弃未放行的批次 */
  dispose(): void {
    for (const handle of this.flushTimers.values()) this.cancelSchedule(handle);
    this.flushTimers.clear();
    this.merger.clear();
    this.activeBySession.clear();
    this.activeByPatient.clear();
    this.queuedMessages.clear();
    this.draftActivity.clear();
    this.lastInboundText.clear();
    this.groupContext.clear();
  }

  stats(): RuntimeStats {
    return { ...this.service.store.stats(), ...this.localStats };
  }

  /** #37：escalate_to_human 用会话 id 反查患者；只覆盖进行中的回合 */
  patientForSession(sessionId: string): string | undefined {
    return this.activeBySession.get(sessionId)?.patient.id;
  }

  /**
   * 单聊入口：按外部成员找到患者的主服务群。
   * 只返回 serving 且已分配顾问的群——单聊草稿、饮食/体征/记忆都挂到这条群会话上。
   */
  patientGroupByExternal(externalUserId: string):
    | { patientId: string; groupId: string; roomId: string; displayName: string }
    | undefined {
    const patient = this.service.store
      .listPatients()
      .find((item) => item.externalUserId === externalUserId && item.deletedAt === undefined);
    if (!patient) return undefined;
    const bindings = [...this.service.store.listBindingsByPatient(patient.id)].sort(
      (a, b) => Number(b.isPrimary) - Number(a.isPrimary),
    );
    for (const binding of bindings) {
      const group = this.service.store.getGroup(binding.groupId);
      if (!group || group.deletedAt !== undefined) continue;
      if (group.status !== 'serving' || !group.advisorId) continue;
      return {
        patientId: patient.id,
        groupId: group.id,
        roomId: group.roomId,
        displayName: patient.displayName,
      };
    }
    return undefined;
  }

  /**
   * 侧边栏「草稿生成中」：客户消息已经进队列或正在回合里，草稿还没推到顾问侧。
   * 只读内存状态，不触发任何生成；草稿推到 PUSHED 后自动退出，由草稿卡片接管。
   */
  draftProgress(roomId: string): DraftActivity | undefined {
    const activity = this.draftActivity.get(roomId);
    if (!activity) return undefined;
    if (activity.draftId) {
      const draft = this.bridge.getDraft(activity.draftId);
      if (draft && draft.status !== 'QUEUED') {
        this.draftActivity.delete(roomId);
        return undefined;
      }
    }
    if (this.now() - activity.since > DRAFT_ACTIVITY_STALE_MS) {
      this.draftActivity.delete(roomId);
      return undefined;
    }
    return { ...activity };
  }

  // ---------- 群发现 ----------

  observeRooms(
    rooms: Array<{
      roomId: string;
      members: Array<{
        id: string;
        isExternal: boolean;
        lastActiveAt: number;
        /** 客户联系 API 拿到的群昵称；缺省时患者域回退 id 尾号 */
        displayName?: string;
      }>;
      /** 企微里当前的群名；缺省时保持原名称，控制台手工改名优先 */
      groupName?: string;
      /** 整群昵称映射；用于更新本轮未发言的成员并回填患者 */
      memberNames?: Record<string, string>;
      /** 会话存档同意状态；由企微 check_room_agree 返回，缺省时保持原状态 */
      memberConsent?: Record<string, ConsentStatus>;
    }>,
  ): void {
    for (const room of rooms) {
      this.service.observeGroup(room.roomId, room.members, {
        groupName: room.groupName,
        groupNameSource: 'api',
        memberNames: room.memberNames,
        memberConsent: room.memberConsent,
      });
    }
  }

  // ---------- 入站 ----------

  /**
   * 返回 true 表示这条消息由患者域接管（服务群或采集群），
   * zhiban-wecom 不应再走模板草稿。
   */
  routeInbound(message: InboundMessage): { handled: boolean; decision: RouteDecision } {
    const decision = this.service.routeInbound(message);
    if (decision.action === 'ignore') {
      if (decision.consentNotice) {
        this.log(`成员未同意存档，跳过自动服务 room=${message.roomId}`);
      }
      return { handled: decision.reason !== 'GROUP_UNKNOWN', decision };
    }
    if (decision.action === 'context') {
      this.handleContext(message, decision);
      return { handled: true, decision };
    }

    this.merger.add(message);
    // 侧边栏据此显示「草稿生成中」：合并窗口 + 回合大约几十秒，没有占位就是一段空白等待
    if (!this.draftActivity.has(message.roomId)) {
      this.draftActivity.set(message.roomId, { state: 'queued', since: this.now() });
    }
    this.scheduleFlush(message.roomId);
    return { handled: true, decision };
  }

  /** 定时器或测试直接调用：放行安静满窗口的批次 */
  async flushDue(): Promise<void> {
    for (const roomId of this.merger.flushDue(this.now())) {
      const messages = this.merger.take(roomId);
      if (messages.length === 0) continue;
      await this.runBatch(messages);
    }
  }

  // ---------- 主动计划回合（#36） ----------

  /**
   * 计划到期后由 zhiban-care 调用。
   * 优先级：患者正在回合中时顺延，不抢资源；同一顾问每小时主动草稿数超限也顺延。
   */
  async startProactiveTurn(input: ProactiveTurnInput): Promise<ProactiveTurnResult> {
    const patient = this.service.store.getPatient(input.patientId);
    if (!patient) return { status: 'failed', reason: 'PATIENT_NOT_FOUND' };
    if (patient.status !== 'serving') return { status: 'failed', reason: 'PATIENT_NOT_SERVING' };
    if (patient.consent === 'disagreed') return { status: 'failed', reason: 'CONSENT_DISAGREED' };

    const bindings = [...this.service.store.listBindingsByPatient(patient.id)].sort(
      (a, b) => Number(b.isPrimary) - Number(a.isPrimary),
    );
    const binding = bindings[0];
    const group = binding ? this.service.store.getGroup(binding.groupId) : undefined;
    if (!group) return { status: 'failed', reason: 'GROUP_NOT_FOUND' };
    if (group.status !== 'serving') return { status: 'failed', reason: 'GROUP_NOT_SERVING' };

    const now = this.now();
    const advisorId = group.advisorId ?? this.settings.advisorId;

    // 患者提问优先：回合中、排队中，或还有消息在连发合并窗口内，都先让路
    const inboundPending = bindings.some((item) => {
      const bound = this.service.store.getGroup(item.groupId);
      return bound ? this.merger.pending(bound.roomId) > 0 : false;
    });
    if (this.activeByPatient.has(patient.id) || this.queuedMessages.has(patient.id) || inboundPending) {
      this.localStats.proactiveDeferred += 1;
      return { status: 'deferred', reason: 'ACTIVE_TURN', retryAt: now + 30_000 };
    }

    const fired = (this.proactiveFiredAt.get(advisorId) ?? []).filter(
      (at) => at > now - 3_600_000,
    );
    this.proactiveFiredAt.set(advisorId, fired);
    if (fired.length >= this.maxProactivePerHour) {
      this.localStats.proactiveDeferred += 1;
      const oldest = fired[0] ?? now;
      return { status: 'deferred', reason: 'HOURLY_LIMIT', retryAt: oldest + 3_600_000 + 1_000 };
    }

    const speaker: Speaker = {
      id: patient.externalUserId ?? patient.id,
      displayName: patient.displayName,
      role: 'self',
      isExternal: true,
    };
    const merged: MergedInbound = {
      id: `proactive_${++this.turnSeq}`,
      roomId: group.roomId,
      groupId: group.id,
      groupName: group.name,
      patientId: patient.id,
      advisorId,
      messages: [],
      speaker,
      source: 'proactive',
      proactive: { planId: input.planId, title: input.title },
      mergedAt: now,
      lastMessageAt: now,
    };
    this.emit('patient.proactive.started', {
      patientId: patient.id,
      groupId: group.id,
      planId: input.planId,
    });
    this.log(`主动计划触发回合 patient=${patient.id} plan=${input.planId}`);

    const turn = await this.executeTurn(merged);
    if (!turn) return { status: 'failed', reason: 'SESSION_FAILED' };
    if (turn.skipped) {
      this.localStats.proactiveSkipped += 1;
      return { status: 'skipped' };
    }
    if (turn.replied && turn.draftId) {
      this.localStats.proactiveDrafts += 1;
      const stamps = this.proactiveFiredAt.get(advisorId) ?? [];
      stamps.push(now);
      this.proactiveFiredAt.set(advisorId, stamps.filter((at) => at > now - 3_600_000));
      return { status: 'draft', draftId: turn.draftId, version: turn.draftVersion ?? 1 };
    }
    return { status: 'failed', reason: 'NO_DRAFT' };
  }

  /** #35：记忆工具用会话 id 找患者与当前消息 */
  patientContextForSession(sessionId: string):
    | { patientId: string; sourceMsgId?: string; defaultSubject: 'self' | 'family' | 'unknown' }
    | undefined {
    const turn = this.activeBySession.get(sessionId);
    if (!turn) return undefined;
    const role = turn.speaker.role;
    const defaultSubject =
      turn.source === 'proactive' ? 'self' : role === 'self' ? 'self' : role === 'family' ? 'family' : 'unknown';
    return {
      patientId: turn.patient.id,
      sourceMsgId: turn.messages.at(-1)?.msgid,
      defaultSubject,
    };
  }

  private scheduleFlush(roomId: string): void {
    if (this.flushTimers.has(roomId)) return;
    // 不能固定等 windowMs：定时器可能在「最后一条消息」之后不足 30 秒就到点
    // （例如图片先到、文字 10 秒后才到）。到点后若仍未满静默窗口，必须按
    // 剩余时间重排，否则这一批会永远留在合并队列里。
    const delay = this.merger.msUntilDue(roomId, this.now());
    const handle = this.schedule(() => {
      this.flushTimers.delete(roomId);
      void this.flushDue()
        .catch((error: unknown) => {
          this.log(`合并放行失败：${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          if (this.merger.pending(roomId) > 0) this.scheduleFlush(roomId);
        });
    }, delay);
    this.flushTimers.set(roomId, handle);
  }

  private async runBatch(messages: InboundMessage[]): Promise<void> {
    const last = messages[messages.length - 1];
    if (!last) return;
    const decision = this.service.routeInbound(last);
    if (decision.action === 'ignore') {
      // 放行时被忽略（未同意存档 / 群已停用）：不再有草稿，收掉侧边栏的生成中占位
      this.draftActivity.delete(last.roomId);
      return;
    }
    if (decision.action === 'context') {
      for (const message of messages) this.handleContext(message, decision);
      return;
    }

    const patient = decision.patientId ? this.service.store.getPatient(decision.patientId) : undefined;
    const group = decision.groupId ? this.service.store.getGroup(decision.groupId) : undefined;
    if (!patient || !group) return;

    this.localStats.mergedBatches += 1;
    const speaker = this.service.resolveSpeaker(group, last.from);
    const merged: MergedInbound = {
      id: `batch_${++this.turnSeq}`,
      roomId: group.roomId,
      groupId: group.id,
      groupName: group.name,
      patientId: patient.id,
      advisorId: group.advisorId ?? this.settings.advisorId,
      messages,
      speaker,
      source: 'inbound',
      mergedAt: this.now(),
      lastMessageAt: last.msgtime,
    };
    this.emit('patient.inbound.merged', {
      patientId: patient.id,
      groupId: group.id,
      batchId: merged.id,
      messageCount: messages.length,
      mediaCount: mediaPaths(messages).length,
      speakerRole: speaker.role,
    });
    this.log(`合并 ${messages.length} 条输入 → 患者 ${patient.id} 回合`);
    await this.enqueueTurn(merged);
  }

  /** 采集群 / 内部员工发言：只写上下文，不唤醒回合 */
  private handleContext(message: InboundMessage, decision: RouteDecision): void {
    const group = this.service.store.getGroupByRoomId(message.roomId);
    if (!group) return;
    const speaker = this.service.resolveSpeaker(group, message.from);
    if (!speaker.isExternal) {
      const verified = this.bridge.listVerifiedBodies(message.from);
      if (verified.some((body) => normalize(body) === normalize(message.text))) {
        this.localStats.duplicatesSkipped += 1;
        return;
      }
    }

    const patient = decision.patientId
      ? this.service.store.getPatient(decision.patientId)
      : this.service.patientForGroup(group.id);
    if (!patient) return;

    const items = this.groupContext.get(patient.id) ?? [];
    items.push({ speaker, text: message.text, at: message.msgtime });
    this.groupContext.set(patient.id, items.slice(-8));

    void this.sessions
      .ensure(patient)
      .then((session) =>
        this.sessions.injectContext(
          session.sessionId,
          `[群上下文] ${speakerLabel(speaker)}：${message.msgtype === 'image' ? '[图片]' : message.text}`,
        ),
      )
      .catch((error: unknown) => {
        this.log(`上下文注入失败：${error instanceof Error ? error.message : String(error)}`);
      });
    this.localStats.contextMessages += 1;
    this.emit('patient.context.injected', {
      patientId: patient.id,
      groupId: group.id,
      speakerRole: speaker.role,
    });
  }

  // ---------- 回合 ----------

  private async enqueueTurn(merged: MergedInbound): Promise<void> {
    if (this.activeByPatient.has(merged.patientId)) {
      const queue = this.queuedMessages.get(merged.patientId) ?? [];
      queue.push(...merged.messages);
      this.queuedMessages.set(merged.patientId, queue);
      this.log(`患者 ${merged.patientId} 上一轮未结束，新增 ${merged.messages.length} 条排队`);
      return;
    }
    await this.executeTurn(merged);
  }

  /**
   * 团队话术参考：按本轮消息挑几条，只作语气与结构参考。
   * 主动回合没有患者输入，改稿回合则沿用上一次的患者原话。
   */
  private scriptHintLines(merged: MergedInbound): string[] | undefined {
    const port = this.scripts?.();
    if (!port || merged.proactive) return undefined;
    const text =
      merged.messages.map((message) => message.text ?? '').join('\n').trim() ||
      this.lastInboundText.get(merged.patientId) ||
      '';
    if (text.trim() === '') return undefined;
    const picked = selectScriptHints(port.listEnabled(), text);
    if (picked.length === 0) return undefined;
    // 只带 id，不带正文：用于控制台区分「检索到」与「模型真的引用」。
    // 改稿回合沿用上次患者原话，会再注入一次，按每个 Agent 回合计。
    this.emit('script.injected', {
      patientId: merged.patientId,
      groupId: merged.groupId,
      turnId: merged.id,
      scriptIds: picked.map((script) => script.id),
    });
    return renderScriptHints(picked);
  }

  private async executeTurn(
    merged: MergedInbound,
    revision?: RevisionRequest,
  ): Promise<ActiveTurn | undefined> {
    const patient = this.service.store.getPatient(merged.patientId);
    const group = this.service.store.getGroup(merged.groupId);
    if (!patient || !group) return undefined;

    if (merged.messages.length > 0) {
      this.lastInboundText.set(
        merged.patientId,
        merged.messages
          .map((message) => message.text)
          .join('\n')
          .slice(0, 4000),
      );
    }

    let record;
    try {
      record = await this.sessions.ensure(patient);
    } catch (error) {
      this.log(`患者会话创建失败：${error instanceof Error ? error.message : String(error)}`);
      if (merged.source === 'proactive') {
        this.emit('patient.proactive.failed', {
          patientId: patient.id,
          planId: merged.proactive?.planId,
          reason: 'SESSION_FAILED',
        });
      } else {
        await this.fallback(merged, undefined, group);
      }
      return undefined;
    }

    // #55：图片按 M0 已验证的附件格式注入；读不到时降级为纯文字，不中断回合
    const imagePaths = mediaPaths(merged.messages);
    const loadedImages = await this.loadImages(imagePaths, patient.id, group.id);

    const turn: ActiveTurn = {
      id: merged.id,
      sessionId: record.sessionId,
      patient,
      group,
      messages: merged.messages,
      speaker: merged.speaker,
      source: merged.source,
      startedAt: this.now(),
      replied: false,
      skipped: false,
      closed: false,
      revision,
      imageCount: loadedImages.images.length,
      imageFailed: loadedImages.failed,
      imageMediaPaths: loadedImages.paths,
      imageKinds: [],
      mealLogIds: [],
    };
    this.activeBySession.set(turn.sessionId, turn);
    this.activeByPatient.set(patient.id, turn);
    const activity = this.draftActivity.get(group.roomId);
    if (activity) {
      this.draftActivity.set(group.roomId, { state: 'generating', since: activity.since });
    }
    this.service.store.bumpStat('turns');

    const prompt = buildTurnPrompt(merged, this.settings, {
      revisionInstruction: revision?.instruction,
      groupContext: this.groupContext.get(patient.id),
      currentVersion: revision?.currentVersion,
      proactive: merged.proactive ? { reason: `计划到期：${merged.proactive.title}` } : undefined,
      memoryLines: this.memory?.available() ? this.memory.render(patient.id) : undefined,
      // #167 / #212：慢病档案 + 身高体重 + 年龄性别 + 最近饮食，每轮确定性注入（不依赖模型主动查）
      factsLines: buildPatientFacts({
        displayName: patient.displayName,
        tags: patient.tags,
        birthYear: patient.birthYear,
        sex: patient.sex,
        chronic: this.service.getChronicProfile(patient.id),
        recentMeals: this.service.store
          .listMealLogs(patient.id)
          .sort((a, b) => b.createdAt - a.createdAt),
      }),
      // 话术只作语气参考：按本轮话题挑少数几条，不相关就不注入
      scriptLines: this.scriptHintLines(merged),
      imageCount: loadedImages.images.length,
    });

    let outcome: 'idle' | 'timeout' | 'error' = 'idle';
    try {
      await this.sessions.prompt(
        turn.sessionId,
        loadedImages.images.length > 0
          ? [{ type: 'text', text: prompt }, ...loadedImages.images]
          : prompt,
      );
      outcome = await this.sessions.waitIdle(turn.sessionId, this.turnTimeoutMs);
    } catch (error) {
      outcome = 'error';
      this.service.store.bumpStat('errors');
      this.log(`Agent 回合失败：${error instanceof Error ? error.message : String(error)}`);
    }

    turn.closed = true;
    this.activeBySession.delete(turn.sessionId);
    this.activeByPatient.delete(patient.id);

    if (!turn.replied && !turn.skipped) {
      if (outcome === 'timeout') this.service.store.bumpStat('timeouts');
      if (revision) {
        await this.notify(
          `改稿没有完成（${outcome === 'timeout' ? '超时' : '模型报错'}），仍保留第 ${revision.currentVersion} 版，请重试。`,
        );
        this.emit('draft.revision.failed', {
          draftId: revision.draftId,
          patientId: patient.id,
          reason: outcome,
        });
      } else if (turn.source === 'proactive') {
        // 主动计划不套模板：模板正文是「已收到您的消息」，对主动关怀不合适
        this.log(`主动回合未产出工具调用（${outcome}）patient=${patient.id}`);
        this.emit('patient.proactive.failed', {
          patientId: patient.id,
          planId: merged.proactive?.planId,
          reason: outcome,
        });
      } else {
        this.log(`回合未产出工具调用（${outcome}），使用模板草稿 patient=${patient.id}`);
        await this.fallback(merged, turn, group);
      }
    }

    // 回合结束：产出了草稿就等它推到顾问侧再退场；没草稿（跳过 / 主动计划）立刻收掉占位
    if (turn.draftId) {
      const current = this.draftActivity.get(group.roomId);
      if (current) this.draftActivity.set(group.roomId, { ...current, draftId: turn.draftId });
    } else {
      this.draftActivity.delete(group.roomId);
    }

    await this.drainQueue(patient, group);
    return turn;
  }

  /** #55：读取本轮图片；失败只记数量，不把路径写进日志与事件 */
  private async loadImages(
    paths: string[],
    patientId: string,
    groupId: string,
  ): Promise<LoadedImages> {
    if (paths.length === 0) return { images: [], paths: [], failed: 0, skipped: 0 };
    const loaded = await loadTurnImages(paths, {
      maxBytes: this.imageMaxBytes,
      maxPerTurn: this.imageMaxPerTurn,
    });
    if (loaded.failed > 0 || loaded.skipped > 0) {
      this.log(`图片加载降级 失败=${loaded.failed} 超限=${loaded.skipped}`);
      this.emit('patient.image.skipped', {
        patientId,
        groupId,
        failed: loaded.failed,
        skipped: loaded.skipped,
      });
    }
    return loaded;
  }

  /** #55：草稿与卡片上的图片类型；未分类时用 image */
  private draftMediaKinds(turn: ActiveTurn): string[] {
    if (!turn.imageCount || turn.imageCount <= 0) return [];
    const kinds = (turn.imageKinds ?? []).filter((kind) => kind !== '');
    return kinds.length > 0 ? kinds : ['image'];
  }

  /**
   * #55：图片回合的风险下限。
   * 只有「已写入饮食记录且没有报告/药品类图片」的餐食回合沿用模型判定；
   * 其余图片回合（未识别、报告、药品、其他）至少 medium，避免低风险误发。
   */
  private imageRiskFloor(turn: ActiveTurn, risk: RiskLevel): RiskLevel {
    if (!turn.imageCount || turn.imageCount <= 0) return risk;
    const kinds = turn.imageKinds ?? [];
    const needsAdvisor = kinds.some((kind) => kind === 'report' || kind === 'medicine');
    const mealLogged = (turn.mealLogIds?.length ?? 0) > 0;
    if (mealLogged && !needsAdvisor) return risk;
    return risk === 'high' ? 'high' : 'medium';
  }

  private async drainQueue(patient: Patient, group: ManagedGroup): Promise<void> {
    const queued = this.queuedMessages.get(patient.id);
    if (!queued || queued.length === 0) return;
    this.queuedMessages.delete(patient.id);
    const last = queued[queued.length - 1];
    const speaker = this.service.resolveSpeaker(group, last.from);
    const merged: MergedInbound = {
      id: `batch_${++this.turnSeq}`,
      roomId: group.roomId,
      groupId: group.id,
      groupName: group.name,
      patientId: patient.id,
      advisorId: group.advisorId ?? this.settings.advisorId,
      messages: queued,
      speaker,
      source: 'inbound',
      mergedAt: this.now(),
      lastMessageAt: last.msgtime,
    };
    await this.executeTurn(merged);
  }

  /** 模板降级：模型超时 / 报错 / 没调工具 */
  private async fallback(
    merged: MergedInbound,
    turn: ActiveTurn | undefined,
    group: ManagedGroup,
  ): Promise<void> {
    const patient = this.service.store.getPatient(merged.patientId);
    if (!patient) return;
    const summary = summarizeMessages(merged.messages) || '（无文字内容）';
    // #55：图片识别失败 / 超时时用专门的降级正文，风险至少 medium
    const hasImage = merged.messages.some((message) => message.msgtype === 'image');
    const dm = group.kind === 'dm' || merged.messages.some((message) => message.channel === 'dm');
    try {
      const result = await this.bridge.enqueueDraft({
        advisorId: group.advisorId ?? this.settings.advisorId,
        groupRoomId: group.roomId,
        groupName: group.name,
        patientId: patient.id,
        customerId: merged.speaker.id,
        customerName: patient.displayName,
        lastInboundAt: merged.lastMessageAt,
        inboundMessageIds: messageIds(merged.messages),
        mediaIds: mediaPaths(merged.messages),
        videoPath: videoPath(merged.messages),
        ...(dm ? { channel: 'dm' as const, dmCustomerId: merged.speaker.id } : {}),
        mediaKinds: hasImage ? ['image'] : [],
        inboundSummary: dm ? `（单聊）${summary}` : summary,
        body: hasImage
          ? imageFallbackBody(patient.displayName)
          : fallbackBody(this.settings, patient.displayName),
        riskLevel: hasImage ? 'medium' : 'low',
        source: merged.source,
        fallback: true,
        citedMemoryIds: [],
        citedKnowledgeIds: [],
      });
      if (turn) {
        turn.replied = true;
        turn.draftId = result.draftId;
        turn.draftVersion = result.version;
      }
      this.service.store.bumpStat('fallbacks');
      this.emit('draft.created', {
        draftId: result.draftId,
        patientId: patient.id,
        groupId: group.id,
        advisorId: group.advisorId ?? this.settings.advisorId,
        source: merged.source,
        fallback: true,
        riskLevel: hasImage ? 'medium' : 'low',
      });
      this.log(`已降级为模板草稿 ${result.draftId}（patient=${patient.id}）`);
    } catch (error) {
      this.log(`模板草稿入队失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ---------- 沙盒回合（#40） ----------

  /**
   * 体验中心的一轮：真 Agent / 真工具，草稿交给控制台沙盒。
   * 不计入患者域统计，不进入 C2 队列，也不触发 SSE 的正式草稿事件。
   */
  async runSandboxTurn(input: SandboxTurnInput): Promise<void> {
    const sink = this.sandboxSink?.();
    if (!sink) throw new Error('SANDBOX_SINK_UNAVAILABLE');

    const at = this.now();
    const patient: Patient = {
      id: input.patient.id,
      tenantId: input.patient.tenantId,
      displayName: input.patient.displayName,
      externalUserId: input.patient.externalUserId,
      tags: [],
      consent: 'unknown',
      status: 'serving',
      demo: false,
      accompaniedSince: at,
      createdAt: at,
      updatedAt: at,
    };
    const group: ManagedGroup = {
      id: input.group.id,
      tenantId: input.patient.tenantId,
      roomId: input.group.roomId,
      name: input.group.name,
      nameSource: 'config',
      status: 'serving',
      advisorId: this.settings.advisorId,
      memberCount: 1,
      externalMemberCount: 1,
      lastActiveAt: at,
      demo: false,
      createdAt: at,
      updatedAt: at,
    };
    const speaker: Speaker = {
      id: input.patient.externalUserId,
      displayName: input.patient.displayName,
      role: 'self',
      isExternal: true,
    };
    const hasImages = input.mediaPaths.length > 0;
    const message: InboundMessage = {
      msgid: `msg_sbx_${at}_${++this.turnSeq}`,
      roomId: group.roomId,
      from: speaker.id,
      text: input.text,
      msgtime: input.at,
      ...(hasImages ? { msgtype: 'image' as const, mediaPath: input.mediaPaths[0] } : {}),
    };
    const merged: MergedInbound = {
      id: `sandbox_${++this.turnSeq}`,
      roomId: group.roomId,
      groupId: group.id,
      groupName: group.name,
      patientId: patient.id,
      advisorId: this.settings.advisorId,
      messages: [message],
      speaker,
      source: 'inbound',
      mergedAt: at,
      lastMessageAt: input.at,
    };

    const loadedImages = await this.loadImages(input.mediaPaths, patient.id, group.id);

    const turn: ActiveTurn = {
      id: merged.id,
      sessionId: input.sessionId,
      patient,
      group,
      messages: merged.messages,
      speaker,
      source: 'inbound',
      startedAt: at,
      replied: false,
      skipped: false,
      closed: false,
      sandbox: sink,
      imageCount: loadedImages.images.length,
      imageFailed: loadedImages.failed,
      imageMediaPaths: loadedImages.paths,
      imageKinds: [],
      mealLogIds: [],
    };
    this.activeBySession.set(turn.sessionId, turn);
    this.activeByPatient.set(patient.id, turn);

    let outcome: 'idle' | 'timeout' | 'error' = 'idle';
    try {
      const prompt = buildTurnPrompt(merged, this.settings, {
        imageCount: loadedImages.images.length,
      });
      await this.sessions.prompt(
        turn.sessionId,
        loadedImages.images.length > 0
          ? [{ type: 'text', text: prompt }, ...loadedImages.images]
          : prompt,
      );
      outcome = await this.sessions.waitIdle(turn.sessionId, this.turnTimeoutMs);
    } catch (error) {
      outcome = 'error';
      this.log(`沙盒回合失败：${error instanceof Error ? error.message : String(error)}`);
    }

    turn.closed = true;
    this.activeBySession.delete(turn.sessionId);
    this.activeByPatient.delete(patient.id);

    if (!turn.replied && !turn.skipped) {
      try {
        sink.enqueueDraft({
          sessionId: turn.sessionId,
          patientId: patient.id,
          groupId: group.id,
          groupName: group.name,
          body: hasImages
            ? imageFallbackBody(patient.displayName)
            : fallbackBody(this.settings, patient.displayName),
          inboundSummary: summarizeMessages(merged.messages) || '（无文字内容）',
          riskLevel: hasImages ? 'medium' : 'low',
          fallback: true,
          mediaKinds: hasImages ? ['image'] : [],
          advisorId: this.settings.advisorId,
          citedMemoryIds: [],
          citedKnowledgeIds: [],
        });
      } catch (error) {
        this.log(`沙盒模板草稿失败：${error instanceof Error ? error.message : String(error)}`);
      }
      this.log(`沙盒回合未产出工具调用（${outcome}），使用模板草稿`);
    }
  }

  // ---------- 工具回调 ----------

  async replyDraft(
    sessionId: string,
    input: AgentReplyDraftInput,
  ): Promise<{ draftId: string; version: number }> {
    const turn = this.requireTurn(sessionId);
    // #37：草稿产出后先过红线校验再入队；未安装 zhiban-guard 时保持原样。
    // 装了语义复核（reviewDraft）时会等模型判断，让「合规提醒」不再抬高风险。
    const reviewInput = {
      body: input.body,
      riskLevel: input.riskLevel,
      patientId: turn.patient.id,
      groupId: turn.group.id,
      sessionId,
      source: turn.source,
      inboundText:
        turn.messages.length > 0
          ? turn.messages
              .map((message) => message.text)
              .join('\n')
              .slice(0, 4000)
          : turn.revision
            ? this.lastInboundText.get(turn.patient.id)
            : undefined,
    } satisfies DraftReviewInput;
    const review = this.guard
      ? this.guard.reviewDraft
        ? await this.guard.reviewDraft(reviewInput)
        : this.guard.review(reviewInput)
      : undefined;
    // 等复核这段时间可能已经把回合拖过超时：模板草稿已经入队，这里再入一张就是重复。
    if (turn.closed) {
      this.log(`回合已收口，放弃复核后的草稿 patient=${turn.patient.id}`);
      return { draftId: '', version: 0 };
    }
    const body = review?.guideOnly && review.referralBody ? review.referralBody : input.body;
    // #55：图片回合在红线结果之上再套一层风险下限
    const reviewedRisk = review?.riskLevel ?? input.riskLevel;
    const riskLevel = this.imageRiskFloor(turn, reviewedRisk);
    if (riskLevel !== reviewedRisk) {
      this.log(`图片回合风险等级提升 ${reviewedRisk}→${riskLevel} patient=${turn.patient.id}`);
    }
    if (review && review.hits.length > 0) {
      this.log(
        `草稿命中风险规则 ${review.hits.join(',')} patient=${turn.patient.id} ` +
          `risk=${riskLevel} guideOnly=${review.guideOnly}`,
      );
    }
    if (turn.sandbox) {
      const result = turn.sandbox.enqueueDraft({
        sessionId: turn.sessionId,
        patientId: turn.patient.id,
        groupId: turn.group.id,
        groupName: turn.group.name,
        body,
        inboundSummary: input.inboundSummary,
        riskLevel,
        fallback: false,
        mediaKinds: this.draftMediaKinds(turn),
        advisorId: this.settings.advisorId,
        citedMemoryIds: input.citedMemoryIds,
        citedKnowledgeIds: input.citedKnowledgeIds,
      });
      turn.replied = true;
      return result;
    }
    const revision = turn.revision;
    if (revision) {
      const result = await this.bridge.reviseDraft(revision.draftId, {
        body,
        inboundSummary: input.inboundSummary,
        riskLevel,
        ruleIds: review?.hits ?? [],
        ruleNames: review?.hitNames ?? [],
        instruction: revision.instruction,
        citedMemoryIds: input.citedMemoryIds,
        citedKnowledgeIds: input.citedKnowledgeIds,
      });
      turn.replied = true;
      turn.draftId = result.draftId;
      turn.draftVersion = result.version;
      this.localStats.revisions += 1;
      this.service.store.bumpStat('replies');
      this.emit('draft.revised', {
        draftId: result.draftId,
        patientId: turn.patient.id,
        groupId: turn.group.id,
        version: result.version,
        instruction: revision.instruction,
      });
      this.afterGuard(review, turn, result.draftId);
      this.log(`改稿完成 ${result.draftId} → 第 ${result.version} 版`);
      return result;
    }

    const group = turn.group;
    const dm = group.kind === 'dm' || turn.messages.some((message) => message.channel === 'dm');
    const result = await this.bridge.enqueueDraft({
      advisorId: group.advisorId ?? this.settings.advisorId,
      groupRoomId: group.roomId,
      groupName: group.name,
      patientId: turn.patient.id,
      customerId: turn.speaker.id,
      customerName: turn.patient.displayName,
      lastInboundAt: turn.messages.at(-1)?.msgtime,
      inboundMessageIds: messageIds(turn.messages),
      mediaIds: mediaPaths(turn.messages),
      videoPath: videoPath(turn.messages),
      ...(dm ? { channel: 'dm' as const, dmCustomerId: turn.speaker.id } : {}),
      mediaKinds: this.draftMediaKinds(turn),
      inboundSummary: dm ? `（单聊）${input.inboundSummary}` : input.inboundSummary,
      body,
      riskLevel,
      ruleIds: review?.hits ?? [],
      ruleNames: review?.hitNames ?? [],
      source: turn.source,
      fallback: false,
      citedMemoryIds: input.citedMemoryIds,
      citedKnowledgeIds: input.citedKnowledgeIds,
    });
    turn.replied = true;
    turn.draftId = result.draftId;
    turn.draftVersion = result.version;
    this.service.store.bumpStat('replies');
    this.emit('draft.created', {
      draftId: result.draftId,
      patientId: turn.patient.id,
      groupId: group.id,
      advisorId: group.advisorId ?? this.settings.advisorId,
      source: turn.source,
      fallback: false,
      riskLevel,
    });
    this.afterGuard(review, turn, result.draftId);
    return result;
  }

  /** #37：命中规则后通知顾问；只带规则名与等级，不带正文。 */
  private afterGuard(review: DraftReviewResult | undefined, turn: ActiveTurn, draftId: string): void {
    if (!review || review.hits.length === 0) return;
    if (review.alertId) this.guard?.linkDraft?.(review.alertId, draftId);
    this.emit('draft.guard.hit', {
      draftId,
      patientId: turn.patient.id,
      groupId: turn.group.id,
      ruleIds: review.hits,
      ruleNames: review.hitNames,
      riskLevel: review.riskLevel,
      guideOnly: review.guideOnly,
      escalated: review.escalate,
    });
    // 事件与告警每次都记；1:1 提醒按草稿去重，改稿逐版命中时不连续轰炸顾问
    if (!this.guardThrottle.allow(draftId, this.now())) return;

    const suffix = review.guideOnly ? '；正文已改为就医引导版' : '';
    void this.notify(
      `【风险草稿】命中「${review.hitNames.join('、')}」，` +
        `风险等级 ${riskLabel(review.riskLevel)}${suffix}。请重点审核，打开企微侧边栏处理。`,
    ).then((delivered) => {
      // 发送失败时释放去重窗口：下次命中还要提醒，
      // 不能让一次机器人掉线把这份草稿的提醒吞掉 30 分钟。
      if (!delivered) this.guardThrottle.release(draftId);
    });
  }

  async replySkip(sessionId: string, _input: AgentReplySkipInput): Promise<{ skipped: true }> {
    const turn = this.requireTurn(sessionId);
    if (turn.replied) throw new Error('ALREADY_REPLIED');
    turn.skipped = true;
    if (turn.sandbox) return { skipped: true };
    this.service.store.bumpStat('skips');
    this.emit('patient.reply.skipped', {
      patientId: turn.patient.id,
      groupId: turn.group.id,
      reason: _input.reason,
    });
    return { skipped: true };
  }

  // ---------- 图片工具（#55） ----------

  /** 模型提交图片类型；只记枚举与置信度，不落图片内容 */
  imageClassify(
    sessionId: string,
    input: ImageClassifyInput,
  ): { kind: ImageClassifyInput['kind']; accepted: true } {
    const turn = this.activeImageTurn(sessionId);
    turn.imageKinds = [...(turn.imageKinds ?? []), input.kind];
    this.emit('patient.image.classified', {
      patientId: turn.patient.id,
      groupId: turn.group.id,
      kind: input.kind,
      confidence: input.confidence,
      sandbox: turn.sandbox !== undefined,
    });
    return { kind: input.kind, accepted: true };
  }

  /** 餐食图片写入饮食记录；一轮只允许一条，避免模型重试产生重复记录 */
  mealLogWrite(
    sessionId: string,
    input: MealLogInput,
  ): { mealLogId: string; confidence: number; needsConfirmation: boolean } {
    const turn = this.activeImageTurn(sessionId);
    if ((turn.mealLogIds?.length ?? 0) > 0) throw new Error('ALREADY_LOGGED');
    const firstImage = turn.messages.find((message) => message.msgtype === 'image');
    // MM-03：这一轮的图可能来自视频关键帧；记录上标明来源与视频原件
    const videoMessage = turn.messages.find(
      (message) => message.msgtype === 'video' && message.videoPath !== undefined,
    );
    // 同一轮的多张图通常是一顿饭的多角度 / 多品类（如主食 + 饮品），全部挂到同一条记录上；
    // 优先用实际读入的路径（顺序稳定、排除读图失败的），旧路径只取首张。
    const mediaPaths = [
      ...new Set(
        turn.imageMediaPaths?.length
          ? turn.imageMediaPaths
          : firstImage?.mediaPath
            ? [firstImage.mediaPath]
            : [],
      ),
    ];
    const record: MealLogRecord = {
      id: this.service.store.nextId('meal'),
      tenantId: turn.patient.tenantId,
      patientId: turn.patient.id,
      groupId: turn.group.id,
      channel: turn.messages.some((message) => message.channel === 'dm') ? 'dm' : 'group',
      ...(firstImage ?? videoMessage ? { messageId: (firstImage ?? videoMessage)!.msgid } : {}),
      ...(mediaPaths[0] ? { mediaPath: mediaPaths[0] } : {}),
      ...(mediaPaths.length > 1 ? { mediaPaths } : {}),
      ...(videoMessage
        ? { mediaKind: 'video' as const, ...(videoMessage.videoPath ? { videoPath: videoMessage.videoPath } : {}) }
        : {}),
      mealType: input.mealType,
      foods: input.foods,
      ...(input.notes ? { notes: input.notes } : {}),
      confidence: input.confidence,
      sandbox: turn.sandbox !== undefined,
      createdAt: this.now(),
    };
    this.service.store.saveMealLog(record);
    turn.mealLogIds = [...(turn.mealLogIds ?? []), record.id];
    this.emit('patient.meal.logged', {
      patientId: turn.patient.id,
      groupId: turn.group.id,
      mealLogId: record.id,
      mealType: record.mealType,
      confidence: record.confidence,
      sandbox: record.sandbox,
    });
    return {
      mealLogId: record.id,
      confidence: record.confidence,
      needsConfirmation: record.confidence < MEAL_CONFIDENCE_ASK,
    };
  }

  // ---------- 慢病管理（对话提取） ----------

  /**
   * 模型把客户原话里的体征写入慢病档案。
   * 沙盒回合不落真实档案；写入来源固定为 agent，控制台据此展示「对话提取」。
   */
  chronicRecordWrite(
    sessionId: string,
    input: ChronicRecordInput,
  ): {
    savedMeasurements: number;
    savedConditions: number;
    savedNotes: boolean;
    savedMedications: number;
    sandbox: boolean;
  } {
    const turn = this.activeBySession.get(sessionId);
    if (!turn) throw new Error('NO_ACTIVE_TURN');
    if (turn.closed) throw new Error('TURN_CLOSED');
    if (turn.sandbox) {
      return {
        savedMeasurements: 0,
        savedConditions: 0,
        savedNotes: false,
        savedMedications: 0,
        sandbox: true,
      };
    }

    const profile: ChronicProfile = this.service.recordChronicFromConversation(
      turn.patient.id,
      input,
      { name: 'Agent', source: 'agent' },
    );
    this.emit('patient.chronic.recorded', {
      patientId: turn.patient.id,
      groupId: turn.group.id,
      measurementCount: input.measurements?.length ?? 0,
      conditionCount: input.conditions?.length ?? 0,
      medicationCount: input.medications?.length ?? 0,
      totalMeasurements: profile.measurements.length,
      sandbox: false,
    });
    return {
      savedMeasurements: input.measurements?.length ?? 0,
      savedConditions: input.conditions?.length ?? 0,
      savedNotes: input.notes !== undefined,
      savedMedications: input.medications?.length ?? 0,
      sandbox: false,
    };
  }

  private activeImageTurn(sessionId: string): ActiveTurn {
    const turn = this.activeBySession.get(sessionId);
    if (!turn) throw new Error('NO_ACTIVE_TURN');
    if (turn.closed) throw new Error('TURN_CLOSED');
    if (turn.replied) throw new Error('ALREADY_REPLIED');
    if (!turn.imageCount) throw new Error('NO_IMAGE_IN_TURN');
    return turn;
  }

  private requireTurn(sessionId: string): ActiveTurn {
    const turn = this.activeBySession.get(sessionId);
    if (!turn) {
      const closed = [...this.activeByPatient.values()].find((t) => t.sessionId === sessionId && t.closed);
      if (closed) throw new Error('TURN_CLOSED');
      throw new Error('NO_ACTIVE_TURN');
    }
    if (turn.closed) throw new Error('TURN_CLOSED');
    if (turn.replied) throw new Error('ALREADY_REPLIED');
    if (turn.skipped) throw new Error('ALREADY_SKIPPED');
    return turn;
  }

  // ---------- 核验回写 ----------

  async handleDraftVerified(draftId: string, outcome: VerifyOutcome): Promise<void> {
    const draft = this.bridge.getDraft(draftId);
    if (!draft) return;
    const patient = this.service.store.findPatientByExternalId(draft.customerId);
    if (!patient) return;

    try {
      const session = await this.sessions.ensure(patient);
      await this.sessions.injectContext(
        session.sessionId,
        `[系统通知] 草稿 ${draftId}（第 ${draft.version ?? 1} 版）${VERIFY_TEXT[outcome]}`,
      );
      this.emit('patient.verification.injected', {
        draftId,
        patientId: patient.id,
        outcome,
      });
    } catch (error) {
      this.log(`核验结果回写失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ---------- 顾问改稿 ----------

  /** 顾问在机器人 1:1 里发的文字；有活动草稿则作为改稿指令 */
  async handleAdvisorText(advisorUserId: string, text: string): Promise<boolean> {
    const advisor =
      this.service.store.getAdvisor(advisorUserId) ??
      this.service.store.getAdvisorByWecomUserId(advisorUserId);
    if (!advisor) return false;

    const draft = this.bridge.getActiveDraft(advisor.id);
    if (!draft) {
      await this.notify(
        '用法：收到草稿后直接回复一句话，我就按你的要求改。例如「语气再温和一点，加上明天记得复诊」。',
      );
      return true;
    }
    const patient = this.service.store.findPatientByExternalId(draft.customerId);
    const group = this.service.store.getGroupByRoomId(draft.groupRoomId);
    if (!patient || !group) {
      await this.notify('这条草稿对应的患者或群已不存在，请手动处理。');
      return true;
    }
    if (this.activeByPatient.has(patient.id)) {
      await this.notify('上一轮还在生成，请稍后再发一次改稿指令。');
      return true;
    }

    this.bridge.requestRevision(draft.id, text);
    await this.notify(`收到，正在按你的要求改第 ${(draft.version ?? 1) + 1} 版…`);

    const advisorSpeaker: Speaker = {
      id: advisor.wecomUserId,
      displayName: advisor.name,
      role: 'advisor',
      isExternal: false,
    };
    const merged: MergedInbound = {
      id: `revision_${++this.turnSeq}`,
      roomId: group.roomId,
      groupId: group.id,
      groupName: group.name,
      patientId: patient.id,
      advisorId: advisor.id,
      messages: [],
      speaker: advisorSpeaker,
      source: 'inbound',
      mergedAt: this.now(),
      lastMessageAt: this.now(),
    };
    this.emit('draft.revision.requested', {
      draftId: draft.id,
      patientId: patient.id,
      version: draft.version ?? 1,
    });
    await this.executeTurn(merged, {
      draftId: draft.id,
      instruction: text,
      currentVersion: draft.version ?? 1,
    });
    return true;
  }

  // ---------- 工具 ----------

  private async notify(text: string): Promise<boolean> {
    try {
      await this.bridge.notifyAdvisor(text);
      return true;
    } catch (error) {
      this.log(`回执失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private log(line: string): void {
    this.logger?.(line);
  }
}
