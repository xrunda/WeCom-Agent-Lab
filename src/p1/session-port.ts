/**
 * 患者会话端口与 C2 桥接端口。
 *
 * 这两个接口把 zhiban-patient 和 DSH / zhiban-wecom 隔开：
 * - PatientSessionPort：DSH 的「一位患者 = 一条长期会话」；
 * - PatientBridge：把 Agent 草稿交给 C2 入队/改稿，并读取活动草稿。
 * 单测用假实现，真机由插件 adapter 注入。
 */
import type { CustomerGroup, Draft, RiskLevel } from '../c2/types.ts';
import type {
  AgentContentPart,
  AgentStats,
  MergedInbound,
  Patient,
  PatientSessionRecord,
} from './types.ts';

export interface PatientSessionPort {
  /** 首次服务时创建 DSH 工作区与长期会话；已有则复用 */
  ensure(patient: Patient): Promise<PatientSessionRecord>;
  /** #40：沙盒重置，丢弃旧会话并建立全新上下文；可选，未实现时由调用方降级 */
  reset?(patient: Patient): Promise<PatientSessionRecord>;
  /** 注入一条患者消息并唤醒一轮 Agent；#55 支持文本 + 图片附件 */
  prompt(sessionId: string, input: string | AgentContentPart[]): Promise<void>;
  /** 把核验结果 / 内部发言作为上下文注入，不唤醒回合 */
  injectContext(sessionId: string, text: string): Promise<void>;
  /** 等当前回合结束；超时返回 timeout，不抛错 */
  waitIdle(sessionId: string, timeoutMs: number): Promise<'idle' | 'timeout'>;
}

export interface EnqueueAgentDraftInput {
  advisorId: string;
  groupRoomId: string;
  /** 草稿上的展示群名；单聊草稿没有真实服务群时也由这里带上 */
  groupName?: string;
  patientId: string;
  customerId: string;
  customerName: string;
  lastInboundAt?: number;
  inboundMessageIds: string[];
  mediaIds: string[];
  /** MM-03：视频原件路径，详情页播放原视频 */
  videoPath?: string;
  /** 单聊触发的草稿：带外部客户 id，核验回读单聊 */
  channel?: 'group' | 'dm';
  dmCustomerId?: string;
  /** #55：图片类型，用于卡片标注与质检 */
  mediaKinds?: string[];
  inboundSummary: string;
  body: string;
  riskLevel: RiskLevel;
  /** #37：命中的风险规则 id 与名称，落到草稿供卡片展示 */
  ruleIds?: string[];
  ruleNames?: string[];
  source: 'inbound' | 'proactive';
  fallback: boolean;
  citedMemoryIds: string[];
  citedKnowledgeIds: string[];
}

export interface ReviseAgentDraftInput {
  body: string;
  inboundSummary?: string;
  riskLevel?: RiskLevel;
  /** #37：改稿后重新校验的命中规则 */
  ruleIds?: string[];
  ruleNames?: string[];
  instruction: string;
  citedMemoryIds?: string[];
  citedKnowledgeIds?: string[];
}

export interface PatientBridge {
  enqueueDraft(input: EnqueueAgentDraftInput): Promise<{ draftId: string; version: number }>;
  reviseDraft(draftId: string, input: ReviseAgentDraftInput): Promise<{ draftId: string; version: number }>;
  requestRevision(draftId: string, instruction: string): void;
  getActiveDraft(advisorId: string): Draft | undefined;
  getDraft(draftId: string): Draft | undefined;
  /** 已核验/改后发送的正文，用于避免内部发言重复注入 */
  listVerifiedBodies(externalUserId: string): string[];
  notifyAdvisor(text: string): Promise<void>;
  /** C2 群绑定，供患者插件确保群存在（可选） */
  bindGroup?(group: CustomerGroup): void;
}

export interface PatientRuntimeDeps {
  bridge: PatientBridge;
  sessions: PatientSessionPort;
  /** 发到 DSH 事件总线 */
  emit: (type: string, data: unknown) => void;
  logger?: (line: string) => void;
  mergeWindowMs?: number;
  mergeMaxWaitMs?: number;
  turnTimeoutMs?: number;
  now?: () => number;
  schedule?: (fn: () => void, delayMs: number) => unknown;
  cancelSchedule?: (handle: unknown) => void;
}

export interface RuntimeStats extends AgentStats {
  mergedBatches: number;
  contextMessages: number;
  revisions: number;
  duplicatesSkipped: number;
  /** #36 */
  proactiveDrafts: number;
  proactiveSkipped: number;
  proactiveDeferred: number;
}

export type { MergedInbound };
