/**
 * 控制台运营助手侧栏（OPS-M1 / #325）。
 *
 * 仅负责聊天 UI、待确认操作卡片和确认/取消交互；对话、权限、执行与审计由
 * 后端 zhiban-console-agent 插件完成。支持 mock 模式端到端演示。
 */
import { QuestionCircleOutlined, RobotOutlined, SendOutlined } from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Drawer,
  Input,
  Modal,
  Space,
  Spin,
  Tag,
  Typography,
} from 'antd';
import type { TextAreaRef } from 'antd/es/input/TextArea';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  cancelConsoleAgentAction,
  confirmConsoleAgentAction,
  getConsoleAgentHistory,
  sendConsoleAgentMessage,
  type ConsoleAgentMessage,
  type ConsoleAgentPageContext,
  type ConsoleAgentPendingAction,
  type ConsoleAgentTurnResult,
} from '../../mock/console-agent.ts';
import {
  buildConsoleAgentCapabilityGroups,
  buildConsoleAgentInputPlaceholder,
  CONSOLE_AGENT_SHORT_HINT,
  CONSOLE_AGENT_UNSUPPORTED_BOUNDARY,
  type ConsoleAgentCapabilityGroup,
} from './capabilities.ts';
import './console-agent.css';

const { Text } = Typography;

interface ChatItem extends ConsoleAgentMessage {
  actionIds?: string[];
  /** 助手状态提示（超时/失败/空结果等），用错误样式区分 */
  isError?: boolean;
}

type ActionPhase =
  | 'pending'
  | 'confirming'
  | 'cancelling'
  | 'confirmed'
  | 'cancelled'
  | 'expired'
  | 'conflict'
  | 'failed'
  | 'not_pending';

interface ActionState {
  action: ConsoleAgentPendingAction;
  phase: ActionPhase;
  message?: string;
}

export interface ConsoleAgentPanelProps {
  open: boolean;
  onClose: () => void;
  pageContext: ConsoleAgentPageContext;
  /** 确认写操作后刷新客户 Agent 页面数据 */
  onDataChanged?: () => void;
  /** 移除患者确认成功后，若正是当前打开的详情患者则关闭详情 */
  onPatientRemoved?: (patientId: string) => void;
}

const STATUS_LABELS: Record<ActionPhase, string> = {
  pending: '待确认',
  confirming: '正在执行…',
  cancelling: '正在保留…',
  confirmed: '已执行',
  cancelled: '已保留',
  expired: '已过期',
  conflict: '需重新发起',
  failed: '执行失败',
  not_pending: '已处理',
};

const STATUS_COLORS: Record<ActionPhase, string> = {
  pending: 'gold',
  confirming: 'blue',
  cancelling: 'blue',
  confirmed: 'green',
  cancelled: 'default',
  expired: 'default',
  conflict: 'orange',
  failed: 'red',
  not_pending: 'default',
};

function actionTargetText(action: ConsoleAgentPendingAction): string | null {
  const parts: string[] = [];
  const target = action.target;
  if (typeof target.patientName === 'string' && target.patientName !== '') {
    parts.push(target.patientName);
  }
  if (typeof target.contactName === 'string' && target.contactName !== '') {
    parts.push(target.contactName);
  }
  if (typeof target.externalUserIdTail === 'string' && target.externalUserIdTail !== '') {
    parts.push(`尾号 ${target.externalUserIdTail}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function actionButtonLabels(kind: ConsoleAgentPendingAction['kind']): {
  confirm: string;
  cancel: string;
  danger: boolean;
} {
  if (kind === 'remove_patient_from_agent') {
    return { confirm: '移出客户 Agent', cancel: '保留', danger: true };
  }
  return { confirm: '设为客户', cancel: '保留', danger: false };
}

function statusMessageOf(result: ConsoleAgentTurnResult): string {
  switch (result.status) {
    case 'busy':
      return result.error ?? '上一条还在处理，请稍后重试';
    case 'timeout':
      return result.error ?? '回复超时，请重试';
    case 'empty':
      return result.error ?? '没有生成回复，请换个说法再试';
    case 'error':
      return result.error ?? '管理助手暂时不可用，请稍后重试';
    case 'completed':
    default:
      return result.error ?? '没有生成回复，请换个说法再试';
  }
}

function CapabilityGuide({
  groups,
  onPickExample,
}: {
  groups: ConsoleAgentCapabilityGroup[];
  onPickExample: (text: string) => void;
}) {
  return (
    <div className="console-agent-capability-guide">
      <div className="console-agent-cap-groups">
        {groups.map((group) => (
          <div className="console-agent-cap-group" key={group.id}>
            <div className="console-agent-cap-group-head">
              <span className="console-agent-cap-group-title">{group.title}</span>
              {group.note ? <span className="console-agent-cap-group-note">{group.note}</span> : null}
            </div>
            <div className="console-agent-cap-examples">
              {group.examples.map((example) => (
                <button
                  key={`${group.id}-${example.label}`}
                  type="button"
                  className="console-agent-cap-example"
                  aria-label={`示例：${example.text}`}
                  onClick={() => onPickExample(example.text)}
                >
                  <span className="console-agent-cap-example-label">{example.label}</span>
                  <span className="console-agent-cap-example-text">{example.text}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="console-agent-boundary" role="note">
        {CONSOLE_AGENT_UNSUPPORTED_BOUNDARY}
      </div>
    </div>
  );
}

export function ConsoleAgentPanel({
  open,
  onClose,
  pageContext,
  onDataChanged,
  onPatientRemoved,
}: ConsoleAgentPanelProps) {
  const { message } = App.useApp();
  const [items, setItems] = useState<ChatItem[]>([]);
  const [actions, setActions] = useState<Record<string, ActionState>>({});
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<TextAreaRef>(null);
  const inFlightRef = useRef(new Set<string>());
  const historyRequestedRef = useRef(false);
  const mountedRef = useRef(true);

  const capabilityGroups = useMemo(
    () => buildConsoleAgentCapabilityGroups(pageContext),
    [pageContext],
  );
  const inputPlaceholder = useMemo(
    () => buildConsoleAgentInputPlaceholder(pageContext),
    [pageContext],
  );

  const pickExample = useCallback((text: string) => {
    setInput(text);
    setHelpOpen(false);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 打开时加载一次历史；关闭再打开保留本次页面内的消息与操作状态
  useEffect(() => {
    if (!open || historyRequestedRef.current) return;
    historyRequestedRef.current = true;
    setHistoryLoading(true);
    setError(null);
    getConsoleAgentHistory(30)
      .then(({ items: history }) => {
        if (!mountedRef.current) return;
        setItems(history.map((item) => ({ ...item })));
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : '历史对话加载失败');
      })
      .finally(() => {
        if (mountedRef.current) setHistoryLoading(false);
      });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [open]);

  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [items, actions, sending]);

  const send = useCallback(async () => {
    const raw = input;
    const text = raw.trim();
    if (sending || text === '') return;
    const tempId = `local_user_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    setItems((prev) => [
      ...prev,
      { id: tempId, role: 'user', text, at: Date.now() },
    ]);
    setSending(true);
    setError(null);
    try {
      const result = await sendConsoleAgentMessage({ text, pageContext });
      const pending = result.pendingActions ?? [];
      if (pending.length > 0) {
        setActions((prev) => {
          const next = { ...prev };
          for (const action of pending) {
            next[action.id] = { action, phase: 'pending' };
          }
          return next;
        });
      }
      const actionIds = pending.map((action) => action.id);
      const reply = result.reply?.trim() ?? '';
      const failure = result.status !== 'completed';
      const shown =
        reply !== ''
          ? reply
          : pending.length > 0
            ? '已生成待确认操作，请确认。'
            : statusMessageOf(result);
      setItems((prev) => [
        ...prev,
        {
          id: `assistant_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'assistant',
          text: shown,
          at: Date.now(),
          ...(actionIds.length > 0 ? { actionIds } : {}),
          ...(failure ? { isError: true } : {}),
        },
      ]);
      setInput('');
    } catch (err: unknown) {
      // 网络/接口失败：撤回乐观插入的用户消息，恢复输入，保留历史与错误提示
      setItems((prev) => prev.filter((item) => item.id !== tempId));
      setInput(raw);
      setError(err instanceof Error ? err.message : '发送失败，请稍后重试');
    } finally {
      setSending(false);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [input, pageContext, sending]);

  const updateAction = useCallback(
    (id: string, patch: Partial<ActionState>) => {
      setActions((prev) => {
        const current = prev[id];
        if (!current) return prev;
        return { ...prev, [id]: { ...current, ...patch } };
      });
    },
    [],
  );

  const isExpiredLocally = useCallback(
    (state: ActionState): boolean =>
      (state.phase === 'pending' || state.phase === 'confirming' || state.phase === 'cancelling') &&
      clock > state.action.expiresAt,
    [clock],
  );

  const handleConfirm = useCallback(
    async (id: string) => {
      const state = actions[id];
      if (!state || state.phase !== 'pending' || inFlightRef.current.has(id)) return;
      if (clock > state.action.expiresAt) {
        updateAction(id, { phase: 'expired', message: '操作已过期，请重新发起' });
        return;
      }
      inFlightRef.current.add(id);
      updateAction(id, { phase: 'confirming' });
      try {
        const result = await confirmConsoleAgentAction(id);
        updateAction(id, { phase: result.status, message: result.message });
        if (result.status === 'confirmed') {
          message.success(result.message);
          if (
            state.action.kind === 'remove_patient_from_agent' &&
            typeof state.action.target.patientId === 'string'
          ) {
            onPatientRemoved?.(state.action.target.patientId);
          }
          onDataChanged?.();
        } else if (result.status === 'conflict' || result.status === 'expired' || result.status === 'failed') {
          message.warning(result.message);
        } else {
          message.info(result.message);
        }
      } catch (err: unknown) {
        const text = err instanceof Error ? err.message : '操作失败，请稍后重试';
        updateAction(id, { phase: 'failed', message: text });
        message.error(text);
      } finally {
        inFlightRef.current.delete(id);
      }
    },
    [actions, clock, message, onDataChanged, onPatientRemoved, updateAction],
  );

  const handleCancel = useCallback(
    async (id: string) => {
      const state = actions[id];
      if (!state || state.phase !== 'pending' || inFlightRef.current.has(id)) return;
      if (clock > state.action.expiresAt) {
        updateAction(id, { phase: 'expired', message: '操作已过期，请重新发起' });
        return;
      }
      inFlightRef.current.add(id);
      updateAction(id, { phase: 'cancelling' });
      try {
        const result = await cancelConsoleAgentAction(id);
        updateAction(id, { phase: result.status, message: result.message });
        if (result.status === 'cancelled') {
          message.info(result.message);
        } else if (result.status === 'conflict' || result.status === 'expired' || result.status === 'failed') {
          message.warning(result.message);
        } else {
          message.info(result.message);
        }
      } catch (err: unknown) {
        const text = err instanceof Error ? err.message : '操作失败，请稍后重试';
        updateAction(id, { phase: 'failed', message: text });
        message.error(text);
      } finally {
        inFlightRef.current.delete(id);
      }
    },
    [actions, clock, message, updateAction],
  );

  const remainingText = useCallback(
    (state: ActionState): string | null => {
      if (state.phase !== 'pending' && state.phase !== 'confirming' && state.phase !== 'cancelling') {
        return null;
      }
      if (isExpiredLocally(state)) return '已过期';
      const minutes = Math.max(1, Math.ceil((state.action.expiresAt - clock) / 60_000));
      return `${minutes} 分钟内有效`;
    },
    [clock, isExpiredLocally],
  );

  const renderAction = useCallback(
    (id: string) => {
      const state = actions[id];
      if (!state) return null;
      const { action } = state;
      const expired = isExpiredLocally(state);
      const effectivePhase: ActionPhase = expired ? 'expired' : state.phase;
      const pending = effectivePhase === 'pending';
      const labels = actionButtonLabels(action.kind);
      const targetText = actionTargetText(action);
      const remaining = remainingText(state);
      const showButtons = pending || state.phase === 'confirming' || state.phase === 'cancelling';
      const messageText = state.message ?? (expired ? '操作已过期，请重新发起' : null);
      return (
        <div
          key={id}
          className="console-agent-action"
          data-testid={`console-agent-action-${id}`}
        >
          <div className="console-agent-action-head">
            <Text strong>{action.title}</Text>
            <Tag color={STATUS_COLORS[effectivePhase]}>{STATUS_LABELS[effectivePhase]}</Tag>
          </div>
          <div className="console-agent-action-summary">{action.summary}</div>
          {targetText ? (
            <div className="console-agent-action-target">
              <Text type="secondary">对象：{targetText}</Text>
            </div>
          ) : null}
          {remaining && state.phase === 'pending' && !expired ? (
            <div className="console-agent-action-expiry">
              <Text type="secondary">{remaining}</Text>
            </div>
          ) : null}
          {messageText ? (
            <Alert
              className="console-agent-action-result"
              type={effectivePhase === 'confirmed' ? 'success' : effectivePhase === 'failed' || effectivePhase === 'conflict' ? 'warning' : 'info'}
              showIcon
              message={messageText}
            />
          ) : null}
          <Space size={8}>
            <Button
              size="small"
              danger={labels.danger}
              type={labels.danger ? 'primary' : 'default'}
              disabled={!showButtons || !pending}
              loading={state.phase === 'confirming'}
              onClick={() => void handleConfirm(id)}
            >
              {labels.confirm}
            </Button>
            <Button
              size="small"
              disabled={!showButtons || !pending}
              loading={state.phase === 'cancelling'}
              onClick={() => void handleCancel(id)}
            >
              {labels.cancel}
            </Button>
          </Space>
        </div>
      );
    },
    [actions, handleCancel, handleConfirm, isExpiredLocally, remainingText],
  );

  const contextTag = useMemo(() => {
    if (!pageContext.patientName) return null;
    return (
      <div className="console-agent-context">
        <Text type="secondary">当前患者：</Text>
        <Tag>{pageContext.patientName}</Tag>
      </div>
    );
  }, [pageContext.patientName]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement="right"
      width={400}
      title={
        <Space size={6}>
          <RobotOutlined />
          运营助手
        </Space>
      }
      extra={
        <Button
          type="text"
          size="small"
          icon={<QuestionCircleOutlined />}
          onClick={() => setHelpOpen(true)}
          aria-label="能力说明"
        >
          能力说明
        </Button>
      }
      rootClassName="console-agent-drawer"
      destroyOnHidden={false}
    >
      <div className="console-agent-panel">
        {contextTag}
        {error ? (
          <Alert
            type="error"
            showIcon
            className="console-agent-error"
            message={error}
            closable
            onClose={() => setError(null)}
          />
        ) : null}
        <div className="console-agent-messages" ref={listRef}>
          {historyLoading && items.length === 0 ? (
            <div className="console-agent-loading">
              <Spin tip="正在加载历史对话…" />
            </div>
          ) : items.length === 0 && !sending ? (
            <div className="console-agent-empty">
              <div className="console-agent-empty-head">还没有对话</div>
              <div className="console-agent-empty-hint">
                我可以帮你处理这些事，点击示例可直接填入输入框：
              </div>
              <CapabilityGuide groups={capabilityGroups} onPickExample={pickExample} />
            </div>
          ) : null}
          {items.map((item) => (
            <div
              key={item.id}
              className={`console-agent-row console-agent-row-${item.role}`}
            >
              <div
                className={`console-agent-bubble console-agent-bubble-${item.role}${
                  item.isError ? ' console-agent-bubble-error' : ''
                }`}
              >
                {item.text}
              </div>
              {item.actionIds?.map((id) => renderAction(id))}
            </div>
          ))}
          {sending ? (
            <div className="console-agent-row console-agent-row-assistant">
              <div className="console-agent-bubble console-agent-bubble-assistant console-agent-bubble-typing">
                <Spin size="small" /> 正在处理…
              </div>
            </div>
          ) : null}
        </div>
        <div className="console-agent-hint">{CONSOLE_AGENT_SHORT_HINT}</div>
        <div className="console-agent-input">
          <Input.TextArea
            ref={inputRef}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder={inputPlaceholder}
            aria-label="运营助手输入框"
            autoSize={{ minRows: 1, maxRows: 4 }}
            maxLength={2000}
            disabled={sending}
          />
          <Button
            type="primary"
            icon={<SendOutlined />}
            loading={sending}
            disabled={sending || input.trim() === ''}
            onClick={() => void send()}
          >
            发送
          </Button>
        </div>
      </div>
      <Modal
        open={helpOpen}
        onCancel={() => setHelpOpen(false)}
        title="运营助手能力说明"
        width={440}
        destroyOnHidden
        footer={
          <Button type="primary" onClick={() => setHelpOpen(false)}>
            知道了
          </Button>
        }
      >
        <div className="console-agent-help">
          <div className="console-agent-help-intro">
            运营助手是控制台里的运营入口，只做下面这些事；办理类操作都会先弹出确认卡，不会直接执行。
          </div>
          <CapabilityGuide groups={capabilityGroups} onPickExample={pickExample} />
        </div>
      </Modal>
    </Drawer>
  );
}

export default ConsoleAgentPanel;
