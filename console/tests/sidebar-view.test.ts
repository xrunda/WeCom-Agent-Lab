/**
 * #145 侧边栏前端：会话解析、转义与首屏状态。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  configureAgent,
  contextQuery,
  resolveConversation,
} from '../src/sidebar/wecom.ts';
import type { WxLike } from '../src/sidebar/wecom.ts';
import {
  escapeHtml,
  flashRefreshed,
  formatWait,
  markRefreshBusy,
  relativeLabel,
  render,
  waitTier,
} from '../src/sidebar/view.ts';
import type { SidebarContextData } from '../src/sidebar/types.ts';
import { SidebarApiError } from '../src/sidebar/api.ts';

function wxWith(results: Record<string, { err_msg?: string; chatId?: string; userId?: string }>): WxLike {
  return {
    agentConfig: () => {},
    invoke: (name, _args, callback) => callback(results[name] ?? { err_msg: `${name}:fail` }),
  };
}

const data: SidebarContextData = {
  conv: { kind: 'group', key: 'room:room_1', name: '高血压管理 1 群', served: true, lastObservedAt: 1 },
  pending: { open: [], recentlyClosed: [], openCount: 0, oldestWaitSeconds: null },
  draft: null,
  profile: {
    bound: true,
    name: '王阿姨',
    confirmed: true,
    tags: ['高血压'],
    consent: 'agreed',
    servedDays: 30,
    groups: ['高血压管理 1 群'],
    chronic: null,
    carePlan: null,
    silentDays: 3,
    advisorName: '李医生',
  },
  generatedAt: 1,
};

describe('会话解析', () => {
  it('外部群取 chatId', async () => {
    const ref = await resolveConversation(
      wxWith({ getCurExternalChat: { err_msg: 'getCurExternalChat:ok', chatId: 'chat_1' } }),
    );
    expect(ref).toEqual({ kind: 'group', chatId: 'chat_1' });
    expect(contextQuery(ref)).toBe('chatId=chat_1');
  });

  it('单聊取 externalUserId', async () => {
    const ref = await resolveConversation(
      wxWith({ getCurExternalContact: { err_msg: 'getCurExternalContact:ok', userId: 'wm_a' } }),
    );
    expect(ref).toEqual({ kind: 'dm', externalUserId: 'wm_a' });
    expect(contextQuery(ref)).toBe('externalUserId=wm_a');
  });

  it('内部群或非企微环境返回 unsupported', async () => {
    const ref = await resolveConversation(wxWith({}));
    // 99e5357 起 unsupported 带上企微 err_msg 明细，便于真机排错
    expect(ref).toMatchObject({ kind: 'unsupported' });
    expect((ref as { detail?: string }).detail).toContain('getCurExternalChat:fail');
    expect(contextQuery(ref)).toBe('');
  });

  it('agentConfig 失败会拒绝，不继续调 invoke', async () => {
    const invoke = vi.fn();
    const wx: WxLike = {
      agentConfig: ({ fail }) => (fail as () => void)(),
      invoke,
    };
    await expect(
      configureAgent(wx, {
        corpId: 'c',
        agentId: '1',
        timestamp: '1',
        nonceStr: 'n',
        signature: 's',
        jsApiList: [],
      }),
    ).rejects.toThrow('JS-SDK');
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('首屏渲染', () => {
  it('动态文本一律转义', () => {
    expect(escapeHtml('<img src=x onerror=alert(1)>')).not.toContain('<img');
    const root = document.createElement('div');
    render(root, {
      kind: 'ready',
      data: {
        ...data,
        conv: { ...data.conv, name: '<script>alert(1)</script>' },
      },
    });
    expect(root.innerHTML).not.toContain('<script>alert(1)</script>');
    expect(root.innerHTML).toContain('&lt;script&gt;');
  });

  it('有群名与客户速览，没有待回复时不出现待回复区域', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data });
    expect(root.textContent).toContain('高血压管理 1 群');
    expect(root.textContent).not.toContain('待回复');
    expect(root.textContent).toContain('王阿姨');
    expect(root.textContent).toContain('高血压');
  });

  it('未接入会话显示可读兜底，不空白', () => {
    const root = document.createElement('div');
    render(root, { kind: 'unsupported', reason: 'DM_NOT_SUPPORTED' });
    expect(root.textContent).toContain('客户单聊暂未接入');
  });

  it('等待时长按分钟/小时/天分档', () => {
    expect(formatWait(30)).toBe('刚刚');
    expect(formatWait(90)).toBe('1 分钟');
    expect(formatWait(7200)).toBe('2 小时');
    expect(formatWait(3 * 86_400)).toBe('3 天');
  });

  it('错误状态可重试；不可重试时不放按钮', () => {
    const root = document.createElement('div');
    const retry = vi.fn();
    render(root, { kind: 'error', message: '网络不可用', retryable: true }, { onRetry: retry });
    (root.querySelector('[data-retry]') as HTMLButtonElement).click();
    expect(retry).toHaveBeenCalledTimes(1);

    render(root, { kind: 'error', message: '没有权限', retryable: false });
    expect(root.querySelector('[data-retry]')).toBeNull();
  });

  it('登录失效显示整页说明', () => {
    const root = document.createElement('div');
    render(root, { kind: 'auth-expired' });
    expect(root.textContent).toContain('登录已失效');
  });

  it('401 由上层跳授权，不用展示成普通错误', () => {
    expect(new SidebarApiError(401, 'UNAUTHENTICATED', 'x').status).toBe(401);
  });
});


const pendingData: SidebarContextData = {
  ...data,
  pending: {
    open: [
      {
        id: 'p1',
        customerId: 'wm_a',
        customerName: '王阿姨',
        firstAt: 1_700_000_000_000,
        lastAt: 1_700_000_000_000,
        messageCount: 2,
        excerpt: '早上吃完药有点头晕，要不要停？',
        waitSeconds: 7_500,
        reason: 'question',
        aiReplied: false,
        hasDraft: false,
        draft: null,
        draftState: null,
      },
      {
        id: 'p2',
        customerId: 'wm_b',
        customerName: null,
        firstAt: 1_700_000_100_000,
        lastAt: 1_700_000_100_000,
        messageCount: 1,
        excerpt: '明天的复诊是几点？',
        waitSeconds: 600,
        reason: 'question',
        aiReplied: true,
        hasDraft: false,
        draft: null,
        draftState: null,
      },
    ],
    recentlyClosed: [{ id: 'p0', closedAt: 1_700_000_000_000, closedBy: null }],
    openCount: 2,
    oldestWaitSeconds: 7_500,
  },
};

describe('待回复卡片（#148）', () => {
  it('等待时长分档：30 分钟、2 小时', () => {
    expect(waitTier(60)).toBe('calm');
    expect(waitTier(30 * 60)).toBe('warn');
    expect(waitTier(2 * 60 * 60)).toBe('urgent');
  });

  it('条目按等得最久排序，带档位、原文与操作', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: pendingData });
    const items = root.querySelectorAll('.item');
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('王阿姨');
    expect(items[0]!.textContent).toContain('等了 2 小时 05 分');
    expect(items[0]!.querySelector('.wait-urgent')).not.toBeNull();
    expect(items[0]!.querySelector('[data-copy]')!.getAttribute('data-copy')).toBe(
      '早上吃完药有点头晕，要不要停？',
    );
    expect(items[1]!.textContent).toContain('客户');
    expect(items[1]!.textContent).toContain('机器人已回应');
    const ops = [...items[1]!.querySelectorAll('.op')].map((element) => element.textContent);
    expect(ops).toEqual(['复制原话', '跳过']);
    expect(
      [...items[1]!.querySelectorAll<HTMLButtonElement>('.op')].every((op) => !op.disabled),
    ).toBe(true);
    expect(root.textContent).toContain('已回复 1 条');
  });

  it('复制成功按钮短暂变为已复制', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: pendingData });
    const button = root.querySelector('[data-copy]') as HTMLButtonElement;
    button.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('早上吃完药有点头晕，要不要停？');
    expect(button.textContent).toBe('已复制');
    vi.advanceTimersByTime(2_000);
    expect(button.textContent).toBe('复制原话');
    vi.useRealTimers();
  });

  it('刷新入口可点，刷新失败提示保留上次内容', () => {
    const root = document.createElement('div');
    const refresh = vi.fn();
    render(root, { kind: 'ready', data: pendingData }, { onRefresh: refresh });
    (root.querySelector('[data-refresh]') as HTMLButtonElement).click();
    expect(refresh).toHaveBeenCalledTimes(1);

    render(root, {
      kind: 'ready',
      data: pendingData,
      notice: { message: '刷新失败，正在显示上次的内容', retryable: true },
    }, { onRefresh: refresh });
    expect(root.textContent).toContain('刷新失败');
  });

  it('刷新按钮：请求中转圈并禁用，完成后短暂显示「已刷新」', () => {
    vi.useFakeTimers();
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: pendingData });
    const button = root.querySelector('[data-refresh]') as HTMLButtonElement;
    expect(button.textContent).toContain('刷新');

    markRefreshBusy(root, true);
    expect(button.disabled).toBe(true);
    expect(button.classList.contains('is-busy')).toBe(true);

    // 请求完成会重新渲染，反馈挂在新节点上
    render(root, { kind: 'ready', data: pendingData });
    const fresh = root.querySelector('[data-refresh]') as HTMLButtonElement;
    flashRefreshed(root);
    expect(fresh.textContent).toContain('已刷新');
    expect(fresh.classList.contains('is-done')).toBe(true);

    vi.advanceTimersByTime(1_500);
    expect(fresh.textContent).toContain('刷新');
    expect(fresh.textContent).not.toContain('已刷新');
    expect(fresh.classList.contains('is-done')).toBe(false);
    vi.useRealTimers();
  });

  it('没有待回复时整块隐藏，第一张卡就是客户速览', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data });
    const cards = root.querySelectorAll('.card');
    expect(cards.length).toBe(1);
    expect(cards[0]!.textContent).toContain('客户速览');
    expect(root.textContent).not.toContain('暂无待回复');
  });

  it('同步时间按分钟/小时/天分档', () => {
    expect(relativeLabel(30)).toBe('刚刚');
    expect(relativeLabel(5 * 60)).toBe('5 分钟前');
    expect(relativeLabel(3 * 3600)).toBe('3 小时前');
    expect(relativeLabel(2 * 86_400)).toBe('2 天前');
  });

  it('控制台入口只在配置了地址时出现', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data }, { consoleUrl: 'https://console.example.com/' });
    expect(root.textContent).toContain('打开控制台详情');

    render(root, { kind: 'ready', data });
    expect(root.textContent).not.toContain('打开控制台详情');
  });
});

describe('草稿与手动处理（#149）', () => {
  const draft = {
    id: 'draft_1',
    body: '先别停药，今天下午来门诊看一下。',
    riskLevel: 'medium' as const,
    ruleNames: ['用药安全', '复诊安排'],
    createdAt: Date.now() - 60_000,
  };

  function draftData(riskLevel: 'low' | 'medium' | 'high' = 'medium'): SidebarContextData {
    return {
      ...pendingData,
      pending: {
        ...pendingData.pending,
        open: [
          {
            ...pendingData.pending.open[0]!,
            hasDraft: true,
            draft: { ...draft, riskLevel },
          },
          ...pendingData.pending.open.slice(1),
        ],
      },
    };
  }

  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it('草稿展示正文、风险、依据与生成时间', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: draftData() });
    const block = root.querySelector('.draft');
    expect(block).not.toBeNull();
    expect(block!.querySelector('.draft-body')!.textContent).toBe(draft.body);
    expect(block!.querySelector('.risk-medium')!.textContent).toBe('需核对');
    expect(block!.textContent).toContain('依据：用药安全、复诊安排');
    expect(block!.textContent).toContain('生成');
    expect(block!.querySelector('[data-copy-draft]')!.textContent).toBe('复制草稿');
  });

  it('没有草稿的条目不出草稿块，也不留假按钮', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: pendingData });
    expect(root.querySelector('.draft')).toBeNull();
    expect(root.textContent).not.toContain('生成回复');
  });

  it('草稿还没出来时显示生成中占位，并按状态说明在做什么', () => {
    const data = (state: 'queued' | 'generating'): SidebarContextData => ({
      ...pendingData,
      pending: {
        ...pendingData.pending,
        open: [
          {
            ...pendingData.pending.open[0]!,
            draftState: { state, since: Date.now() - 12_000 },
          },
          ...pendingData.pending.open.slice(1),
        ],
      },
    });

    const root = document.createElement('div');
    render(root, { kind: 'ready', data: data('generating') });
    const block = root.querySelector('.draft-waiting');
    expect(block).not.toBeNull();
    expect(block!.textContent).toContain('正在生成回复草稿');
    expect(block!.textContent).toContain('生成中');
    // 没有草稿正文，也不放复制草稿按钮
    expect(block!.querySelector('[data-copy-draft]')).toBeNull();

    render(root, { kind: 'ready', data: data('queued') });
    expect(root.querySelector('.draft-waiting')!.textContent).toContain('稍候生成草稿');
  });

  it('占位只出现在还没有草稿的那一条上', () => {
    const root = document.createElement('div');
    render(root, {
      kind: 'ready',
      data: {
        ...pendingData,
        pending: {
          ...pendingData.pending,
          open: [
            {
              ...pendingData.pending.open[0]!,
              draftState: { state: 'generating', since: Date.now() - 3_000 },
            },
            ...pendingData.pending.open.slice(1),
          ],
        },
      },
    });
    expect(root.querySelectorAll('.draft-waiting').length).toBe(1);
  });

  it('高风险草稿先展开核对，再点一次才复制并上报', async () => {
    const events: Array<{ event: string }> = [];
    const root = document.createElement('div');
    render(
      root,
      { kind: 'ready', data: draftData('high') },
      { onEvent: (event) => events.push({ event }) },
    );
    const button = root.querySelector('[data-copy-draft]') as HTMLButtonElement;
    expect(button.textContent).toBe('展开核对');

    button.click();
    expect(button.textContent).toBe('确认并复制');
    expect((root.querySelector('.draft-confirm') as HTMLElement).hidden).toBe(false);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

    button.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(draft.body);
    expect(events).toEqual([{ event: 'draft.copy' }]);
  });

  it('复制原话上报事件并带上条目 id', async () => {
    const events: Array<{ event: string; id?: string }> = [];
    const root = document.createElement('div');
    render(
      root,
      { kind: 'ready', data: pendingData },
      { onEvent: (event, id) => events.push({ event, id }) },
    );
    (root.querySelector('[data-copy]') as HTMLButtonElement).click();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([{ event: 'pending.copy_excerpt', id: 'p1' }]);
  });

  it('手动动作只剩「跳过」，点击后置灰防重复', () => {
    const closes: Array<{ id: string; reason: string }> = [];
    const root = document.createElement('div');
    render(
      root,
      { kind: 'ready', data: pendingData },
      { onClose: (id, reason) => closes.push({ id, reason }) },
    );
    const itemRoot = root.querySelectorAll('.item')[0]!;
    const button = itemRoot.querySelector<HTMLButtonElement>('[data-close]')!;
    expect(button.textContent).toBe('跳过');
    expect(button.dataset.close).toBe('dismissed');

    button.click();
    expect(closes).toEqual([{ id: 'p1', reason: 'dismissed' }]);
    expect(button.disabled).toBe(true);
    expect(itemRoot.querySelector('[data-copy]')!.hasAttribute('disabled')).toBe(true);
  });

  it('没有待回复条目时草稿单独成卡，右上角关闭可以跳过', () => {
    const skipped: string[] = [];
    const root = document.createElement('div');
    render(
      root,
      { kind: 'ready', data: { ...data, draft: { ...draft } } },
      { onSkipDraft: (id) => skipped.push(id) },
    );
    expect(root.querySelector('.item')).toBeNull();
    expect(root.textContent).toContain('待发送草稿');
    expect(root.querySelector('.draft-body')!.textContent).toBe(draft.body);

    const button = root.querySelector<HTMLButtonElement>('.draft-close')!;
    expect(button.getAttribute('aria-label')).toBe('跳过这条草稿');
    button.click();
    expect(skipped).toEqual(['draft_1']);
    expect(button.disabled).toBe(true);
  });

  it('有草稿的待回复不再重复放复制原话/跳过，关闭走草稿右上角', () => {
    const closed: Array<{ id: string; reason: string }> = [];
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: draftData() }, {
      onClose: (id, reason) => closed.push({ id, reason }),
    });

    const item = root.querySelector('.item')!;
    expect(item.querySelector('[data-copy]')).toBeNull();
    expect(
      [...item.querySelectorAll('.op')].map((element) => element.textContent),
    ).toEqual(['复制草稿']);

    const close = item.querySelector<HTMLButtonElement>('.draft-close')!;
    expect(close.dataset.close).toBe('dismissed');
    expect(close.dataset.item).toBe('p1');
    close.click();
    expect(closed).toEqual([{ id: 'p1', reason: 'dismissed' }]);
    expect(close.disabled).toBe(true);
  });
});

describe('慢病档案（#144）', () => {
  const now = Date.now();
  const chronic: NonNullable<SidebarContextData['profile']>['chronic'] = {
    conditions: ['高血压', '2 型糖尿病'],
    measurements: [
      {
        metric: 'glucose',
        label: '血糖',
        unit: 'mmol/L',
        value: 7.2,
        secondaryValue: null,
        context: '空腹',
        measuredAt: now - 60 * 60_000,
        source: 'agent',
      },
      {
        metric: 'bp',
        label: '血压',
        unit: 'mmHg',
        value: 138,
        secondaryValue: 86,
        context: null,
        measuredAt: now - 2 * 86_400_000,
        source: 'advisor',
      },
    ],
    medications: [
      { name: '氨氯地平', dose: '5mg', frequency: '每日一次' },
      { name: '阿托伐他汀', dose: null, frequency: null },
    ],
    updatedAt: now - 86_400_000,
  };

  function chronicData(): SidebarContextData {
    return { ...data, profile: { ...data.profile!, chronic } };
  }

  it('有档案时显示慢病指标、情境、用药与更新时间', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: chronicData() });
    const block = root.querySelector('.chronic');
    expect(block).not.toBeNull();
    expect(block!.querySelector('.chronic-head')!.textContent).toContain('慢病档案');
    expect(block!.textContent).toContain('高血压、2 型糖尿病');
    const metrics = block!.querySelectorAll('.metric');
    expect(metrics).toHaveLength(2);
    expect(metrics[0]!.textContent).toContain('血糖');
    expect(metrics[0]!.textContent).toContain('7.2');
    expect(metrics[0]!.textContent).toContain('空腹');
    expect(metrics[0]!.textContent).toContain('1 小时前');
    // 对话提取、还没核对的数值要标出来
    expect(metrics[0]!.querySelector('.metric-src')!.textContent).toBe('对话提取');
    expect(metrics[1]!.textContent).toContain('138/86');
    expect(metrics[1]!.querySelector('.metric-src')).toBeNull();
    expect(block!.textContent).toContain('氨氯地平 5mg 每日一次');
    expect(block!.textContent).toContain('阿托伐他汀');
  });

  it('没有档案时保留区块并显示「尚未录入」，不回到旧的「暂未接入」', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data });
    const section = root.querySelector('.chronic');
    expect(section).not.toBeNull();
    expect(section!.textContent).toContain('慢病档案');
    expect(section!.textContent).toContain('尚未录入');
    expect(root.textContent).not.toContain('档案详情暂未接入');
  });

  it('没有档案时也给出补录入口', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data }, { consoleUrl: 'https://console.example.com/' });
    expect(root.querySelector('.chronic a')!.getAttribute('href')).toBe(
      'https://console.example.com/',
    );
    expect(root.textContent).toContain('去控制台补录');
  });

  it('情境与来源另起一行，不跟数值抢位置', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: chronicData() });
    const metrics = root.querySelectorAll('.metric');
    // 血糖：有情境（空腹）且是对话提取
    const glucose = metrics[0]!;
    const line = glucose.querySelector('.metric-line')!;
    expect(line.textContent).toContain('7.2');
    expect(line.textContent).toContain('1 小时前');
    expect(line.textContent).not.toContain('空腹');
    const note = glucose.querySelector('.metric-note')!;
    expect(note.textContent).toContain('空腹');
    expect(note.textContent).toContain('对话提取');
    // 血压：顾问录入，没有「对话提取」，情境也没有时不渲染注释行
    expect(metrics[1]!.querySelector('.metric-note')).toBeNull();
  });

  it('血糖的「随机」显示成「随机时点」，避免被当成随机数据', () => {
    const root = document.createElement('div');
    render(root, {
      kind: 'ready',
      data: {
        ...data,
        profile: {
          ...data.profile!,
          chronic: {
            ...chronic,
            measurements: [
              {
                ...chronic.measurements[0]!,
                context: '随机',
              },
            ],
          },
        },
      },
    });
    const note = root.querySelector('.metric-note')!;
    expect(note.textContent).toContain('随机时点');
    expect(note.textContent).not.toContain('随机对话');
  });

  it('档案里的动态文本一律转义', () => {
    const root = document.createElement('div');
    render(root, {
      kind: 'ready',
      data: {
        ...data,
        profile: {
          ...data.profile!,
          chronic: { ...chronic, conditions: ['<img src=x onerror=alert(1)>'] },
        },
      },
    });
    expect(root.innerHTML).not.toContain('<img src=x');
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('速览结构稳定', () => {
  // 真机反馈：档案信息少时卡片只剩名字和一个标签，看起来像坏了。
  // 区块与字段固定，缺数据时显示占位。
  const sparse: SidebarContextData = {
    ...data,
    profile: {
      bound: true,
      name: 'Star',
      confirmed: true,
      tags: [],
      consent: 'unknown',
      servedDays: 7,
      groups: [],
      chronic: null,
      carePlan: null,
      silentDays: 0,
      advisorName: '李医生',
    },
  };

  it('没有标签、服务群与慢病档案时，标题与占位都在', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: sparse });
    const text = root.textContent!;
    expect(text).toContain('基础信息');
    expect(text).toContain('标签');
    expect(text).toContain('未打标签');
    expect(text).toContain('存档');
    expect(text).toContain('待确认');
    expect(text).toContain('服务群');
    expect(text).toContain('未绑定服务群');
    expect(text).toContain('慢病档案');
    expect(text).toContain('尚未录入');
  });

  it('固定字段：顾问、服务天数与活跃状态始终展示', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: sparse });
    const facts = root.querySelector('.facts')!.textContent!;
    expect(facts).toContain('顾问：李医生');
    expect(facts).toContain('服务 7 天');
    expect(facts).toContain('今天活跃');
  });

  it('没有权限时不给假数据：存档为「—」，服务天数与活跃状态不展示', () => {
    const root = document.createElement('div');
    render(root, {
      kind: 'ready',
      data: {
        ...sparse,
        profile: {
          ...sparse.profile!,
          name: null,
          consent: null,
          servedDays: null,
          groups: [],
          silentDays: null,
          advisorName: null,
        },
      },
    });
    const facts = root.querySelector('.facts')!.textContent!;
    expect(facts).toContain('顾问：—');
    expect(facts).not.toContain('服务');
    expect(root.textContent).toContain('客户信息不可见');
    expect(root.textContent).toContain('未绑定服务群');
  });

  it('有数据时区块顺序仍是基础信息在前、慢病档案在后', () => {
    const root = document.createElement('div');
    render(root, { kind: 'ready', data: { ...sparse, profile: { ...sparse.profile!, tags: ['高血压'] } } });
    const titles = [...root.querySelectorAll('.section-title')].map((node) => node.textContent);
    expect(titles).toEqual(['基础信息', '慢病档案']);
  });
});


describe('单聊一键设为客户入口', () => {
  const unboundDm: SidebarContextData = {
    ...data,
    conv: {
      kind: 'dm',
      key: 'dm:LiGuang:wm_star',
      name: null,
      served: true,
      canConvert: true,
      lastObservedAt: null,
    },
    profile: null,
  };

  it('未绑定客户档案且可转换时显示「设为客户」按钮，点击后进入中态', () => {
    const root = document.createElement('div');
    const onConvertDm = vi.fn();
    render(root, { kind: 'ready', data: unboundDm }, { onConvertDm });
    expect(root.innerHTML).toContain('本会话还没有绑定客户档案');
    const button = root.querySelector<HTMLButtonElement>('[data-convert-dm]');
    expect(button).toBeTruthy();
    expect(button!.textContent).toContain('设为客户');
    button!.click();
    expect(onConvertDm).toHaveBeenCalledTimes(1);
    expect(button!.disabled).toBe(true);
    expect(button!.textContent).toContain('正在设为客户');
  });

  it('没有 canConvert 时不显示入口', () => {
    const root = document.createElement('div');
    render(root, {
      kind: 'ready',
      data: { ...unboundDm, conv: { ...unboundDm.conv, canConvert: undefined } },
    });
    expect(root.querySelector('[data-convert-dm]')).toBeNull();
    expect(root.innerHTML).toContain('本会话还没有绑定客户档案');
  });
});
