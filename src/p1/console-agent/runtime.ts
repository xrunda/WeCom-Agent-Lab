/**
 * 管理 Agent 本轮工具运行上下文（OPS-M1 / #321）。
 *
 * 和患者运行时 activeBySession 同一思路：工具是全局注册的，执行时
 * 通过 exec.agent?.id（sessionId）回到本轮上下文；不在活跃管理回合里的
 * 调用直接报 NO_ACTIVE_ADMIN_TURN，避免患者/顾问/沙盒 session 误调管理工具。
 */
import type {
  ConsoleAgentActor,
  ConsoleAgentPageContext,
  ConsoleAgentPendingAction,
  ConsoleAgentToolCallRecord,
  ConsoleAgentToolRuntime,
  ConsoleAgentToolTurn,
} from './types.ts';

interface ActiveState {
  turn: ConsoleAgentToolTurn;
  pendingActions: ConsoleAgentPendingAction[];
  toolCalls: ConsoleAgentToolCallRecord[];
}

function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

export class ConsoleAgentTurnRegistry implements ConsoleAgentToolRuntime {
  private readonly turns = new Map<string, ActiveState>();

  /** 一轮开始前绑定 sessionId → actor/页面上下文；同 session 不允许并发 */
  start(
    sessionId: string,
    actor: ConsoleAgentActor,
    pageContext?: ConsoleAgentPageContext,
  ): ConsoleAgentToolTurn {
    if (this.turns.has(sessionId)) throw new Error('ADMIN_TURN_ALREADY_ACTIVE');
    const pendingActions: ConsoleAgentPendingAction[] = [];
    const toolCalls: ConsoleAgentToolCallRecord[] = [];
    const turn: ConsoleAgentToolTurn = {
      sessionId,
      actor: cloneValue(actor),
      ...(pageContext
        ? {
            pageContext: {
              ...(pageContext.path ? { path: pageContext.path } : {}),
              ...(pageContext.patientId ? { patientId: pageContext.patientId } : {}),
              ...(pageContext.patientName ? { patientName: pageContext.patientName } : {}),
            },
          }
        : {}),
      hasPermission: (permission) => actor.permissions.includes(permission),
      addPendingAction: (action) => {
        if (action.id === '') throw new Error('ACTION_ID_REQUIRED');
        if (pendingActions.some((item) => item.id === action.id)) return;
        pendingActions.push(cloneValue(action));
      },
      recordToolCall: (record) => {
        toolCalls.push({ ...record });
      },
    };
    this.turns.set(sessionId, { turn, pendingActions, toolCalls });
    return turn;
  }

  getActiveTurn(sessionId: string): ConsoleAgentToolTurn | undefined {
    return this.turns.get(sessionId)?.turn;
  }

  requireActiveTurn(sessionId: string): ConsoleAgentToolTurn {
    const turn = this.getActiveTurn(sessionId);
    if (!turn) throw new Error('NO_ACTIVE_ADMIN_TURN');
    return turn;
  }

  /** 回合结束时读取本轮登记的待确认操作（返回副本） */
  pendingActions(sessionId: string): ConsoleAgentPendingAction[] {
    const state = this.turns.get(sessionId);
    return state ? state.pendingActions.map((item) => cloneValue(item)) : [];
  }

  toolCalls(sessionId: string): ConsoleAgentToolCallRecord[] {
    const state = this.turns.get(sessionId);
    return state ? state.toolCalls.map((item) => ({ ...item })) : [];
  }

  isActive(sessionId: string): boolean {
    return this.turns.has(sessionId);
  }

  finish(sessionId: string): void {
    this.turns.delete(sessionId);
  }

  clear(): void {
    this.turns.clear();
  }
}
