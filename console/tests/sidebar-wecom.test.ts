import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WxConfigError,
  configureAgent,
  resolveConversation,
  resolveConversationWithDiag,
} from '../src/sidebar/wecom.ts';
import type { WxLike } from '../src/sidebar/wecom.ts';

const CONFIG = {
  corpId: 'ww_test',
  agentId: '1000001',
  timestamp: '1700000000',
  nonceStr: 'nonce',
  signature: 'sig',
  jsApiList: ['getCurExternalChat'],
};

describe('JS-SDK 封装（#145）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('agentConfig 成功即 resolve', async () => {
    const wx: WxLike = {
      agentConfig: (options) => (options.success as () => void)(),
      invoke: () => {},
    };
    await expect(configureAgent(wx, CONFIG)).resolves.toBeUndefined();
  });

  it('agentConfig 失败时 reject，上层能显示可读错误', async () => {
    const wx: WxLike = {
      agentConfig: (options) => (options.fail as () => void)(),
      invoke: () => {},
    };
    await expect(configureAgent(wx, CONFIG)).rejects.toThrow(WxConfigError);
  });

  it('失败时把企微 errMsg 带出来，便于现场排查', async () => {
    const wx: WxLike = {
      agentConfig: (options) =>
        (options.fail as (result: { errMsg: string }) => void)({
          errMsg: 'agentConfig:fail invalid signature',
        }),
      invoke: () => {},
    };
    await expect(configureAgent(wx, CONFIG)).rejects.toThrow('invalid signature');
  });

  it('按企微要求用小写 corpid / agentid，驼峰参数同时给出', async () => {
    let received: Record<string, unknown> = {};
    const wx: WxLike = {
      agentConfig: (options) => {
        received = options;
        (options.success as () => void)();
      },
      invoke: () => {},
    };
    await configureAgent(wx, CONFIG);
    expect(received['corpid']).toBe('ww_test');
    expect(received['agentid']).toBe('1000001');
    expect(received['nonceStr']).toBe('nonce');
    expect(received['jsApiList']).toEqual(['getCurExternalChat']);
  });

  it('先 config 再 agentConfig，且 config 带 beta（wx.invoke 靠它挂上）', async () => {
    const calls: string[] = [];
    const wx: WxLike = {
      config: (options) => {
        calls.push('config');
        // jweixin 只在 beta:true 时才定义 wx.invoke
        expect(options['beta']).toBe(true);
        (options.fail as (result: { errMsg: string }) => void)({ errMsg: 'config:fail' });
      },
      agentConfig: (options) => {
        calls.push('agentConfig');
        (options.success as () => void)();
      },
      invoke: () => {},
    };
    await expect(configureAgent(wx, CONFIG)).resolves.toBeUndefined();
    expect(calls).toEqual(['config', 'agentConfig']);
  });

  it('回调一直不来时超时失败，不会永远停在骨架', async () => {
    const wx: WxLike = {
      agentConfig: () => {
        // 企微在签名不匹配时可能不回调
      },
      invoke: () => {},
    };
    const pending = configureAgent(wx, CONFIG);
    const assertion = expect(pending).rejects.toThrow('JS-SDK 鉴权超时');
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  });

  it('先按外部群取 chatId', async () => {
    const wx: WxLike = {
      agentConfig: () => {},
      invoke: (_name, _args, callback) => callback({ err_msg: 'x:ok', chatId: 'wr_room' }),
    };
    await expect(resolveConversation(wx)).resolves.toEqual({ kind: 'group', chatId: 'wr_room' });
  });

  it('取不到群时退回单聊', async () => {
    const wx: WxLike = {
      agentConfig: () => {},
      invoke: (name, _args, callback) => {
        if (name === 'getCurExternalChat') callback({ err_msg: 'x:fail' });
        else callback({ err_msg: 'x:ok', userId: 'wm_external' });
      },
    };
    await expect(resolveConversation(wx)).resolves.toEqual({
      kind: 'dm',
      externalUserId: 'wm_external',
    });
  });

  it('两者都取不到时返回 unsupported', async () => {
    const wx: WxLike = {
      agentConfig: () => {},
      invoke: (_name, _args, callback) => callback({ err_msg: 'x:fail' }),
    };
    const pending = resolveConversation(wx);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(pending).resolves.toMatchObject({ kind: 'unsupported' });
  });
});


describe('会话解析诊断（getCurExternalContact 返回什么）', () => {
  it('单聊成功时带出 errMsg、字段名与掩码 id，不落完整外部联系人 id', async () => {
    const wx: WxLike = {
      agentConfig: () => {},
      invoke: (name, _args, callback) => {
        if (name === 'getCurExternalChat') {
          callback({ err_msg: 'getCurExternalChat:fail no external group' });
        } else {
          callback({ err_msg: 'getCurExternalContact:ok', userId: 'woCust1234567890' });
        }
      },
    };
    const { ref, diag } = await resolveConversationWithDiag(wx);
    expect(ref).toEqual({ kind: 'dm', externalUserId: 'woCust1234567890' });
    expect(diag).toContain('chat[err=getCurExternalChat:fail no external group');
    expect(diag).toContain('dm[err=getCurExternalContact:ok keys=userId');
    expect(diag).toMatch(/userId=wo…7890\(len=\d+\)/);
    expect(diag).not.toContain('woCust1234567890');
  });

  it('取不到时给出 no-callback / errMsg 与返回字段类型', async () => {
    vi.useFakeTimers();
    try {
      const wx: WxLike = {
        agentConfig: () => {},
        invoke: () => {},
      };
      const pending = resolveConversationWithDiag(wx);
      await vi.advanceTimersByTimeAsync(7_000);
      const { ref, diag } = await pending;
      expect(ref.kind).toBe('unsupported');
      expect(diag).toContain('chat[no-callback]');
      expect(diag).toContain('dm[no-callback]');
      expect(diag).toContain('fn=function');
    } finally {
      vi.useRealTimers();
    }
  });
});
