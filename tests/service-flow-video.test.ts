import assert from 'node:assert/strict';
import test from 'node:test';

import { archiveMediaId, isVideoFramePath, serviceFlowDetail } from '../src/p1/console-views.ts';
import { videoPath } from '../src/p1/merge.ts';
import type { InboundMessage } from '../src/p1/types.ts';
import { makeDraft, setup } from './helpers.ts';

const message = (overrides: Partial<InboundMessage>): InboundMessage => ({
  msgid: 'msg_1',
  roomId: 'room_1',
  from: 'c1',
  text: '',
  msgtime: 1_700_000_000_000,
  ...overrides,
});

test('视频关键帧按 -fN.jpg 命名识别，普通图片不算', () => {
  assert.equal(isVideoFramePath('/media/room/8017_1796_external-f1.jpg'), true);
  assert.equal(isVideoFramePath('/media/room/8017_1796_external-f2.JPG'), true);
  assert.equal(isVideoFramePath('/media/room/8017_1796_external.jpg'), false);
  assert.equal(isVideoFramePath('/media/room/8017_1796_external-f2.mp4'), false);
});

test('一批消息里最多取一段视频原件', () => {
  const messages = [
    message({ msgid: 'm1', mediaPath: '/media/m1.jpg' }),
    message({ msgid: 'm2', videoPath: '/media/m2.mp4', framePaths: ['/media/m2-f1.jpg'] }),
    message({ msgid: 'm3', videoPath: '/media/m3.mp4' }),
  ];
  assert.equal(videoPath(messages), '/media/m2.mp4');
  assert.equal(videoPath([message({})]), undefined);
});

test('视频草稿的详情带原视频和关键帧标记', () => {
  const draft = makeDraft({
    mediaIds: ['/media/m2-f1.jpg', '/media/m2-f2.jpg'],
    videoPath: '/media/m2.mp4',
    mediaKinds: ['meal'],
  });
  const detail = serviceFlowDetail(draft, {
    patients: [],
    groups: [{ id: 'g1', roomId: 'room_1', name: '群 1', demo: false }],
    bindings: [],
    advisors: [],
  });

  assert.equal(detail.video?.id, archiveMediaId('/media/m2.mp4'));
  assert.equal(detail.video?.label, '原始视频');
  assert.equal(detail.media.length, 2);
  assert.equal(detail.media[0]?.frame, true);
  assert.equal(detail.media[0]?.kind, 'meal');
});

test('普通图片草稿没有视频字段', () => {
  const draft = makeDraft({ mediaIds: ['/media/m1.jpg'], mediaKinds: ['image'] });
  const detail = serviceFlowDetail(draft, {
    patients: [],
    groups: [{ id: 'g1', roomId: 'room_1', name: '群 1', demo: false }],
    bindings: [],
    advisors: [],
  });
  assert.equal(detail.video, null);
  assert.equal(detail.media[0]?.frame, undefined);
});

test('草稿入队时视频原件路径随草稿落库', () => {
  const { service, store } = setup();
  service.addAdvisor({ id: 'a1', name: '顾问', chatId: 'chat_a1' });
  service.bindGroup({ roomId: 'room_1', name: '群 1', advisorId: 'a1' });
  const draft = service.enqueueDraft({
    advisorId: 'a1',
    groupRoomId: 'room_1',
    customerId: 'c1',
    customerName: '客户 1',
    inboundMessageId: 'm2',
    inboundSummary: '客户发来视频',
    mediaIds: ['/media/m2-f1.jpg'],
    videoPath: '/media/m2.mp4',
    body: '这是回复给客户的正文内容，足够长以便匹配。',
  });
  assert.equal(store.getDraft(draft.id)?.videoPath, '/media/m2.mp4');
});
