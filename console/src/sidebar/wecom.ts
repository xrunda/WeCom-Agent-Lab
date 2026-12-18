/**
 * 企微 JS-SDK 薄封装（#145）。
 *
 * 只做三件事：agentConfig、取当前会话、把失败翻译成可展示的状态。
 * 不引入 wx 的 npm 包——页面里由企微注入全局 `wx`，本地开发时不存在。
 */
import type { AgentConfig } from './types.ts';

export interface WxInvokeResult {
  /** jweixin 的 invoke 回调用下划线写法 */
  err_msg?: string;
  /** 部分客户端回驼峰 */
  errMsg?: string;
  chatId?: string;
  /** getCurExternalContact 返回的是外部联系人 userid */
  userId?: string;
}

export interface WxConfigResult {
  errMsg?: string;
  hint?: string;
}

export interface WxLike {
  agentConfig(options: Record<string, unknown>): void;
  config?(options: Record<string, unknown>): void;
  invoke(
    name: string,
    args: Record<string, unknown>,
    callback: (result: WxInvokeResult) => void,
  ): void;
}

export type ConversationRef =
  | { kind: 'group'; chatId: string }
  | { kind: 'dm'; externalUserId: string }
  /** detail 只用于现场排查（企微返回的 err_msg），不展示给用户 */
  | { kind: 'unsupported'; detail?: string };

const INVOKE_TIMEOUT_MS = 3_000;
/** 签名不对或可信域名没生效时 agentConfig 可能永不回调，超时按失败处理 */
const AGENT_CONFIG_TIMEOUT_MS = 6_000;

export class WxConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WxConfigError';
  }
}

/** 企微 errMsg 只有「接口名:fail 原因」，不含凭据，可以给用户看 */
function describeWxFailure(result: unknown): string {
  const value = result as WxConfigResult | undefined;
  const errMsg = typeof value?.errMsg === 'string' && value.errMsg !== '' ? value.errMsg : '未知原因';
  const hint = typeof value?.hint === 'string' && value.hint !== '' ? `（${value.hint}）` : '';
  return `${errMsg}${hint}`;
}

/**
 * 自建应用必须走 config + agentConfig 两条。
 *
 * 参数名是企微的固定写法：agentConfig 的 `corpid` / `agentid` 全小写，
 * `nonceStr` / `jsApiList` 驼峰；写成 corpId 时 SDK 读不到，会当成没传。
 * 个别客户端注入的对象认驼峰，两套都给。
 *
 * wx.config 少不得：jweixin 只在 `beta: true` 时才把 wx.invoke 挂到 wx 上，
 * 而取当前会话（getCurExternalChat / getCurExternalContact）全靠 wx.invoke。
 * config 失败不阻塞 agentConfig，最终以 agentConfig 结果为准。
 */
export function configureAgent(wx: WxLike, config: AgentConfig): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new WxConfigError('JS-SDK 鉴权超时')),
      AGENT_CONFIG_TIMEOUT_MS,
    );

    // config 用企业 ticket 的签名，agentConfig 用应用 ticket 的签名
    const configSignature = config.config ?? {
      timestamp: config.timestamp,
      nonceStr: config.nonceStr,
      signature: config.signature,
    };
    try {
      wx.config?.({
        beta: true,
        debug: false,
        appId: config.corpId,
        ...configSignature,
        jsApiList: config.jsApiList,
        success: () => {},
        fail: () => {},
      });
    } catch {
      // config 异常不阻塞 agentConfig
    }

    try {
      wx.agentConfig({
        // 官方写法：小写 corpid / agentid
        corpid: config.corpId,
        agentid: config.agentId,
        // 兼容按驼峰读参数的客户端
        corpId: config.corpId,
        agentId: config.agentId,
        timestamp: config.timestamp,
        nonceStr: config.nonceStr,
        signature: config.signature,
        jsApiList: config.jsApiList,
        success: () => finish(),
        fail: (result: WxConfigResult) =>
          finish(new WxConfigError(`JS-SDK 鉴权失败：${describeWxFailure(result)}`)),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : '调用异常';
      finish(new WxConfigError(`JS-SDK 不可用：${detail}`));
    }
  });
}

function errText(result: WxInvokeResult | undefined): string | undefined {
  if (!result) return undefined;
  return result.err_msg ?? result.errMsg;
}

function isOk(result: WxInvokeResult | undefined): boolean {
  if (!result) return false;
  const message = errText(result);
  if (message === undefined) return true;
  return message.endsWith(':ok');
}

/** 企微在非企微浏览器里不会回调，超时按「取不到」处理 */
function invokeOnce(wx: WxLike, name: string): Promise<WxInvokeResult | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: WxInvokeResult | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), INVOKE_TIMEOUT_MS);
    try {
      wx.invoke(name, {}, (result) => finish(result));
    } catch {
      finish(undefined);
    }
  });
}

/**
 * 诊断输出里只保留 id 的类型与头尾，便于确认「返回了什么」而不落完整
 * 外部联系人 id / 群 id。
 */
function maskId(id: string): string {
  if (id.length <= 6) return `len=${id.length}`;
  return `${id.slice(0, 2)}…${id.slice(-4)}(len=${id.length})`;
}

/** 一条 wx.invoke 结果的可读摘要：errMsg、返回字段名、id 只留掩码 */
function summarizeInvoke(result: WxInvokeResult | undefined): string {
  if (!result) return 'no-callback';
  const parts: string[] = [`err=${errText(result) ?? '(no-errMsg)'}`];
  const keys = Object.keys(result)
    .filter((key) => key !== 'err_msg' && key !== 'errMsg')
    .sort();
  if (keys.length > 0) parts.push(`keys=${keys.join('|')}`);
  if (typeof result.chatId === 'string' && result.chatId !== '') {
    parts.push(`chatId=${maskId(result.chatId)}`);
  }
  if (typeof result.userId === 'string' && result.userId !== '') {
    parts.push(`userId=${maskId(result.userId)}`);
  }
  const other = keys.filter((key) => key !== 'chatId' && key !== 'userId');
  if (other.length > 0) {
    const types = other.map((key) => {
      const value = (result as Record<string, unknown>)[key];
      return `${key}:${value === null ? 'null' : typeof value}`;
    });
    parts.push(`other=${types.join('|')}`);
  }
  return parts.join(' ');
}

/**
 * 带诊断信息的会话解析。侧边栏未接入时服务端只能看到「页面说未接入」，
 * 这里把两次 invoke 的返回摘要带回去落诊断日志，定位个人微信单聊为什么
 * 取不到 externalUserId。
 */
export async function resolveConversationWithDiag(
  wx: WxLike,
): Promise<{ ref: ConversationRef; diag: string }> {
  const chat = await invokeOnce(wx, 'getCurExternalChat');
  const chatDiag = `chat[${summarizeInvoke(chat)}]`;
  if (isOk(chat) && chat?.chatId) {
    // 群聊里 getCurExternalChat 已命中；仍报告单聊接口不调用，避免误判
    return {
      ref: { kind: 'group', chatId: chat.chatId },
      diag: `${chatDiag} dm[skipped]`,
    };
  }
  const contact = await invokeOnce(wx, 'getCurExternalContact');
  const contactDiag = `dm[${summarizeInvoke(contact)}]`;
  const diag = `${chatDiag} ${contactDiag} fn=${typeof wx.invoke}`;
  if (isOk(contact) && contact?.userId) {
    return { ref: { kind: 'dm', externalUserId: contact.userId }, diag };
  }
  return {
    ref: { kind: 'unsupported', detail: diag },
    diag,
  };
}

/**
 * 先按外部群取 chatId，再按单聊取 externalUserId。
 * 两者都取不到（内部群、普通会话、非企微浏览器）返回 unsupported。
 */
export async function resolveConversation(wx: WxLike): Promise<ConversationRef> {
  return (await resolveConversationWithDiag(wx)).ref;
}

export function contextQuery(ref: ConversationRef): string {
  if (ref.kind === 'group') return `chatId=${encodeURIComponent(ref.chatId)}`;
  if (ref.kind === 'dm') return `externalUserId=${encodeURIComponent(ref.externalUserId)}`;
  return '';
}
