import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GroupCatalog, type GroupCatalogOptions } from '../tools/archive-gateway/groups.ts';

interface Page {
  errcode?: number;
  group_chat_list?: Array<{ chat_id?: string; status?: number }>;
  next_cursor?: string;
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'archive-gateway-groups-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function catalog(
  statePath: string,
  pages: Record<string, Page>,
  options: {
    now?: () => number;
    detail?: NonNullable<GroupCatalogOptions['getDetail']>;
  } = {},
): GroupCatalog {
  return new GroupCatalog({
    corpId: 'corp',
    contactSecret: 'secret',
    statePath,
    now: options.now ?? (() => 1_000),
    listPage: async (cursor) => pages[cursor] ?? { errcode: 0, group_chat_list: [] },
    getDetail:
      options.detail ??
      (async () => ({
        errcode: 0,
        group_chat: {
          chat_id: 'wrA',
          name: '测试群',
          owner: 'LiGuang',
          create_time: 1_790_000_000,
          member_list: [
            { userid: 'LiGuang', type: 1, name: '李光', join_time: 1_790_000_100 },
            {
              userid: 'wm1',
              type: 2,
              name: '客户备注',
              group_nickname: '群昵称',
              join_time: 1_790_000_200,
              join_scene: 1,
            },
          ],
        },
      })),
  });
}

test('同一实例第二次扫描：老群 firstSeenAt 不变，新群计为新增', async () => {
  await withTempDir(async (dir) => {
    let now = 1_000;
    const pages: Record<string, Page> = {
      '': { errcode: 0, group_chat_list: [{ chat_id: 'wrA', status: 1 }] },
    };
    const c = catalog(join(dir, 'groups.json'), pages, { now: () => now });

    await c.refresh();
    now = 2_000;
    pages[''] = {
      errcode: 0,
      group_chat_list: [
        { chat_id: 'wrA', status: 1 },
        { chat_id: 'wrB', status: 0 },
      ],
    };
    const second = await c.refresh();
    assert.equal(second.listed, 2);
    assert.equal(second.added, 1);

    const byId = new Map(c.snapshot().groups.map((g) => [g.chatId, g]));
    assert.equal(byId.get('wrA')?.firstSeenAt, 1_000);
    assert.equal(byId.get('wrA')?.lastSeenAt, 2_000);
    assert.equal(byId.get('wrA')?.status, 1);
    assert.equal(byId.get('wrB')?.firstSeenAt, 2_000);

    assert.deepEqual(
      c.snapshot(1_500).groups.map((g) => g.chatId),
      ['wrB'],
    );
  });
});

test('扫描按 next_cursor 翻页，并忽略非法 chat_id', async () => {
  await withTempDir(async (dir) => {
    const pages: Record<string, Page> = {
      '': {
        errcode: 0,
        group_chat_list: [{ chat_id: 'wrA' }, { chat_id: 'bad id!' }],
        next_cursor: 'p2',
      },
      p2: { errcode: 0, group_chat_list: [{ chat_id: 'wrB' }] },
    };
    const c = catalog(join(dir, 'groups.json'), pages);
    const result = await c.refresh();
    assert.equal(result.listed, 2);
    assert.deepEqual(c.snapshot().groups.map((g) => g.chatId).sort(), ['wrA', 'wrB']);
  });
});

test('列表接口失败时保留旧快照，不把 scannedAt 清零', async () => {
  await withTempDir(async (dir) => {
    let now = 1_000;
    const pages: Record<string, Page> = {
      '': { errcode: 0, group_chat_list: [{ chat_id: 'wrA' }] },
    };
    const c = catalog(join(dir, 'groups.json'), pages, { now: () => now });
    await c.refresh();
    assert.equal(c.snapshot().scannedAt, 1_000);

    now = 2_000;
    pages[''] = { errcode: 60020 };
    const failed = await c.refresh();
    assert.equal(failed.listed, 0);
    assert.equal(c.snapshot().scannedAt, 1_000);
    assert.equal(c.snapshot().count, 1);
  });
});

test('firstSeenAt 落盘，重启后不把老群当新增', async () => {
  await withTempDir(async (dir) => {
    const statePath = join(dir, 'groups.json');
    const pages: Record<string, Page> = {
      '': { errcode: 0, group_chat_list: [{ chat_id: 'wrA' }] },
    };
    let now = 1_000;
    const first = catalog(statePath, pages, { now: () => now });
    await first.refresh();

    now = 5_000;
    const second = catalog(statePath, pages, { now: () => now });
    await second.start();
    second.stop();

    const snapshot = second.snapshot();
    assert.equal(snapshot.count, 1);
    assert.equal(snapshot.groups[0]?.firstSeenAt, 1_000);
    assert.equal(snapshot.groups[0]?.lastSeenAt, 5_000);

    const raw = JSON.parse(await readFile(statePath, 'utf8')) as { version: number };
    assert.equal(raw.version, 1);
  });
});

test('群详情解析：create_time 秒转毫秒，外部成员用 group_nickname', async () => {
  await withTempDir(async (dir) => {
    const c = catalog(join(dir, 'groups.json'), {});
    const detail = await c.detail('wrA');
    assert.equal(detail.name, '测试群');
    assert.equal(detail.owner, 'LiGuang');
    assert.equal(detail.createdAt, 1_790_000_000_000);
    assert.equal(detail.members.length, 2);
    assert.deepEqual(detail.members[1], {
      userId: 'wm1',
      name: '群昵称',
      isExternal: true,
      joinedAt: 1_790_000_200_000,
      joinScene: 1,
    });
    assert.equal(detail.members[0]?.isExternal, false);
    assert.equal(detail.members[0]?.name, '李光');
  });
});

test('群详情 10 分钟内走缓存；非法 chat_id 直接 400', async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const c = catalog(join(dir, 'groups.json'), {}, {
      detail: async () => {
        calls += 1;
        return { errcode: 0, group_chat: { chat_id: 'wrA', name: '群' } };
      },
    });
    await c.detail('wrA');
    await c.detail('wrA');
    assert.equal(calls, 1);
    await assert.rejects(() => c.detail('bad id'), /BAD_CHAT_ID/);
  });
});

test('详情接口 errcode 非 0 时返回 GROUP_API_ERROR', async () => {
  await withTempDir(async (dir) => {
    const c = catalog(join(dir, 'groups.json'), {}, {
      detail: async () => ({ errcode: 90501 }),
    });
    await assert.rejects(() => c.detail('wrA'), /GROUP_API_ERROR/);
  });
});

test('缺少客户联系凭据时 enabled=false：快照为空，详情 503', async () => {
  const c = new GroupCatalog({ statePath: join(tmpdir(), 'unused-groups.json') });
  assert.equal(c.enabled, false);
  assert.deepEqual(c.snapshot(), { scannedAt: 0, count: 0, groups: [] });
  await assert.rejects(() => c.detail('wrA'), /GROUP_API_DISABLED/);
});

test('token 缓存：两次刷新只取一次 access_token', async () => {
  await withTempDir(async (dir) => {
    let tokenCalls = 0;
    let listCalls = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/gettoken')) {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: 't', expires_in: 7200 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      listCalls += 1;
      return new Response(JSON.stringify({ errcode: 0, group_chat_list: [{ chat_id: 'wrA' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const c = new GroupCatalog({
      corpId: 'corp',
      contactSecret: 'secret',
      statePath: join(dir, 'groups.json'),
      now: () => 1_000,
      fetchImpl,
    });
    await c.refresh();
    await c.refresh();
    assert.equal(tokenCalls, 1);
    assert.equal(listCalls, 2);
  });
});
