/**
 * 「微信客户」页的数据层：当前登录企微账号名下的个人微信客户（外部联系人）
 * 与「设为客户」动作。真实模式走 /zhiban/api 下的 /external-contacts 接口；
 * mock 模式使用本地演示数据。
 */
import { ApiError, apiRequest, isMockMode } from './http.ts';

export interface ExternalContact {
  externalUserId: string;
  name: string | null;
  remark: string | null;
  avatar: string | null;
  converted: boolean;
  patientId: string | null;
  patientName: string | null;
}

export interface ExternalContactListResult {
  items: ExternalContact[];
  /** 当前账号对应的顾问 id；未绑定顾问身份时为 null */
  advisorId: string | null;
}

export interface ConvertExternalContactsResult {
  converted: Array<{
    externalUserId: string;
    patientId: string;
    patientName: string;
    created: boolean;
  }>;
  skipped: Array<{ externalUserId: string; reason: string }>;
}

const seedContacts: ExternalContact[] = [
  {
    externalUserId: 'wm_demo_zhang',
    name: '张女士',
    remark: '糖友-张女士',
    avatar: null,
    converted: true,
    patientId: 'pat_01',
    patientName: '张女士',
  },
  {
    externalUserId: 'wm_demo_chen',
    name: '陈先生',
    remark: '陈先生（朋友介绍）',
    avatar: null,
    converted: false,
    patientId: null,
    patientName: null,
  },
  {
    externalUserId: 'wm_demo_lin',
    name: '林阿姨',
    remark: null,
    avatar: null,
    converted: false,
    patientId: null,
    patientName: null,
  },
];

let contactsState: ExternalContact[] | null = null;
let convertSeq = 0;

function readContacts(): ExternalContact[] {
  if (!contactsState) contactsState = seedContacts.map((item) => ({ ...item }));
  return contactsState;
}

export function resetExternalContactsMock(): void {
  contactsState = null;
  convertSeq = 0;
}

export async function listExternalContacts(): Promise<ExternalContactListResult> {
  if (!isMockMode) return apiRequest<ExternalContactListResult>('/external-contacts');
  return { items: readContacts().map((item) => ({ ...item })), advisorId: 'adv_01' };
}

export async function convertExternalContacts(
  externalUserIds: string[],
): Promise<ConvertExternalContactsResult> {
  if (!isMockMode) {
    return apiRequest<ConvertExternalContactsResult>('/external-contacts/convert', {
      method: 'POST',
      body: JSON.stringify({ externalUserIds }),
    });
  }
  const ids = [...new Set(externalUserIds)];
  if (ids.length === 0) {
    throw new ApiError('VALIDATION_FAILED', '请选择要转为客户的微信联系人', 422);
  }
  const result: ConvertExternalContactsResult = { converted: [], skipped: [] };
  const state = readContacts();
  for (const id of ids) {
    const contact = state.find((item) => item.externalUserId === id);
    if (!contact) {
      result.skipped.push({ externalUserId: id, reason: 'NOT_CONTACT' });
      continue;
    }
    const wasConverted = contact.converted;
    if (!wasConverted) {
      contact.converted = true;
      contact.patientId = `pat_mock_ext_${++convertSeq}`;
      contact.patientName =
        contact.remark?.trim() || contact.name?.trim() || `外部成员 ${id.slice(-6)}`;
    }
    result.converted.push({
      externalUserId: id,
      patientId: contact.patientId ?? '',
      patientName: contact.patientName ?? '',
      created: !wasConverted,
    });
  }
  return result;
}

