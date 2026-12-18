import test from 'node:test';
import assert from 'node:assert/strict';

import { observeServiceGroup, setupPatient, setupRuntime } from './p1-helpers.ts';

test('微信客户设为客户：建患者 + 合成单聊通道 + 单聊可路由', () => {
  const h = setupPatient();
  const result = h.service.convertExternalContact({
    externalUserId: 'woCust1',
    advisorId: 'adv_1',
    nickname: '张女士',
    remark: '张阿姨',
    avatar: 'https://example.test/a.png',
  });

  assert.equal(result.created, true);
  assert.equal(result.patient.externalUserId, 'woCust1');
  assert.equal(result.patient.nickname, '张女士');
  assert.equal(result.patient.remark, '张阿姨');
  assert.equal(result.patient.displayName, '张阿姨');
  assert.equal(result.patient.identityStatus, 'confirmed');
  assert.equal(result.patient.identitySource, 'manual');
  assert.equal(result.patient.advisorId, 'adv_1');

  const dmGroups = h.service.listGroups().filter((group) => group.kind === 'dm');
  assert.equal(dmGroups.length, 1);
  const group = dmGroups[0]!;
  assert.equal(group.roomId, `dm:${result.patient.id}`);
  assert.equal(group.status, 'serving');
  assert.equal(group.advisorId, 'adv_1');

  // wo 前缀的单聊外部联系人也要识别成外部成员、且身份是本人
  const speaker = h.service.resolveSpeaker(group, 'woCust1');
  assert.equal(speaker.isExternal, true);
  assert.equal(speaker.role, 'self');
  assert.equal(speaker.displayName, '张阿姨');

  const decision = h.service.routeInbound({
    msgid: 'm_dm_1',
    roomId: group.roomId,
    from: 'woCust1',
    text: '今早吃了热汤面',
    msgtime: h.clock.now(),
    channel: 'dm',
  });
  assert.equal(decision.action, 'turn');
  assert.equal(decision.patientId, result.patient.id);
});

test('重复设为客户复用同一患者与同一单聊通道', () => {
  const h = setupPatient();
  const first = h.service.convertExternalContact({ externalUserId: 'wmCust2', advisorId: 'adv_1' });
  const second = h.service.convertExternalContact({
    externalUserId: 'wmCust2',
    advisorId: 'adv_1',
    nickname: '王女士',
  });

  assert.equal(second.created, false);
  assert.equal(second.patient.id, first.patient.id);
  assert.equal(second.patient.nickname, '王女士');
  const dmGroups = h.service.listGroups().filter((group) => group.kind === 'dm');
  assert.equal(dmGroups.length, 1);
  assert.equal(dmGroups[0]!.roomId, `dm:${first.patient.id}`);
});

test('已有 serving 服务群的患者不额外建单聊通道', () => {
  const h = setupPatient();
  const group = observeServiceGroup(h, { status: 'serving', advisorId: 'adv_1' });
  const decision = h.service.routeInbound({
    msgid: 'm1',
    roomId: group.roomId,
    from: 'wm_patient',
    text: '你好',
    msgtime: h.clock.now(),
  });
  assert.equal(decision.action, 'turn');
  const patientId = decision.patientId!;

  const result = h.service.convertExternalContact({ externalUserId: 'wm_patient', advisorId: 'adv_1' });
  assert.equal(result.patient.id, patientId);
  assert.equal(result.created, false);
  assert.equal(h.service.listGroups().filter((item) => item.kind === 'dm').length, 0);
});

test('单聊消息经合成通道进 Agent 回合，草稿带 channel=dm 与 dmCustomerId', async () => {
  const h = setupRuntime();
  const converted = h.service.convertExternalContact({
    externalUserId: 'woCust3',
    advisorId: 'adv_1',
    nickname: '李叔',
  });
  const group = h.service.listGroups().find((item) => item.kind === 'dm');
  assert.ok(group);

  h.sessions.onPrompt = async (sessionId) => {
    await h.runtime.replyDraft(sessionId, {
      body: '早餐吃了包子和豆浆，挺规律，继续这样吃。',
      inboundSummary: '早餐吃了包子和豆浆',
      riskLevel: 'low',
      citedMemoryIds: [],
      citedKnowledgeIds: [],
    });
  };

  const routed = h.runtime.routeInbound({
    msgid: 'm_dm_rt',
    roomId: group.roomId,
    from: 'woCust3',
    text: '早餐吃了包子和豆浆',
    msgtime: h.clock.now(),
    channel: 'dm',
  });
  assert.equal(routed.handled, true);
  assert.equal(routed.decision.action, 'turn');

  h.clock.advance(31_000);
  await h.runtime.flushDue();

  assert.equal(h.bridge.enqueued.length, 1);
  const draft = h.bridge.enqueued[0]!;
  assert.equal(draft.groupRoomId, group.roomId);
  assert.equal(draft.groupName, '李叔');
  assert.equal(draft.customerId, 'woCust3');
  assert.equal(draft.channel, 'dm');
  assert.equal(draft.dmCustomerId, 'woCust3');
  assert.equal(draft.inboundSummary, '（单聊）早餐吃了包子和豆浆');
  assert.equal(draft.patientId, converted.patient.id);
});

test('从客户 Agent 移除：软删除患者并停用合成单聊通道，可重新设为客户', () => {
  const h = setupPatient();
  const first = h.service.convertExternalContact({
    externalUserId: 'woCustCancel',
    advisorId: 'adv_1',
    nickname: '待取消',
  });
  const dm = h.service.listGroups().find((group) => group.kind === 'dm');
  assert.ok(dm);

  const cancelled = h.service.removePatientFromAgent(first.patient.id);
  assert.equal(cancelled.status, 'archived');
  assert.ok(cancelled.deletedAt !== undefined);
  assert.equal(h.service.listGroups().some((group) => group.kind === 'dm'), false);
  assert.deepEqual(h.service.groupIdsFor(first.patient.id), []);

  // 软删除后无法再路由
  const decision = h.service.routeInbound({
    msgid: 'm_cancel_1',
    roomId: dm.roomId,
    from: 'woCustCancel',
    text: '还在吗',
    msgtime: h.clock.now(),
    channel: 'dm',
  });
  assert.equal(decision.action, 'ignore');

  // 同一外部联系人可以重新设为客户，建新患者与新通道
  const again = h.service.convertExternalContact({
    externalUserId: 'woCustCancel',
    advisorId: 'adv_1',
    nickname: '待取消',
  });
  assert.equal(again.created, true);
  assert.notEqual(again.patient.id, first.patient.id);
  assert.equal(again.patient.status, 'serving');
  assert.equal(h.service.listGroups().filter((group) => group.kind === 'dm').length, 1);
});

test('移除不要求患者有外部联系人 id', () => {
  const h = setupPatient();
  const manual = h.service.createPatient({ displayName: '手工档' });
  const removed = h.service.removePatientFromAgent(manual.id);
  assert.equal(removed.status, 'archived');
  assert.ok(removed.deletedAt !== undefined);
});
