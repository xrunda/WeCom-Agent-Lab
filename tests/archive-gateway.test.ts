import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import {
  createGatewayServer,
  GatewayError,
  parseDumpOutput,
  parseMediaChunk,
  type GatewayConfig,
} from '../tools/archive-gateway/server.ts';

const TOKEN = 'test-token';

interface Harness {
  base: string;
  calls: string[][];
  close: () => Promise<void>;
}

async function start(
  run: (args: string[]) => Promise<string>,
  overrides: Partial<GatewayConfig> = {},
): Promise<Harness> {
  const calls: string[][] = [];
  const server = createGatewayServer({
    binaryPath: '/bin/archive_dump',
    privateKeyPath: '/tmp/private_key.pem',
    configPath: '/tmp/config.txt',
    token: TOKEN,
    logger: () => {},
    run: async (args) => {
      calls.push(args);
      return run(args);
    },
    ...overrides,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function auth(): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}` };
}

function dump(nextSeq: number, messages: unknown[]): string {
  return JSON.stringify({ nextSeq, count: messages.length, messages });
}

test('/health 不需要鉴权，且不暴露路径与凭据', async () => {
  const h = await start(async () => '{}');
  try {
    const res = await fetch(`${h.base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, groups: false });
  } finally {
    await h.close();
  }
});

test('缺少或错误的 Bearer token 返回 401，且不会调用 archive_dump', async () => {
  const h = await start(async () => '{}');
  try {
    const missing = await fetch(`${h.base}/messages?seq=0`);
    assert.equal(missing.status, 401);
    const wrong = await fetch(`${h.base}/messages?seq=0`, {
      headers: { authorization: 'Bearer nope' },
    });
    assert.equal(wrong.status, 401);
    assert.equal(h.calls.length, 0);
  } finally {
    await h.close();
  }
});

test('/messages 按 seq/limit 调 archive_dump 并原样返回明文', async () => {
  const messages = [{ msgid: 'm1', msgtype: 'text', text: { content: '你好' } }];
  const h = await start(async () => dump(42, messages));
  try {
    const res = await fetch(`${h.base}/messages?seq=7&limit=20`, { headers: auth() });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { nextSeq: number; messages: unknown[] };
    assert.equal(body.nextSeq, 42);
    assert.deepEqual(body.messages, messages);
    assert.deepEqual(h.calls, [['--json', '7', '20', '/tmp/private_key.pem', '/tmp/config.txt']]);
  } finally {
    await h.close();
  }
});

test('/messages 默认 seq=0、limit=100', async () => {
  const h = await start(async () => dump(1, []));
  try {
    const res = await fetch(`${h.base}/messages`, { headers: auth() });
    assert.equal(res.status, 200);
    assert.deepEqual(h.calls[0], ['--json', '0', '100', '/tmp/private_key.pem', '/tmp/config.txt']);
  } finally {
    await h.close();
  }
});

test('/messages 参数越界返回 400，不调用子进程', async () => {
  const h = await start(async () => dump(1, []), { maxLimit: 50 });
  try {
    for (const query of ['seq=-1', 'seq=abc', 'limit=0', 'limit=51', 'limit=1.5']) {
      const res = await fetch(`${h.base}/messages?${query}`, { headers: auth() });
      assert.equal(res.status, 400, query);
    }
    assert.equal(h.calls.length, 0);
  } finally {
    await h.close();
  }
});

test('archive_dump 输出不是 JSON 时返回 502，不吞成空列表', async () => {
  const h = await start(async () => 'not json');
  try {
    const res = await fetch(`${h.base}/messages`, { headers: auth() });
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: 'ARCHIVE_BAD_OUTPUT' });
  } finally {
    await h.close();
  }
});

test('/media 按 nextIndexbuf 连续分片并拼接为二进制', async () => {
  const chunks = [
    { data: Buffer.from('hello ').toString('base64'), isFinish: false, nextIndexbuf: 'idx1' },
    { data: Buffer.from('world').toString('base64'), isFinish: true, nextIndexbuf: '' },
  ];
  const h = await start(async (args) => {
    assert.equal(args[0], 'media');
    const indexbuf = args[2];
    const chunk = indexbuf === '' ? chunks[0] : chunks[1];
    return JSON.stringify(chunk);
  });
  try {
    const res = await fetch(`${h.base}/media?sdkfileid=SD_FILE_1`, { headers: auth() });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(await res.text(), 'hello world');
    assert.deepEqual(h.calls, [
      ['media', '--json', '', 'SD_FILE_1', '/tmp/config.txt'],
      ['media', '--json', 'idx1', 'SD_FILE_1', '/tmp/config.txt'],
    ]);
  } finally {
    await h.close();
  }
});

test('/media 缺少 sdkfileid 返回 400', async () => {
  const h = await start(async () => '{}');
  try {
    const res = await fetch(`${h.base}/media`, { headers: auth() });
    assert.equal(res.status, 400);
    assert.equal(h.calls.length, 0);
  } finally {
    await h.close();
  }
});

test('/media 超过 maxMediaBytes 时截断并停止继续拉取', async () => {
  let calls = 0;
  const h = await start(
    async () => {
      calls += 1;
      return JSON.stringify({
        data: Buffer.from('12345678').toString('base64'),
        isFinish: false,
        nextIndexbuf: `idx${calls}`,
      });
    },
    { maxMediaBytes: 5 },
  );
  try {
    let bytes = 0;
    try {
      const res = await fetch(`${h.base}/media?sdkfileid=SD_BIG`, { headers: auth() });
      bytes = (await res.arrayBuffer()).byteLength;
    } catch {
      // 服务端主动断开，客户端可能拿到部分数据或直接报 terminated
    }
    assert.ok(bytes <= 5, `实际 ${bytes} 字节`);
    assert.equal(calls, 1);
  } finally {
    await h.close();
  }
});

test('indexbuf 没有推进时不无限循环', async () => {
  let calls = 0;
  const h = await start(async () => {
    calls += 1;
    return JSON.stringify({ data: '', isFinish: false, nextIndexbuf: '' });
  });
  try {
    await fetch(`${h.base}/media?sdkfileid=SD_STALL`, { headers: auth() })
      .then((res) => res.arrayBuffer())
      .catch(() => undefined);
    assert.equal(calls, 1);
  } finally {
    await h.close();
  }
});

test('Agent 文档、OpenAPI 与索引免鉴权可读', async () => {
  const h = await start(async () => '{}');
  try {
    const doc = await fetch(`${h.base}/agent.md`);
    assert.equal(doc.status, 200);
    assert.match(doc.headers.get('content-type') ?? '', /text\/markdown/);
    const text = await doc.text();
    assert.match(text, /GET \/messages/);
    assert.match(text, /GET \/groups/);
    assert.match(text, /Authorization: Bearer/);

    const alias = await fetch(`${h.base}/llms.txt`);
    assert.equal(alias.status, 200);
    assert.equal(await alias.text(), text);

    const specRes = await fetch(`${h.base}/openapi.json`);
    assert.equal(specRes.status, 200);
    const spec = (await specRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
      components: { securitySchemes: Record<string, unknown> };
    };
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/messages']);
    assert.ok(spec.paths['/media']);
    assert.ok(spec.paths['/groups']);
    assert.ok(spec.paths['/groups/{chatId}']);
    assert.ok(spec.components.securitySchemes['bearerAuth']);

    const index = await fetch(`${h.base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /\/agent.md/);
  } finally {
    await h.close();
  }
});

test('/groups 需要鉴权；未配置客户群目录时返回 503', async () => {
  const h = await start(async () => '{}');
  try {
    const unauthorized = await fetch(`${h.base}/groups`);
    assert.equal(unauthorized.status, 401);
    const disabled = await fetch(`${h.base}/groups`, { headers: auth() });
    assert.equal(disabled.status, 503);
    assert.deepEqual(await disabled.json(), { error: 'GROUP_API_DISABLED' });
  } finally {
    await h.close();
  }
});

test('/groups 返回快照并按 since 透传', async () => {
  let received: number | undefined;
  const h = await start(async () => '{}', {
    groups: {
      enabled: true,
      snapshot: (since) => {
        received = since;
        return {
          scannedAt: 999,
          count: 1,
          groups: [{ chatId: 'wrA', status: 0, firstSeenAt: 500, lastSeenAt: 900 }],
        };
      },
      detail: async () => {
        throw new Error('不应调用 detail');
      },
    },
  });
  try {
    const res = await fetch(`${h.base}/groups?since=400`, { headers: auth() });
    assert.equal(res.status, 200);
    assert.equal(received, 400);
    const body = (await res.json()) as { count: number };
    assert.equal(body.count, 1);

    const bad = await fetch(`${h.base}/groups?since=abc`, { headers: auth() });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'BAD_SINCE' });
  } finally {
    await h.close();
  }
});

test('/groups/{chatId} 返回群详情；非法 id 原样返回 400', async () => {
  const h = await start(async () => '{}', {
    groups: {
      enabled: true,
      snapshot: () => ({ scannedAt: 0, count: 0, groups: [] }),
      detail: async (chatId) => {
        if (chatId === 'bad id') throw new GatewayError(400, 'BAD_CHAT_ID');
        return {
          chatId,
          name: '测试群',
          owner: 'LiGuang',
          createdAt: 1_790_000_000_000,
          firstSeenAt: 1_790_000_100_000,
          members: [{ userId: 'wm1', name: '客户', isExternal: true }],
          fetchedAt: 1_790_000_200_000,
        };
      },
    },
  });
  try {
    const ok = await fetch(`${h.base}/groups/wrA`, { headers: auth() });
    assert.equal(ok.status, 200);
    const detail = (await ok.json()) as { chatId: string; members: unknown[] };
    assert.equal(detail.chatId, 'wrA');
    assert.equal(detail.members.length, 1);

    const bad = await fetch(`${h.base}/groups/${encodeURIComponent('bad id')}`, {
      headers: auth(),
    });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'BAD_CHAT_ID' });
  } finally {
    await h.close();
  }
});

test('/messages 只接受 GET', async () => {
  const h = await start(async () => dump(1, []));
  try {
    const res = await fetch(`${h.base}/messages`, { method: 'POST', headers: auth() });
    assert.equal(res.status, 405);
    assert.equal(h.calls.length, 0);
  } finally {
    await h.close();
  }
});

test('token 为空时拒绝创建服务', () => {
  assert.throws(
    () =>
      createGatewayServer({
        binaryPath: '/bin/true',
        privateKeyPath: '/tmp/key.pem',
        configPath: '/tmp/config.txt',
        token: '  ',
        logger: () => {},
      }),
    /GATEWAY_TOKEN/,
  );
});

test('parseDumpOutput / parseMediaChunk 拒绝缺字段的输出', () => {
  assert.throws(() => parseDumpOutput('{"messages":[]}'), /ARCHIVE_BAD_OUTPUT/);
  assert.throws(() => parseDumpOutput('{"nextSeq":1}'), /ARCHIVE_BAD_OUTPUT/);
  assert.throws(() => parseMediaChunk('{"isFinish":true}'), /ARCHIVE_BAD_OUTPUT/);
  assert.deepEqual(parseMediaChunk('{"data":"","isFinish":true}'), {
    data: '',
    isFinish: true,
    nextIndexbuf: '',
  });
});
