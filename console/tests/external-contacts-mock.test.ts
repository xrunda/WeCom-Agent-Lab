import { beforeEach, describe, expect, it } from 'vitest';

import {
  convertExternalContacts,
  listExternalContacts,
  resetExternalContactsMock,
} from '../src/mock/external-contacts.ts';
import { listPatients, removePatientFromAgent, resetPatientsMock } from '../src/mock/patients.ts';

beforeEach(() => {
  resetExternalContactsMock();
  resetPatientsMock();
});

describe('微信客户 mock 数据', () => {
  it('列表带出已是客户 / 未转化状态', async () => {
    const result = await listExternalContacts();
    expect(result.advisorId).toBe('adv_01');
    expect(result.items.find((item) => item.externalUserId === 'wm_demo_zhang')).toMatchObject({
      converted: true,
      patientId: 'pat_01',
    });
    expect(result.items.find((item) => item.externalUserId === 'wm_demo_chen')).toMatchObject({
      converted: false,
    });
  });

  it('设为客户后变成已转化，重复设为客户复用同一患者', async () => {
    const first = await convertExternalContacts(['wm_demo_chen']);
    expect(first.converted).toHaveLength(1);
    expect(first.converted[0]).toMatchObject({
      externalUserId: 'wm_demo_chen',
      created: true,
      patientName: '陈先生（朋友介绍）',
    });
    const second = await convertExternalContacts(['wm_demo_chen']);
    expect(second.converted[0]).toMatchObject({
      patientId: first.converted[0]!.patientId,
      created: false,
    });
    const listed = await listExternalContacts();
    expect(listed.items.find((item) => item.externalUserId === 'wm_demo_chen')?.converted).toBe(
      true,
    );
  });

  it('不存在的联系人进入 skipped', async () => {
    const result = await convertExternalContacts(['wm_not_exist']);
    expect(result.converted).toHaveLength(0);
    expect(result.skipped).toEqual([{ externalUserId: 'wm_not_exist', reason: 'NOT_CONTACT' }]);
  });
});


describe('从客户 Agent 移除 mock', () => {
  it('移除后患者列表不再展示，重复移除返回 404', async () => {
    await removePatientFromAgent('pat_01');
    const listed = await listPatients({ pageSize: 100 });
    expect(listed.items.some((patient) => patient.id === 'pat_01')).toBe(false);
    await expect(removePatientFromAgent('pat_01')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
