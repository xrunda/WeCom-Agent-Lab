/**
 * 运营助手能力边界与示例问法（OPS-M1 / #334）。
 *
 * 这里是前端唯一的能力展示清单：新增/调整管理工具时同步更新，
 * 空状态、能力说明弹窗与输入框 placeholder 共用同一份数据。
 */
import type { ConsoleAgentPageContext } from '../../mock/console-agent.ts';

export interface ConsoleAgentCapabilityExample {
  /** 短标签，例如「查患者」 */
  label: string;
  /** 可直接填入输入框的示例问法 */
  text: string;
}

export interface ConsoleAgentCapabilityGroup {
  id: string;
  title: string;
  /** 分组补充说明，例如写操作需要确认 */
  note?: string;
  examples: ConsoleAgentCapabilityExample[];
}

export const CONSOLE_AGENT_UNSUPPORTED_BOUNDARY =
  '暂不支持：医疗建议、直接给患者发消息、修改知识库/规则/话术等。';

export const CONSOLE_AGENT_SHORT_HINT =
  '当前支持查询患者、服务群、微信客户，以及需确认的移出客户 Agent、设为客户操作。';

function patientLabel(pageContext?: ConsoleAgentPageContext): string {
  const name = pageContext?.patientName?.trim();
  return name ? `「${name}」` : '「雁过留声」';
}

export function buildConsoleAgentCapabilityGroups(
  pageContext?: ConsoleAgentPageContext,
): ConsoleAgentCapabilityGroup[] {
  const patient = patientLabel(pageContext);
  const hasPatient = Boolean(pageContext?.patientName?.trim());
  return [
    {
      id: 'query',
      title: '查询',
      examples: [
        {
          label: '查患者',
          text: hasPatient ? `查一下${patient}的患者` : `查一下叫${patient}的患者`,
        },
        {
          label: '看档案',
          text: `看看${patient}的档案摘要`,
        },
        {
          label: '查服务群',
          text: '列出正在服务的群',
        },
        {
          label: '查微信客户',
          text: '查一下我的微信客户「张阿姨」',
        },
      ],
    },
    {
      id: 'actions',
      title: '办理',
      note: '都会先弹出确认卡，不会直接执行',
      examples: [
        {
          label: '移出客户 Agent',
          text: `把${patient}移出客户 Agent`,
        },
        {
          label: '设为客户',
          text: '把我的微信客户「张阿姨」设为客户',
        },
      ],
    },
    {
      id: 'other',
      title: '其他',
      examples: [
        {
          label: '扫描客户群',
          text: '立即扫描客户群',
        },
      ],
    },
  ];
}

export function buildConsoleAgentInputPlaceholder(
  pageContext?: ConsoleAgentPageContext,
): string {
  const name = pageContext?.patientName?.trim();
  if (name) return `输入消息，例如：把「${name}」移出客户 Agent`;
  return '输入消息，例如：查一下叫「雁过留声」的患者';
}
