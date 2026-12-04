/**
 * zhiban-wecom 插件运行时（#32 / #65）。
 *
 * 负责把 C2 的四个同步/异步组件接起来：
 *   存档轮询 → ArchiveTrigger → C2Service.enqueueDraft → SerialQueue → BotPort
 * 以及把领域事件发到 DSH 事件总线、把 seq / 最后运行时刻持久化。
 *
 * 日志只打元数据，不打消息正文。
 */
import type { ArchiveTrigger } from '../../src/c2/trigger.ts';
import type { ComposeFn } from '../../src/c2/trigger.ts';
import type { C2Service } from '../../src/c2/service.ts';
import { tailId } from '../../src/c2/redact.ts';
import type { BotPort, Clock } from '../../src/c2/ports.ts';
import type { AckAction, Alert, ArchivedInbound, Draft, VerifyOutcome } from '../../src/c2/types.ts';
import type { PromiseService } from '../../src/c2/promise-service.ts';
import type { PatrolService } from './patrol-service.ts';
import type { WeComArchiveAdapter } from '../../src/c2/adapters/wecom-archive.ts';
import { isExternalCustomerId } from '../../src/c2/adapters/wecom-archive.ts';
import type { ArchivedDmMessage } from '../../src/c2/adapters/wecom-archive.ts';
import { dmConvKey, groupConvKey } from '../../src/p1/sidebar.ts';
import type { SidebarSink } from '../../src/p1/sidebar.ts';
import type {
  ConsentStatus,
  InboundMessage as PatientInboundMessage,
  RouteDecision,
} from '../../src/p1/types.ts';
import type { WecomPluginConfig } from './config.ts';
import type { DomainStore } from './domain.ts';
import type { GroupInfoClient, RoomInfo } from './group-info.ts';
import type { RoomAgreeClient } from './room-agree.ts';

/**
 * #159 单聊摄取的回看窗口：每轮都拉最近 24h 的存档单聊，
 * 靠待回复索引的 msgid 幂等去重。回看窗口大于轮询间隔即可。
 */
const DM_INGEST_LOOKBACK_MS = 24 * 60 * 60_000;

/** #160 待回复索引增量同步的重叠窗口：归档回放可能晚于轮询到达 */
const SIDEBAR_SYNC_OVERLAP_MS = 5 * 60_000;

/** 存档时间与服务器时钟可能差几秒；判定「草稿推送后顾问才回复」时留容差 */
const AUTO_ACK_GRACE_MS = 5_000;

/**
 * #33/#34/#63/#56：由 zhiban-patient 提供的可选能力。
 * wecom 只负责把存档消息转交过去，不依赖患者域实现。
 */
export interface PatientSink {
  observeRooms(
    rooms: Array<{
      roomId: string;
      members: Array<{
        id: string;
        isExternal: boolean;
        lastActiveAt: number;
        /** 客户联系 API 拿到的群昵称；拿不到时缺省，由患者域回退 id 尾号 */
        displayName?: string;
      }>;
      /**
       * 企微里当前的群名；拿不到时缺省。患者域按「非手工命名才覆盖」的规则同步。
       */
      groupName?: string;
      /**
       * 整群 userid → 昵称映射。本轮没发言、但已经在患者域里的成员
       * 也能据此更新名称与回填患者；拿不到昵称时缺省。
       */
      memberNames?: Record<string, string>;
      /**
       * externalUserid → 会话存档同意状态。来自企微 check_room_agree；
       * 查询失败或未配置凭据时缺省，患者域保持原状态。
       */
      memberConsent?: Record<string, ConsentStatus>;
    }>,
  ): void;
  routeInbound(message: PatientInboundMessage): { handled: boolean; decision: RouteDecision };
  /** 单聊入口：按外部成员找患者的主服务群；找不到或群未在服务时返回 undefined */
  patientGroupByExternal?(externalUserId: string):
    | { patientId: string; groupId: string; roomId: string; displayName: string }
    | undefined;
  handleDraftVerified(draftId: string, outcome: VerifyOutcome): Promise<void>;
  handleAdvisorText(advisorUserId: string, text: string): Promise<boolean>;
}

/** 员工在服务群里的发言：交给 zhiban-guard 做红线质检（不落正文） */
export interface StaffQualityMessage {
  msgid: string;
  /** 发言人企微 userid；P1 里即顾问 id */
  from: string;
  roomId: string;
  groupName?: string;
  text: string;
  msgtime: number;
}

export interface WecomRuntimeDeps {
  store: DomainStore;
  service: C2Service;
  archive: WeComArchiveAdapter;
  trigger: ArchiveTrigger;
  /** 顾问 1:1 会话；用于发送「已记录 / 校验结果」回执 */
  bot: BotPort;
  config: WecomPluginConfig;
  clock: Clock;
  /** 发到 DSH 事件总线：ctx.emit(type, data) */
  emit: (type: string, data: unknown) => void;
  logger?: (line: string) => void;
  /**
   * 员工（顾问 / 客服）在服务群里的发言质检。
   * 只把原文交给质检方做关键词匹配；本运行时日志不会打正文。
   */
  staffQuality?: (message: StaffQualityMessage) => void;
  /**
   * #146：顾问侧边栏的待回复索引。
   * 用 getter 而不是实例：插件装载顺序不同，zhiban-sidebar 可能晚于本插件就绪。
   * 未安装时静默跳过，不影响草稿链路。
   */
  sidebar?: () => SidebarSink | undefined;
  /**
   * #159：每轮轮询前从患者域对齐存档白名单。控制台切状态会实时同步，
   * 但沙盒预置 / 企微域离线期间的状态变更不走那条路径——由轮询兜底，
   * 避免界面显示「服务中」而存档不拉取。
   */
  reconcileServiceGroups?: () => void;
  /** 患者域（可选）：存在时由它接管服务群消息 */
  patient?: PatientSink;
  /** 群名与群昵称查询（可选）：未配置凭据或查询失败时静默保留原值 */
  groupInfo?: Pick<GroupInfoClient, 'memberNames' | 'roomInfo'>;
  /** 会话存档同意状态（可选）：查询失败时静默保留原状态 */
  roomAgree?: Pick<RoomAgreeClient, 'roomConsent'>;
  /** #106：客户群自动发现；未配置客户联系凭据时缺省 */
  discovery?: {
    scanOnce(): Promise<unknown>;
    intervalMs: number;
  };
  /** #160：承诺到期提醒；缺省时跳过 */
  promises?: PromiseService;
  /** #161：每日巡检；缺省时跳过 */
  patrol?: PatrolService;
}

export interface StartOptions {
  /** 检测到的停机时长；undefined 表示没有超过阈值 */
  downtimeGapMs?: number;
}

/** 默认模板草稿；P1-R-04 会替换为 Agent 生成 */
export function makeTemplateCompose(
  config: WecomPluginConfig,
): ComposeFn {
  return ({ group, message }) => {
    const customerName = tailId(message.from);
    const body = config.composeTemplate
      ? config.composeTemplate
          .replaceAll('{customerName}', customerName)
          .replaceAll('{groupName}', group.name)
          .replaceAll('{advisorName}', config.advisorName)
      : `您好，已收到您的消息。${config.advisorName}稍后为您详细解答，如有紧急情况请直接来电。`;
    return {
      body,
      inboundSummary: summarizeText(message.text),
      customerName,
      riskLevel: 'low',
    };
  };
}

function summarizeText(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= 40 ? flat : `${flat.slice(0, 40)}…`;
}

export class WecomRuntime {
  private readonly store: DomainStore;
  private readonly service: C2Service;
  private readonly archive: WeComArchiveAdapter;
  private readonly trigger: ArchiveTrigger;
  private readonly bot: BotPort;
  private readonly config: WecomPluginConfig;
  private readonly clock: Clock;
  private readonly emit: (type: string, data: unknown) => void;
  private readonly logger?: (line: string) => void;
  private readonly staffQuality?: (message: StaffQualityMessage) => void;
  private readonly sidebar?: () => SidebarSink | undefined;
  private readonly reconcileServiceGroups?: () => void;
  private readonly patient?: PatientSink;
  private readonly groupInfo?: Pick<GroupInfoClient, 'memberNames' | 'roomInfo'>;
  private readonly roomAgree?: Pick<RoomAgreeClient, 'roomConsent'>;
  private readonly discovery?: WecomRuntimeDeps['discovery'];
  private readonly promises?: PromiseService;
  private readonly patrol?: PatrolService;

  private pollTimer?: ReturnType<typeof setInterval>;
  private tickTimer?: ReturnType<typeof setInterval>;
  private discoveryTimer?: ReturnType<typeof setInterval>;
  private running = false;
  private polling = false;
  private ticking = false;
  private lastRunPersistAt = 0;
  /**
   * #160：待回复索引上次同步到哪个时刻。undefined 表示本进程还没同步过，
   * 第一次同步按 sidebarBackfillHours 回看补建；之后每轮只扫增量。
   */
  private sidebarSyncedAt?: number;
  /** 单聊已路由进患者回合的消息时间水位；避免每轮 24h 回看重复起回合 */
  private dmRoutedAt?: number;
  /**
   * #226：长连接断开期间为 true，避免每次重连失败都重复发告警；
   * botAlertId 是这次断线告警在控制台里的 id，恢复后据此自动关闭。
   */
  private botDown = false;
  private botAlertId?: string;

  constructor(deps: WecomRuntimeDeps) {
    this.store = deps.store;
    this.service = deps.service;
    this.archive = deps.archive;
    this.trigger = deps.trigger;
    this.bot = deps.bot;
    this.config = deps.config;
    this.clock = deps.clock;
    this.emit = deps.emit;
    this.logger = deps.logger;
    this.staffQuality = deps.staffQuality;
    this.sidebar = deps.sidebar;
    this.reconcileServiceGroups = deps.reconcileServiceGroups;
    this.patient = deps.patient;
    this.groupInfo = deps.groupInfo;
    this.roomAgree = deps.roomAgree;
    this.discovery = deps.discovery;
    this.promises = deps.promises;
    this.patrol = deps.patrol;
  }

  /** 启动轮询与队列；effect 清理时调用 stop() */
  start(options: StartOptions = {}): void {
    if (this.running) return;
    this.running = true;
    const now = this.clock.now();

    if (options.downtimeGapMs !== undefined) {
      const minutes = Math.max(1, Math.round(options.downtimeGapMs / 60_000));
      const alert: Alert = {
        kind: 'DOWNTIME',
        message: `检测到停机 ${minutes} 分钟，停机期间的消息不生成草稿`,
        at: now,
      };
      this.store.emitAlert(alert);
      this.emit('alert.created', alert);
      this.store.appendAudit({
        at: now,
        actor: 'pipeline',
        action: 'downtime',
        target: 'archive',
        result: 'skipped',
        errorCode: `DOWNTIME_${minutes}m`,
      });
      this.log(`检测到停机 ${minutes} 分钟，已跳过错过的消息`);
    }

    this.persistProgress();
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.config.pollIntervalMs);
    this.tickTimer = setInterval(() => {
      void this.tickOnce();
    }, this.config.tickIntervalMs);
    this.pollTimer.unref?.();
    this.tickTimer.unref?.();
    if (this.discovery) {
      // 启动时先扫一轮，让存量客户群马上出现在待确认里；之后按间隔轮询
      void this.discovery.scanOnce();
      this.discoveryTimer = setInterval(() => {
        void this.discovery?.scanOnce();
      }, this.discovery.intervalMs);
      this.discoveryTimer.unref?.();
      this.log(`服务群自动发现已启动：每 ${this.discovery.intervalMs}ms 扫描一次客户群列表`);
    }
    this.log(
      `已启动：环境=${this.config.environment}，轮询 ${this.config.pollIntervalMs}ms，` +
        `队列 ${this.config.tickIntervalMs}ms`,
    );
  }

  /** 停止定时器并等待剩余写入落盘 */
  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.pollTimer = undefined;
    this.tickTimer = undefined;
    this.discoveryTimer = undefined;
    this.persistProgress(true);
    await this.store.flush();
  }

  /** 拉一轮存档、生成草稿、跑一次队列；测试可直接调用 */
  async pollOnce(): Promise<void> {
    if (!this.running || this.polling) return;
    this.polling = true;
    try {
      // #159：患者域的服务状态是白名单源头；每轮轮询前对齐（幂等）
      try {
        this.reconcileServiceGroups?.();
      } catch (error) {
        this.log(
          `服务群白名单对齐失败：${error instanceof Error ? error.message : 'UNKNOWN'}`,
        );
      }
      const result = await this.trigger.pollWithContext();
      this.patient?.observeRooms(await this.enrichRooms(result.rooms));

      // #160：每轮先按时间顺序把存档消息同步进待回复索引，再处理本轮草稿，
      // 保证「客户提问 → 顾问已回复」按真实先后落到同一条目上；
      // 重启后第一次同步回看 sidebarBackfillHours 补建停机期间漏掉的条目
      try {
        await this.syncSidebarHistory();
      } catch (error) {
        this.log(
          `待回复索引同步失败：${error instanceof Error ? error.message : 'UNKNOWN'}`,
        );
      }

      // #63：内部员工发言与外部发言按时间交错交给患者域，保证上下文顺序
      const ordered: Array<{ message: ArchivedInbound; event?: (typeof result.events)[number] }> = [
        ...result.internal.map((message) => ({ message })),
        ...result.events.map((event) => ({ message: event.message, event })),
      ].sort((a, b) => a.message.msgtime - b.message.msgtime);

      for (const { message, event } of ordered) {
        // 员工发言先进质检再走上下文：命中红线时仍保留会话上下文，
        // 不因质检拦截而丢失患者域看到的对话顺序。
        if (!event && this.staffQuality && (message.msgtype === 'text' || message.msgtype === undefined)) {
          const text = message.text ?? '';
          if (text.trim() !== '') {
            try {
              this.staffQuality({
                msgid: message.msgid,
                from: message.from,
                roomId: message.roomid,
                groupName: this.store.getGroup(message.roomid)?.name,
                text,
                msgtime: message.msgtime,
              });
            } catch (error) {
              // 质检失败不影响正常会话链路；日志只带 msgid，不带正文
              this.log(
                `员工发言质检失败 msgid=${tailId(message.msgid)}：` +
                  `${error instanceof Error ? error.message : 'UNKNOWN'}`,
              );
            }
          }
        }
        // #146：每条存档消息都进待回复索引。单聊目前被存档适配器过滤
        // （roomid 为空直接丢弃），因此这里只有群会话；单聊支持见 #146 的说明。
        try {
          this.sidebar?.()?.observe({
            msgid: message.msgid,
            convKey: groupConvKey(message.roomid),
            kind: 'group',
            roomId: message.roomid,
            senderId: message.from,
            ...(event ? { senderKind: 'external' as const } : {}),
            msgtype: message.msgtype ?? 'text',
            text: message.text,
            at: message.msgtime,
          });
        } catch (error) {
          // 索引失败不影响主链路；日志只带 msgid
          this.log(
            `待回复索引失败 msgid=${tailId(message.msgid)}：` +
              `${error instanceof Error ? error.message : 'UNKNOWN'}`,
          );
        }
        if (this.patient) {
          const routed = this.patient.routeInbound({
            msgid: message.msgid,
            roomId: message.roomid,
            from: message.from,
            text: message.text,
            msgtime: message.msgtime,
            msgtype: message.msgtype,
            mediaPath: message.mediaPath,
            ...(message.framePaths && message.framePaths.length > 0
              ? { framePaths: message.framePaths }
              : {}),
            ...(message.videoPath ? { videoPath: message.videoPath } : {}),
          });
          // 患者域接管（合并窗口 / 上下文 / 未启用）时不走模板草稿
          if (routed.handled) continue;
        }
        if (!event) {
          // 顾问已经在群里回了，草稿不该再挂着等人点「已处理」
          this.acknowledgeByStaffReply(message.roomid, message.msgtime, message.from);
          continue;
        }

        let draft: Draft;
        try {
          draft = this.service.enqueueDraft({
            advisorId: this.config.advisorId,
            groupRoomId: event.group.roomId,
            groupNameSource: 'config',
            customerId: event.message.from,
            customerName: event.draft.customerName ?? tailId(event.message.from),
            lastInboundAt: event.message.msgtime,
            inboundMessageId: event.message.msgid,
            inboundSummary: event.draft.inboundSummary ?? summarizeText(event.message.text),
            body: event.draft.body,
            riskLevel: event.draft.riskLevel,
          });
        } catch (error) {
          this.log(
            `草稿入队失败 msgid=${tailId(event.message.msgid)}：` +
              `${error instanceof Error ? error.message : 'UNKNOWN'}`,
          );
          continue;
        }
        this.emit('draft.created', {
          draftId: draft.id,
          patientId: event.message.from,
          groupId: event.group.roomId,
          advisorId: draft.advisorId,
          source: 'template',
          riskLevel: draft.riskLevel,
          status: draft.status,
        });
      }
      await this.observeDmMessages();
      this.persistProgress();
      await this.tickOnce();
    } catch (error) {
      this.log(
        `存档轮询失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.polling = false;
    }
  }

  /**
   * #160 重启后补建待回复索引：把窗口内的服务群与受服务单聊记录按时间顺序
   * 交给侧边栏。外部消息开条目、员工消息关条目，顺序对了重建结果才和群里的
   * 真实状态一致。只读存档，不生成草稿；索引按 msgid 幂等，重复补建无副作用。
   */
  /**
   * #160：把存档里的群消息与受服务单聊按时间顺序同步进待回复索引。
   *
   * 为什么每轮都做、而不是只用本轮触发结果：语音/文件等消息没有正文，
   * 触发层不会给它们生成草稿，但客户发了东西就是欠一个回应；另外顾问
   * 在存档里回复后，条目必须按真实时间关闭，而不是按本轮处理顺序。
   * 索引按 msgid 幂等，重复同步没有副作用。
   */
  private async syncSidebarHistory(): Promise<void> {
    const sink = this.sidebar?.();
    if (!sink || !this.archive.listSidebarHistory) {
      this.sidebarSyncedAt = this.clock.now();
      return;
    }

    const until = this.clock.now();
    const first = this.sidebarSyncedAt === undefined;
    // 增量同步带一段重叠：归档回放可能比轮询晚到，重叠部分靠 msgid 去重
    const since = first
      ? until - this.config.sidebarBackfillHours * 60 * 60_000
      : Math.max(0, this.sidebarSyncedAt! - SIDEBAR_SYNC_OVERLAP_MS);
    // 先记窗口：即使本次失败也不重复回看同一段历史，下一轮的重叠会补上
    this.sidebarSyncedAt = until;

    const records = await this.archive.listSidebarHistory({ since, until });
    const staffUserIds = [this.config.advisorChatId];
    let observed = 0;
    for (const record of records) {
      const external = isExternalCustomerId(record.from);
      try {
        if (record.roomId !== '') {
          sink.observe({
            msgid: record.msgid,
            convKey: groupConvKey(record.roomId),
            kind: 'group',
            roomId: record.roomId,
            senderId: record.from,
            // 只显式标记外部客户；其余交给索引按 botUserIds / 前缀区分员工与机器人
            ...(external ? { senderKind: 'external' as const } : {}),
            msgtype: record.msgtype ?? 'text',
            text: record.text,
            at: record.msgtime,
          });
          // 停机期间顾问已经回了的，补建索引时一并把草稿标记掉，不必等回读核验
          if (!external) {
            this.acknowledgeByStaffReply(record.roomId, record.msgtime, record.from);
          }
        } else {
          const fromStaff = staffUserIds.includes(record.from);
          const externalId = fromStaff ? (record.tolist?.[0] ?? '') : record.from;
          // 只覆盖顾问 ↔ 客户单聊；AI 助手/应用会话不进待回复
          if (externalId === '' || !isExternalCustomerId(externalId)) continue;
          sink.observe({
            msgid: record.msgid,
            convKey: dmConvKey(staffUserIds[0]!, externalId),
            kind: 'dm',
            senderId: record.from,
            ...(external ? { senderKind: 'external' as const } : {}),
            msgtype: record.msgtype ?? 'text',
            text: record.text,
            at: record.msgtime,
          });
          if (fromStaff) {
            this.acknowledgeDmByStaffReply(externalId, record.msgtime, record.from);
          }
        }
        observed += 1;
      } catch (error) {
        // 单条失败不影响整体同步；日志只带 msgid
        this.log(
          `待回复索引同步失败 msgid=${tailId(record.msgid)}：` +
            `${error instanceof Error ? error.message : 'UNKNOWN'}`,
        );
      }
    }
    if (first) {
      this.log(
        `待回复索引补建完成：窗口 ${this.config.sidebarBackfillHours}h，` +
          `候选 ${records.length} 条，入索引 ${observed} 条`,
      );
    }
  }

  /**
   * #159 单聊接入：顾问与客户之间的存档单聊进待回复索引。
   * 只读展示——不生成草稿、不进患者域；待回复索引按 msgid 幂等。
   * 重启后存档缓存清空，停机期间到达的单聊不回补（P1 已知限制）。
   */
  private async observeDmMessages(): Promise<void> {
    const staffUserIds = [this.config.advisorChatId];
    try {
      const until = this.clock.now();
      const dms = await this.archive.listDmMessages({
        staffUserIds,
        since: until - DM_INGEST_LOOKBACK_MS,
        until,
        includeMedia: true,
      });
      for (const message of dms) {
        const fromStaff = staffUserIds.includes(message.from);
        const externalId = fromStaff ? (message.tolist?.[0] ?? '') : message.from;
        if (externalId === '') continue;
        try {
          this.sidebar?.()?.observe({
            msgid: message.msgid,
            convKey: dmConvKey(staffUserIds[0]!, externalId),
            kind: 'dm',
            senderId: message.from,
            // 方向显式给出：classify 的 wm 前缀推断会把 wo 开头的客户误判成员工
            senderKind: fromStaff ? 'staff' : 'external',
            msgtype: message.msgtype ?? 'text',
            text: message.text,
            at: message.msgtime,
          });
        } catch (error) {
          this.log(
            `单聊待回复索引失败 msgid=${tailId(message.msgid)}：` +
              `${error instanceof Error ? error.message : 'UNKNOWN'}`,
          );
        }
        if (!fromStaff) this.routeDmToPatient(message);
        else this.acknowledgeDmByStaffReply(externalId, message.msgtime, message.from);
      }
    } catch (error) {
      this.log(`单聊索引拉取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * 单聊 → 患者回合。
   *
   * 找到该外部客户的主服务群后，把单聊消息按「群消息」投给患者域（消息带
   * channel=dm），合并窗口、Agent 回合、饮食/体征/记忆工具都复用群链路；
   * 草稿仍挂在主服务群下，但会标记 channel=dm、核验回读单聊。
   * 找不到患者或群未在服务时只进待回复，不起回合。
   */
  private routeDmToPatient(message: ArchivedDmMessage): void {
    const sink = this.patient;
    if (!sink?.patientGroupByExternal) return;
    if (this.dmRoutedAt === undefined) {
      // 首次运行只接启动前 30 秒内的单聊，避免重启后把 24h 历史重新起一遍回合
      this.dmRoutedAt = this.clock.now() - 30_000;
    }
    if (message.msgtime <= this.dmRoutedAt) return;

    const target = sink.patientGroupByExternal(message.from);
    if (!target) {
      this.dmRoutedAt = Math.max(this.dmRoutedAt, message.msgtime);
      return;
    }
    const text = (message.text ?? '').trim();
    // 语音转写失败先等延迟重试（最多约 2 分钟）；仍没有正文再走占位兜底，
    // 避免 ASR 短暂故障马上把「请再发一次」发给客户。
    if (text === '' && message.msgtype === 'voice' && this.clock.now() - message.msgtime < 120_000) {
      return;
    }
    // 语音/图片处理失败时仍要起一轮：否则客户只看到「待回复」，没有草稿也不会被问一句。
    const placeholder =
      text === '' && message.msgtype === 'voice'
        ? '[语音]（系统未能转写，请客户用文字补充）'
        : text === '' && message.msgtype === 'image'
          ? '[图片]（系统未能读取，请客户重新发送或用文字描述）'
          : '';
    const hasContent =
      text !== '' ||
      placeholder !== '' ||
      Boolean(message.mediaPath) ||
      Boolean(message.videoPath) ||
      (message.framePaths?.length ?? 0) > 0;
    if (!hasContent) {
      this.dmRoutedAt = Math.max(this.dmRoutedAt, message.msgtime);
      return;
    }

    try {
      sink.routeInbound({
        msgid: message.msgid,
        roomId: target.roomId,
        from: message.from,
        text: text !== '' ? text : placeholder,
        msgtime: message.msgtime,
        msgtype: message.msgtype,
        ...(message.mediaPath ? { mediaPath: message.mediaPath } : {}),
        ...(message.framePaths && message.framePaths.length > 0
          ? { framePaths: message.framePaths }
          : {}),
        ...(message.videoPath ? { videoPath: message.videoPath } : {}),
        channel: 'dm',
      });
      this.log(`单聊已投递患者回合 msgid=${tailId(message.msgid)} patient=${target.patientId}`);
    } catch (error) {
      // 投递失败不推进水位：下一轮还会再试一次，避免一次瞬时异常把消息永久跳过
      this.log(
        `单聊投递失败 msgid=${tailId(message.msgid)}：` +
          `${error instanceof Error ? error.message : 'UNKNOWN'}`,
      );
      return;
    }
    this.dmRoutedAt = Math.max(this.dmRoutedAt, message.msgtime);
  }

  /**
   * 用客户联系 API 补群名与群昵称，用会话存档 API 补同意状态。
   * 未配置凭据、内部群（90501）或查询失败时原样返回对应字段，
   * 患者域继续用「外部成员 …尾号」/ 原群名与同意状态，不影响草稿链路。
   */
  private async enrichRooms(
    rooms: Array<{
      roomId: string;
      members: Array<{
        id: string;
        isExternal: boolean;
        lastActiveAt: number;
        displayName?: string;
      }>;
    }>,
  ): Promise<
    Array<{
      roomId: string;
      members: Array<{
        id: string;
        isExternal: boolean;
        lastActiveAt: number;
        displayName?: string;
      }>;
      /** 企微里当前的群名；空群名不返回，避免覆盖已有名称 */
      groupName?: string;
      memberNames?: Record<string, string>;
      memberConsent?: Record<string, ConsentStatus>;
    }>
  > {
    const groupInfo = this.groupInfo;
    const roomAgree = this.roomAgree;
    if (!groupInfo && !roomAgree) return rooms;

    return Promise.all(
      rooms.map(async (room) => {
        const [info, consent] = await Promise.all([
          groupInfo ? this.safeRoomInfo(groupInfo, room.roomId) : undefined,
          roomAgree ? this.safeRoomConsent(roomAgree, room.roomId) : undefined,
        ]);
        const hasNames = info !== undefined && info.names.size > 0;
        if (!hasNames && !info?.name && !consent) return room;

        const enriched = { ...room };
        if (hasNames && info) {
          enriched.members = room.members.map((member) => {
            const displayName = info.names.get(member.id);
            return displayName ? { ...member, displayName } : member;
          });
          // 整群映射交给患者域：本轮没发言的成员也能更新名称、回填患者
          Object.assign(enriched, { memberNames: Object.fromEntries(info.names) });
        }
        if (info?.name) Object.assign(enriched, { groupName: info.name });
        if (consent) Object.assign(enriched, { memberConsent: consent });
        return enriched;
      }),
    );
  }

  private async safeRoomInfo(
    client: Pick<GroupInfoClient, 'roomInfo'>,
    roomId: string,
  ): Promise<RoomInfo | undefined> {
    try {
      return await client.roomInfo(roomId);
    } catch {
      return undefined;
    }
  }

  private async safeRoomConsent(
    client: Pick<RoomAgreeClient, 'roomConsent'>,
    roomId: string,
  ): Promise<Record<string, ConsentStatus> | undefined> {
    try {
      return await client.roomConsent(roomId);
    } catch {
      return undefined;
    }
  }

  /** 跑一次串行队列与核验；测试可直接调用 */
  async tickOnce(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const { pushed, verified } = await this.service.tick();
      for (const result of pushed) {
        if (!result.pushed) continue;
        const draft = this.store.getDraft(result.draftId);
        this.emit('draft.pushed', {
          draftId: result.draftId,
          advisorId: result.advisorId,
          status: draft?.status ?? 'PUSHED',
          cardTaskId: draft?.cardMessageId,
        });
      }
      for (const result of verified) {
        this.emit('draft.verified', {
          draftId: result.draftId,
          outcome: result.outcome,
          matchedGroupName: undefined,
          similarity: result.similarity,
        });
        // #163：核验结果不再逐条私聊回执，只在侧边栏展示。
        // #34：核验结果作为上下文写回患者长期会话，不唤醒新回合
        if (result.draftId) {
          const draft = this.store.getDraft(result.draftId);
          if (
            draft &&
            (result.outcome === 'VERIFIED' || result.outcome === 'EDIT_SENT')
          ) {
            // #160：已确认发出的回复里如果答应了客户什么，入承诺账本
            this.promises?.ingestDraft(draft);
          }
          await this.patient?.handleDraftVerified(result.draftId, result.outcome);
        }
      }
      // #160 / #161：到期承诺与每日巡检；未安装对应服务时跳过
      await this.promises?.dueScan();
      await this.patrol?.run();
      this.persistProgress();
    } catch (error) {
      this.log(
        `队列 tick 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.ticking = false;
    }
  }

  /** 机器人卡片按钮回调：#160 承诺 / #161 巡检 / 旧版草稿卡片 */
  async handleButtonKey(key: string): Promise<void> {
    if (key.startsWith('promise:')) {
      const result = this.promises?.handleButtonKey(key);
      if (result) {
        this.emit('promise.updated', {
          action: result.action,
          closed: result.closed.map((item) => item.id),
          snoozed: result.snoozed.map((item) => item.id),
        });
      }
      return;
    }
    if (key.startsWith('patrol:')) {
      this.patrol?.handleButtonKey(key);
      return;
    }

    try {
      const draft = this.service.handleButtonCallback(key);
      this.emit('draft.acked', {
        draftId: draft.id,
        advisorId: draft.advisorId,
        ackAction: draft.ackAction,
      });
      this.log(`顾问确认草稿 ${draft.id} → ${draft.status}`);
      if (draft.status !== 'SKIPPED') this.promises?.ingestDraft(draft);
      await this.tickOnce();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('ALREADY_ACKNOWLEDGED') || message.startsWith('STALE_CARD')) {
        // 重复点击 / 旧卡片是常态：不打扰顾问，也不改变状态
        this.log(`确认忽略（${message}）`);
        return;
      }
      this.log(`确认失败：${message}`);
    }
  }

  /**
   * 顾问在本群发言后，把此前推送的草稿标记为已发送，释放串行队列。
   * 只认绑定顾问本人（id 或 chatId）；改字、分条发、从手机发都算已回——
   * 正文能否匹配交给回读核验，判定送达与错群，不拿它决定「回没回」。
   */
  private acknowledgeByStaffReply(roomId: string, msgtime: number, from: string): void {
    if (roomId === '') return;
    const group = this.store.getGroup(roomId);
    if (!group) return;
    const advisor = this.store.getAdvisor(group.advisorId);
    if (!advisor) return;
    if (from !== advisor.id && from !== advisor.chatId) return;

    const drafts = this.store
      .listDrafts()
      .filter(
        (draft) =>
          draft.advisorId === advisor.id &&
          draft.groupRoomId === roomId &&
          // 单聊草稿挂在群里，但顾问在群里发言不代表回了单聊
          draft.channel !== 'dm' &&
          draft.status === 'PUSHED' &&
          (draft.pushedAt ?? draft.createdAt) <= msgtime + AUTO_ACK_GRACE_MS,
      )
      .sort((a, b) => (a.pushedAt ?? a.createdAt) - (b.pushedAt ?? b.createdAt));

    for (const draft of drafts) {
      try {
        const acked = this.service.acknowledge(
          draft.id,
          'sent',
          draft.version ?? 1,
          'archive',
        );
        this.promises?.ingestDraft(acked);
        this.emit('draft.acked', {
          draftId: draft.id,
          advisorId: advisor.id,
          ackAction: 'sent',
          source: 'archive',
        });
        this.log(`存档检测到顾问已回复，草稿 ${draft.id} 标记为已发送`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 同一批存档消息会重复回放，已确认过是常态
        if (!message.startsWith('ALREADY_ACKNOWLEDGED')) {
          this.log(`自动标记已发送失败 ${draft.id}：${message}`);
        }
      }
    }
  }

  /** 草稿归属：本人或本人负责的群；侧边栏动作必须过这一道 */
  private ownsDraft(draft: Draft, actor: string): boolean {
    if (draft.advisorId === actor) return true;
    return this.store.getGroup(draft.groupRoomId)?.advisorId === actor;
  }

  /** 顾问在单聊里回复客户：把该客户的单聊草稿标记为已发送 */
  private acknowledgeDmByStaffReply(customerId: string, msgtime: number, from: string): void {
    if (!customerId) return;
    const drafts = this.store
      .listDrafts()
      .filter(
        (draft) =>
          draft.channel === 'dm' &&
          draft.dmCustomerId === customerId &&
          draft.status === 'PUSHED' &&
          (draft.pushedAt ?? draft.createdAt) <= msgtime + AUTO_ACK_GRACE_MS,
      )
      .sort((a, b) => (a.pushedAt ?? a.createdAt) - (b.pushedAt ?? b.createdAt));

    for (const draft of drafts) {
      const advisor = this.store.getAdvisor(draft.advisorId);
      if (!advisor) continue;
      if (from !== advisor.id && from !== advisor.chatId) continue;
      try {
        const acked = this.service.acknowledge(draft.id, 'sent', draft.version ?? 1, 'archive');
        this.promises?.ingestDraft(acked);
        this.emit('draft.acked', {
          draftId: draft.id,
          advisorId: advisor.id,
          ackAction: 'sent',
          source: 'archive',
        });
        this.log(`单聊检测到顾问已回复，草稿 ${draft.id} 标记为已发送`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.startsWith('ALREADY_ACKNOWLEDGED')) {
          this.log(`单聊自动标记已发送失败 ${draft.id}：${message}`);
        }
      }
    }
  }

  /**
   * 侧边栏动作：现在只有「跳过」（这条不发）。
   * 已发送不再需要顾问点按钮，由存档里本人发言自动判定（见 acknowledgeByStaffReply）；
   * 仍走同一状态机做审计与核验，核验结果只回侧边栏。
   */
  async acknowledgeFromSidebar(draftId: string, action: AckAction, actor: string): Promise<void> {
    const draft = this.store.getDraft(draftId);
    if (!draft) throw new Error(`DRAFT_NOT_FOUND ${draftId}`);
    if (!this.ownsDraft(draft, actor)) throw new Error(`FORBIDDEN_DRAFT ${draftId}`);
    try {
      this.service.acknowledge(draftId, action, draft.version ?? 1, 'sidebar');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith('ALREADY_ACKNOWLEDGED')) throw error;
    }
    this.emit('draft.acked', {
      draftId,
      advisorId: draft.advisorId,
      ackAction: action,
      source: 'sidebar',
    });
    this.log(`侧边栏处理草稿 ${draftId} → ${action} by=${tailId(actor)}`);
    if (action === 'sent') this.promises?.ingestDraft(draft);
    await this.tickOnce();
  }

  /** 顾问在机器人 1:1 里发文字：有活动草稿时作为改稿指令（#56） */
  async handleAdvisorMessage(advisorUserId: string, text: string): Promise<void> {
    if (!this.patient) return;
    try {
      await this.patient.handleAdvisorText(advisorUserId, text);
    } catch (error) {
      this.log(
        `改稿指令处理失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * #65 / #226 长连接断开。
   *
   * 适配器会按退避自动重连，所以这里只负责「让运维看得见」：
   * 一次断线只发一条告警（重连失败不重复刷屏），恢复后由 handleBotReconnected 关闭。
   * 文案要写清后果——断线期间企微 1:1 消息是收不到的。
   */
  handleBotClose(code: number): void {
    this.log(`机器人长连接断开 code=${code}；1:1 消息在恢复前收不到，适配器正在自动重连`);
    if (this.botDown) return;
    this.botDown = true;
    if (this.config.environment !== 'demo') return;

    const at = this.clock.now();
    const alertId = `alt_botdc_${at}`;
    this.botAlertId = alertId;
    const alert: Alert = {
      id: alertId,
      kind: 'BOT_DISCONNECTED',
      message: `机器人长连接断开（code=${code}），恢复前企微 1:1 消息收不到；适配器正在自动重连`,
      at,
    };
    this.store.emitAlert(alert);
    this.emit('alert.created', alert);
  }

  /** #226 适配器重连成功：日志 + 把本次断线告警标为已处理 */
  handleBotReconnected(info: { attempts: number; downMs: number }): void {
    const downSeconds = Math.max(1, Math.round(info.downMs / 1_000));
    this.log(`机器人长连接已恢复（尝试 ${info.attempts} 次，断开约 ${downSeconds}s）`);
    if (!this.botDown) return;
    this.botDown = false;
    const id = this.botAlertId;
    this.botAlertId = undefined;
    if (!id) return;
    const at = this.clock.now();
    // 控制台按 alert.updated 处理：只认「open → resolved」，不动人工已处理的告警
    this.emit('alert.updated', {
      id,
      kind: 'BOT_DISCONNECTED',
      status: 'resolved',
      resolvedBy: 'system:bot-reconnect',
      resolvedAt: at,
      updatedAt: at,
    });
  }

  /** 把存档 seq 与最后运行时刻写进领域存储，重启后从此处续拉 */
  private persistProgress(force = false): void {
    const seq = this.archive.getSeq();
    if (this.store.getMeta<number>('archive_seq') !== seq) {
      this.store.setMeta('archive_seq', seq);
    }
    const now = this.clock.now();
    // last_run_at 只用于停机判定，每 60s 落一次，避免每条轮询都写盘
    if (force || now - this.lastRunPersistAt >= 60_000) {
      this.store.setMeta('last_run_at', now);
      this.lastRunPersistAt = now;
    }
  }

  private log(line: string): void {
    this.logger?.(line);
  }
}
