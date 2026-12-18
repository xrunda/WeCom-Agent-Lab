/**
 * 控制台运营助手侧栏（OPS-M1 / #325）页面交互测试。
 * 仅使用 mock 模式；不依赖真实网络/后端。
 */
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider } from '../src/auth/AuthContext.tsx';
import { MOCK_PASSWORD, login, resetMockState } from '../src/mock/api.ts';
import { resetAdvisorsMock } from '../src/mock/advisors.ts';
import { resetConsoleAgentMock } from '../src/mock/console-agent.ts';
import { resetGroupsMock } from '../src/mock/groups.ts';
import { listPatients, removePatientFromAgent, resetPatientsMock } from '../src/mock/patients.ts';
import { resetSettingsState } from '../src/mock/settings.ts';
import PatientsPage from '../src/pages/patients/index.tsx';

vi.mock('../src/mock/console-agent.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/mock/console-agent.ts')>();
  return {
    ...actual,
    sendConsoleAgentMessage: vi.fn(actual.sendConsoleAgentMessage),
    confirmConsoleAgentAction: vi.fn(actual.confirmConsoleAgentAction),
    cancelConsoleAgentAction: vi.fn(actual.cancelConsoleAgentAction),
  };
});

import * as consoleAgentMock from '../src/mock/console-agent.ts';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

async function renderPatients(username = 'admin') {
  await login(username, MOCK_PASSWORD);
  return render(
    <ConfigProvider locale={zhCN}>
      <AntApp>
        <MemoryRouter initialEntries={['/']}>
          <AuthProvider>
            <PatientsPage />
          </AuthProvider>
        </MemoryRouter>
      </AntApp>
    </ConfigProvider>,
  );
}

async function openAssistant() {
  fireEvent.click(await screen.findByRole('button', { name: /运营助手/ }));
  return await screen.findByLabelText('运营助手输入框');
}

async function sendMessage(text: string) {
  const input = await screen.findByLabelText('运营助手输入框');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: /发送/ }));
}

beforeEach(() => {
  resetMockState();
  resetSettingsState();
  resetPatientsMock();
  resetGroupsMock();
  resetAdvisorsMock();
  resetConsoleAgentMock();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('运营助手侧栏基础交互', () => {
  it('打开侧栏显示空状态；发送普通消息后显示回复；关闭再打开保留消息', async () => {
    await renderPatients();
    const input = await openAssistant();
    expect(await screen.findByText('还没有对话')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /发送/ })).toBeDisabled();
    expect(input).toBeInTheDocument();

    await sendMessage('你好');
    expect(
      await screen.findByText(/演示模式：已收到「你好」/),
    ).toBeInTheDocument();
    expect((screen.getByLabelText('运营助手输入框') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByRole('button', { name: /发送/ })).toBeDisabled();

    // 关闭再打开：本次页面内的消息仍保留
    fireEvent.click(screen.getByRole('button', { name: /运营助手/ }));
    await waitFor(() => {
      expect(document.querySelector('.ant-drawer-open')).toBeNull();
    });
    await openAssistant();
    expect(
      screen.getByText(/演示模式：已收到「你好」/),
    ).toBeInTheDocument();
  });

  it('打开时加载历史对话', async () => {
    // 先通过 mock API 造两条历史
    const { sendConsoleAgentMessage } = await import('../src/mock/console-agent.ts');
    await sendConsoleAgentMessage({ text: '历史问题' });
    const { unmount } = await renderPatients();
    await openAssistant();
    expect(
      await screen.findByText(/演示模式：已收到「历史问题」/),
    ).toBeInTheDocument();
    unmount();
  });

  it('Enter 发送、Shift+Enter 不发送；空白不能发送', async () => {
    await renderPatients();
    const input = await openAssistant();
    fireEvent.change(input, { target: { value: '键盘发送' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(screen.queryByText(/演示模式：已收到「键盘发送」/)).not.toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(
      await screen.findByText(/演示模式：已收到「键盘发送」/),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('运营助手输入框'), {
      target: { value: '   ' },
    });
    expect(screen.getByRole('button', { name: /发送/ })).toBeDisabled();
  });

  it('busy/timeout/error/empty 状态显示可读提示，不渲染空气泡', async () => {
    await renderPatients();
    await openAssistant();
    await sendMessage('模拟忙碌');
    expect(await screen.findByText('上一条还在处理，请稍后重试')).toBeInTheDocument();
    await sendMessage('模拟超时');
    expect(await screen.findByText('回复超时，请稍后重试')).toBeInTheDocument();
    await sendMessage('模拟错误');
    expect(await screen.findByText('管理助手暂时不可用，请稍后重试')).toBeInTheDocument();
    await sendMessage('模拟空');
    expect(await screen.findByText('没有生成回复，请换个说法再试')).toBeInTheDocument();
    // 不应出现 undefined / 空气泡
    expect(screen.queryByText('undefined')).not.toBeInTheDocument();
  });

  it('请求失败时保留输入并显示错误，不丢已有历史', async () => {
    await renderPatients();
    await openAssistant();
    await sendMessage('先来一条正常消息');
    expect(
      await screen.findByText(/演示模式：已收到「先来一条正常消息」/),
    ).toBeInTheDocument();

    await sendMessage('模拟网络错误');
    expect(
      await screen.findByText('连不上服务，请检查网络或确认后端已启动'),
    ).toBeInTheDocument();
    expect((screen.getByLabelText('运营助手输入框') as HTMLTextAreaElement).value).toBe(
      '模拟网络错误',
    );
    expect(
      screen.getByText(/演示模式：已收到「先来一条正常消息」/),
    ).toBeInTheDocument();

    // 模拟 503/502 服务不可用
    fireEvent.change(screen.getByLabelText('运营助手输入框'), {
      target: { value: '模拟服务不可用' },
    });
    fireEvent.click(screen.getByRole('button', { name: /发送/ }));
    expect(await screen.findByText('管理 Agent 未启用')).toBeInTheDocument();
    expect(
      screen.getByText(/演示模式：已收到「先来一条正常消息」/),
    ).toBeInTheDocument();
  });
});

describe('能力边界引导', () => {
  it('空状态展示三组能力、示例问法与暂不支持边界，并常驻简短提示', async () => {
    await renderPatients();
    await openAssistant();

    expect(await screen.findByText('还没有对话')).toBeInTheDocument();
    expect(screen.getByText('查询')).toBeInTheDocument();
    expect(screen.getByText('办理')).toBeInTheDocument();
    expect(screen.getByText('其他')).toBeInTheDocument();
    expect(
      screen.getByText('都会先弹出确认卡，不会直接执行'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /查一下叫「雁过留声」的患者/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /把我的微信客户「张阿姨」设为客户/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /立即扫描客户群/ })).toBeInTheDocument();
    expect(screen.getByText(/暂不支持：医疗建议/)).toBeInTheDocument();
    expect(
      screen.getByText(/当前支持查询患者、服务群、微信客户/),
    ).toBeInTheDocument();
  });

  it('点击示例只填入输入框并聚焦，不自动发送', async () => {
    await renderPatients();
    const input = await openAssistant();
    vi.mocked(consoleAgentMock.sendConsoleAgentMessage).mockClear();

    fireEvent.click(
      await screen.findByRole('button', { name: /立即扫描客户群/ }),
    );
    await waitFor(() => {
      expect((screen.getByLabelText('运营助手输入框') as HTMLTextAreaElement).value).toBe(
        '立即扫描客户群',
      );
    });
    expect(consoleAgentMock.sendConsoleAgentMessage).not.toHaveBeenCalled();
    expect(screen.queryByText(/演示模式/)).not.toBeInTheDocument();
    await waitFor(() => {
      expect(input).toHaveFocus();
    });
  });

  it('打开患者详情后，placeholder 与示例使用当前患者', async () => {
    await renderPatients();
    fireEvent.click(await screen.findByText('刘先生'));
    await screen.findByRole('tab', { name: '记忆' });
    await openAssistant();

    expect(screen.getByLabelText('运营助手输入框')).toHaveAttribute(
      'placeholder',
      '输入消息，例如：把「刘先生」移出客户 Agent',
    );
    expect(
      screen.getByRole('button', { name: /把「刘先生」移出客户 Agent/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /查一下「刘先生」的患者/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /看看「刘先生」的档案摘要/ }),
    ).toBeInTheDocument();
  });

  it('能力说明弹窗可打开、选择示例并关闭', async () => {
    await renderPatients();
    await openAssistant();

    fireEvent.click(screen.getByRole('button', { name: '能力说明' }));
    const modalTitle = await screen.findByText('运营助手能力说明');
    const dialog = modalTitle.closest('.ant-modal') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    expect(within(dialog!).getByText(/暂不支持：医疗建议/)).toBeInTheDocument();
    expect(within(dialog!).getByText('都会先弹出确认卡，不会直接执行')).toBeInTheDocument();

    fireEvent.click(within(dialog!).getByRole('button', { name: /立即扫描客户群/ }));
    await waitFor(() => {
      expect((screen.getByLabelText('运营助手输入框') as HTMLTextAreaElement).value).toBe(
        '立即扫描客户群',
      );
    });
    await waitFor(() => {
      expect(screen.queryByText('运营助手能力说明')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '能力说明' }));
    const modalTitle2 = await screen.findByText('运营助手能力说明');
    const dialog2 = modalTitle2.closest('.ant-modal') as HTMLElement | null;
    expect(dialog2).not.toBeNull();
    fireEvent.click(within(dialog2!).getByRole('button', { name: '知道了' }));
    await waitFor(() => {
      expect(screen.queryByText('运营助手能力说明')).not.toBeInTheDocument();
    });
  });
});

describe('待确认操作卡片', () => {
  it('带当前患者上下文生成移除操作，确认后列表刷新并关闭当前详情', async () => {
    await renderPatients();
    // 打开「刘先生」详情（pat_02）
    fireEvent.click(await screen.findByText('刘先生'));
    expect(await screen.findByRole('tab', { name: '记忆' })).toBeInTheDocument();

    await openAssistant();
    await sendMessage('把刘先生移出客户 Agent');
    const card = await screen.findByTestId(/console-agent-action-/);
    expect(within(card).getByText('把「刘先生」移出客户 Agent')).toBeInTheDocument();
    expect(within(card).getByText(/移出后不再为他生成草稿/)).toBeInTheDocument();
    expect(within(card).getByText(/对象：刘先生/)).toBeInTheDocument();
    expect(within(card).getByText('待确认')).toBeInTheDocument();
    const confirmButton = within(card).getByRole('button', { name: '移出客户 Agent' });
    expect(confirmButton).not.toBeDisabled();
    expect(within(card).getByRole('button', { name: /保\s*留/ })).toBeInTheDocument();
    // 确认前患者还在
    expect((await listPatients({ q: '刘先生' })).items).toHaveLength(1);

    fireEvent.click(confirmButton);
    expect(await within(card).findByText('已执行')).toBeInTheDocument();
    expect(
      await within(card).findByText(/已从客户 Agent 移除「刘先生」，历史记录保留/),
    ).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '移出客户 Agent' })).toBeDisabled();
    expect(within(card).getByRole('button', { name: /保\s*留/ })).toBeDisabled();
    // 列表刷新：刘先生从 mock 患者列表消失
    await waitFor(async () => {
      expect((await listPatients({ q: '刘先生' })).items).toHaveLength(0);
    });
    // 当前打开的详情抽屉关闭
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: '记忆' })).not.toBeInTheDocument();
    });
  });

  it('点击「保留」取消操作：显示已保留，不删除患者', async () => {
    await renderPatients();
    await openAssistant();
    await sendMessage('把张女士移出客户 Agent');
    const card = await screen.findByTestId(/console-agent-action-/);
    fireEvent.click(within(card).getByRole('button', { name: /保\s*留/ }));
    expect(await within(card).findByText('已保留')).toBeInTheDocument();
    expect(within(card).getByText('已保留，未执行操作')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '移出客户 Agent' })).toBeDisabled();
    expect((await listPatients({ q: '张女士' })).items).toHaveLength(1);
  });

  it('设为客户操作卡：标题/按钮文案正确，确认后显示结果', async () => {
    await renderPatients();
    await openAssistant();
    await sendMessage('把这个微信客户设为客户');
    const card = await screen.findByTestId(/console-agent-action-/);
    expect(within(card).getByText('把「糖友-张阿姨」设为客户')).toBeInTheDocument();
    expect(within(card).getByText(/对象：糖友-张阿姨 · 尾号 …demo01/)).toBeInTheDocument();
    const confirm = within(card).getByRole('button', { name: '设为客户' });
    expect(within(card).getByRole('button', { name: /保\s*留/ })).toBeInTheDocument();
    fireEvent.click(confirm);
    expect(await within(card).findByText('已执行')).toBeInTheDocument();
    expect(await within(card).findByText('已设为客户「糖友-张阿姨」')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '设为客户' })).toBeDisabled();
  });

  it('重复点击确认按钮只提交一次', async () => {
    await renderPatients();
    await openAssistant();
    await sendMessage('把张女士移出客户 Agent');
    const card = await screen.findByTestId(/console-agent-action-/);
    vi.mocked(consoleAgentMock.confirmConsoleAgentAction).mockClear();
    const button = within(card).getByRole('button', { name: '移出客户 Agent' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await within(card).findByText('已执行')).toBeInTheDocument();
    expect(consoleAgentMock.confirmConsoleAgentAction).toHaveBeenCalledTimes(1);
  });

  it('冲突：确认前患者被移出 → 显示需重新发起，不崩溃', async () => {
    await renderPatients();
    await openAssistant();
    await sendMessage('把张女士移出客户 Agent');
    const card = await screen.findByTestId(/console-agent-action-/);
    // 确认前患者在后台被移出（变更目标状态）
    await removePatientFromAgent('pat_01');
    fireEvent.click(within(card).getByRole('button', { name: '移出客户 Agent' }));
    expect(await within(card).findByText('需重新发起')).toBeInTheDocument();
    expect(within(card).getByText('客户状态已变化，请重新发起')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '移出客户 Agent' })).toBeDisabled();
  });

  it('过期：卡片显示已过期且不能确认', async () => {
    await renderPatients();
    await openAssistant();
    await sendMessage('把张女士移出客户 Agent');
    const card = await screen.findByTestId(/console-agent-action-/);
    const realNow = Date.now;
    const future = realNow() + 11 * 60_000;
    vi.spyOn(Date, 'now').mockImplementation(() => future);
    fireEvent.click(within(card).getByRole('button', { name: '移出客户 Agent' }));
    expect(await within(card).findByText('已过期')).toBeInTheDocument();
    expect(within(card).getByText('操作已过期，请重新发起')).toBeInTheDocument();
    vi.spyOn(Date, 'now').mockImplementation(realNow);
    expect(within(card).getByRole('button', { name: '移出客户 Agent' })).toBeDisabled();
    expect((await listPatients({ q: '张女士' })).items).toHaveLength(1);
  });

  it('接口返回 404/失败：卡片进入执行失败并显示可读错误', async () => {
    await renderPatients();
    await openAssistant();
    await sendMessage('把张女士移出客户 Agent');
    const card = await screen.findByTestId(/console-agent-action-/);
    // 模拟服务端 action 不存在（例如已过期清理 / 被其他账号处理）
    resetConsoleAgentMock();
    fireEvent.click(within(card).getByRole('button', { name: '移出客户 Agent' }));
    expect(await within(card).findByText('执行失败')).toBeInTheDocument();
    expect(within(card).getByText('待确认操作不存在')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: '移出客户 Agent' })).toBeDisabled();
  });
});
