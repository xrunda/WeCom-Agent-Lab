# 会话存档只读网关

> 给**同一企业**的其他项目提供一个读取会话存档的 HTTP 入口。
> 私钥与 Secret 只留在部署机，消费方拿不到任何企微凭据。
> 公网 Base URL：`https://zhiban.xrunda.com/archive-gateway`（Bearer token + 限流）。
> 代码：[tools/archive-gateway/server.ts](../tools/archive-gateway/server.ts)（消息/媒体）与 [groups.ts](../tools/archive-gateway/groups.ts)（群目录）；
> 单元测试：`node --test tests/archive-gateway*.test.ts`。

## 1. 为什么不让另一个项目直连 SDK

直连也能跑（复制 `archive_dump` + `.so` + `config.txt` + 私钥），但：

- RSA 私钥是**企业级敏感凭据**，复制一份就多一个泄漏面；
- 每个消费方都要自己处理 Linux x86_64 SDK、seq 游标、媒体分片；
- 调用方出口 IP 都要加进企微「可信 IP」。

网关把这四件事收口到一台机器：消费方只需要一个 HTTP 地址和一个 token。

另外，**存档只有消息流，没有「群目录」**：没有消息的群不会出现，消息里也只有 `roomid`、没有群名。
所以网关额外提供了 `/groups`：用客户联系 API 列群、按需取群名/成员/创建时间，解决「每天新增了哪些群」。

## 2. 组件

| 文件 | 作用 |
|---|---|
| [tools/archive-gateway/server.ts](../tools/archive-gateway/server.ts) | 只读 HTTP 服务，串行调用 `archive_dump`，不落库、不缓存 |
| [tools/archive-gateway/groups.ts](../tools/archive-gateway/groups.ts) | 客户群目录：定时扫 `groupchat/list`，按需拉 `groupchat/get`，firstSeenAt 落盘 |
| [tools/archive-gateway/agent-api.md](../tools/archive-gateway/agent-api.md) | **给 Agent 的接入文档**，由服务在 `GET /agent.md`（别名 `/llms.txt`）返回 |
| [tools/archive-gateway/openapi.ts](../tools/archive-gateway/openapi.ts) | OpenAPI 3.1 规范，由服务在 `GET /openapi.json` 返回 |
| [tools/archive-gateway/errors.ts](../tools/archive-gateway/errors.ts) | 共用错误类型（只带状态码与稳定错误码） |
| [deploy/systemd/zhiban-archive-gateway.service](../deploy/systemd/zhiban-archive-gateway.service) | systemd 单元（User=zhiban，只监听回环） |
| [deploy/systemd/archive-gateway.env.example](../deploy/systemd/archive-gateway.env.example) | 配置模板（token 自己填） |
| [deploy/nginx/archive-gateway.location.conf](../deploy/nginx/archive-gateway.location.conf) | 公网 HTTPS 入口（反代 + 限流 + 不记日志） |
| [deploy/nginx/archive-gateway-limit.conf](../deploy/nginx/archive-gateway-limit.conf) | 限流 zone（http context） |

网关复用现有 `zhiban-wecom` 的凭据与工具，**不复制第二份**：

```
/opt/zhiban/bin/archive_dump.sh
/opt/zhiban/bin/archive_dump
/opt/zhiban/bin/libWeWorkFinanceSdk_C.so
/etc/zhiban/archive/config.txt          # 第 1 行 corpid，第 2 行会话存档 Secret
/etc/zhiban/archive/private_key.pem     # 与后台「消息加密公钥」配套

# /groups 额外使用（客户联系，不是存档凭据）
/etc/zhiban/wecom-contact.env           # WECOM_CORPID / WECOM_CONTACT_SECRET
```

## 3. API

Base URL：`https://zhiban.xrunda.com/archive-gateway`（下文的 `/messages` 等都是相对路径）。

数据接口需要 `Authorization: Bearer <GATEWAY_TOKEN>`。以下免鉴权，供 Agent 先读文档再接服务：

- `GET /`：纯文本索引
- `GET /agent.md`（别名 `/llms.txt`）：Agent 接入文档
- `GET /openapi.json`：OpenAPI 3.1 规范
- `GET /health`：健康检查

### GET /health

```json
{ "ok": true, "groups": true }
```

`groups: false` 表示没配置客户联系凭据，`/groups` 会返回 503；存档接口不受影响。

### GET /messages?seq=&lt;游标&gt;&limit=&lt;1..1000&gt;

语义与官方 `GetChatData` 一致：从 `seq` 之后增量拉取。默认 `seq=0`、`limit=100`。

```json
{
  "nextSeq": 12345,
  "count": 2,
  "messages": [
    { "msgid": "...", "action": "send", "from": "wm...", "roomid": "wr...", "msgtime": 1790000000000, "msgtype": "text", "text": { "content": "..." } }
  ]
}
```

- **无状态**：网关不记游标，每个消费方各自持久化 `nextSeq`；
- **不过滤**：返回存档里有的全部成员消息，服务群、单聊、内部员工都在，由消费方自己筛；
- `seq=0` 会从当前还能取到的最早记录开始（最多 5 天，量可能很大，冒烟时先用 `limit=1`）；
- 少数记录只有 `msgid` / `action` / `time` / `user`，没有 `msgtype`（系统切换类），消费方应跳过。

### GET /media?sdkfileid=&lt;id&gt;

返回二进制流（`application/octet-stream`），内部按 512K 分片拼接直到 `isFinish`。

- `sdkfileid` 从 `/messages` 返回的消息里取（`image.sdkfileid` / `voice.sdkfileid` / `video.sdkfileid`）；
- 默认单文件上限 100MB（`GATEWAY_MAX_MEDIA_BYTES`），超限会截断并断开连接；
- 不支持 Range；大视频建议先看消息里的 `filesize` 再决定是否下载。

### GET /groups?since=&lt;毫秒&gt;

客户群目录快照。数据来自客户联系 API `externalcontact/groupchat/list`，网关每 5 分钟扫一次。

```json
{
  "scannedAt": 1790000123000,
  "count": 2,
  "groups": [
    { "chatId": "wr...", "status": 0, "firstSeenAt": 1790000000000, "lastSeenAt": 1790000123000 }
  ]
}
```

- `since`：只返回 **firstSeenAt** 晚于它的群（「昨天以来新增了哪些群」就传昨天 0 点）；
- `firstSeenAt` 是**网关第一次在列表里看到这个群**的时间，轮询粒度 5 分钟，不是企微创建时间；
- 未配置客户联系凭据时返回 `503 GROUP_API_DISABLED`，存档接口不受影响。

### GET /groups/&lt;chatId&gt;

单群详情（10 分钟缓存）：

```json
{
  "chatId": "wr...",
  "name": "客户群",
  "owner": "LiGuang",
  "createdAt": 1790000000000,
  "firstSeenAt": 1790000000000,
  "members": [
    { "userId": "wm...", "name": "群昵称", "isExternal": true, "joinedAt": 1790000100000, "joinScene": 1 }
  ],
  "fetchedAt": 1790000200000
}
```

- `createdAt` 来自企微 `create_time`（秒 → 毫秒）；
- 外部成员优先用群昵称 `group_nickname`，内部成员用 `name`；
- 群名与成员昵称是个人信息：只返回给带 token 的调用方，日志不记。
- 客户群的 `chat_id` 与存档 `roomid` 在本项目真机上是同一个值；首次接入建议在目标群发一条消息核对一次。

### 错误

| 状态 | `error` | 含义 |
|---|---|---|
| 400 | `BAD_SEQ` / `BAD_LIMIT` / `BAD_SDKFILEID` / `BAD_SINCE` / `BAD_CHAT_ID` | 参数不合法 |
| 401 | `UNAUTHORIZED` | token 缺失或错误 |
| 405 | `METHOD_NOT_ALLOWED` | 只接受 GET |
| 502 | `ARCHIVE_EXEC_FAILED` / `ARCHIVE_BAD_OUTPUT` | 子进程失败或输出不是 JSON |
| 502 | `GROUP_API_ERROR` / `GROUP_TOKEN_FAILED` / `GROUP_API_UNREACHABLE` | 客户群接口失败 |
| 503 | `GROUP_API_DISABLED` | 未配置客户联系凭据 |
| 504 | `ARCHIVE_TIMEOUT` | 子进程超时（默认 30s） |
| 503 | 无 JSON（nginx 页面） | 触发每 IP 限流；退避后重试 |

日志只记 `seq / 条数 / 耗时 / sdkfileid 尾号 / 群 id 尾号`，**不记消息正文、群名、成员昵称，也不记 token**。

## 4. 部署（在知伴 VM 上）

> 前置：`archive_dump` 与凭据已就绪（`zhiban-wecom` 正在用）。

```bash
# 1. 代码：合并到 main 后部署到 /opt/zhiban/app（或按线上方式 rsync）
sudo rsync -a /path/to/app/tools/ /opt/zhiban/app/tools/
sudo rsync -a /path/to/app/docs/archive-gateway.md /opt/zhiban/app/docs/

# 2. 配置：生成 token，写 env 文件（不要回显 token）
#    /groups 还需要 /etc/zhiban/wecom-contact.env（WECOM_CORPID / WECOM_CONTACT_SECRET）；
#    没有这个文件也能启动，只是 /groups 返回 503。
sudo install -o root -g zhiban -m 0640 \
  /opt/zhiban/app/deploy/systemd/archive-gateway.env.example \
  /etc/zhiban/archive-gateway.env
sudo sh -c 'printf "GATEWAY_TOKEN=%s\n" "$(openssl rand -hex 32)" >> /etc/zhiban/archive-gateway.env'

# 3. systemd（单元自带 StateDirectory=/var/lib/zhiban-archive-gateway，用于 firstSeenAt）
sudo install -o root -g root -m 0644 \
  /opt/zhiban/app/deploy/systemd/zhiban-archive-gateway.service \
  /etc/systemd/system/zhiban-archive-gateway.service
sudo systemctl daemon-reload
sudo systemctl enable --now zhiban-archive-gateway

# 4. 公网入口：nginx 反代 + 限流（把 location 片段放进 443 server 块）
sudo install -m 0644 /opt/zhiban/app/deploy/nginx/archive-gateway-limit.conf \
  /etc/nginx/conf.d/archive-gateway-limit.conf
# 把 deploy/nginx/archive-gateway.location.conf 的内容插到 zhiban.xrunda.com 的 443 server 块
sudo nginx -t && sudo systemctl reload nginx

# 5. 冒烟：健康检查 + 只拉一条，避免 seq=0 一次拉太多
curl -sS http://127.0.0.1:3090/health
TOKEN=$(sudo awk -F= '/^GATEWAY_TOKEN=/{print $2}' /etc/zhiban/archive-gateway.env)
curl -sS -H "Authorization: Bearer $TOKEN" \
  'http://127.0.0.1:3090/messages?seq=0&limit=1'
curl -sS -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:3090/groups' | \
  jq '{scannedAt, count, first: .groups[0]}'
```

> 注意：`/messages?seq=0&limit=1` 会触发一次真实拉取，输出里有明文消息，别贴到聊天/issue。
> 冒烟时用 `jq '{nextSeq, count, types: [.messages[].msgtype]}'`，只看结构不看正文。

## 5. 接入方式

### A. 公网 HTTPS（推荐给本地 Agent）

Base URL：`https://zhiban.xrunda.com/archive-gateway`

```bash
# 文档免鉴权，可直接读
curl -sS https://zhiban.xrunda.com/archive-gateway/agent.md
curl -sS https://zhiban.xrunda.com/archive-gateway/openapi.json

# 数据接口带 token
curl -sS -H "Authorization: Bearer $TOKEN" \
  'https://zhiban.xrunda.com/archive-gateway/groups?since=0'
```

入口保护：

- 网关自身仍只监听 `127.0.0.1`；公网入口只有 nginx 这一个点；
- Bearer token（64 位十六进制）是数据接口的门；
- 每 IP `10r/s`、burst 20 限流，防暴力猜 token；
- `/archive-gateway/` 路径 **不记 access log**，避免 seq/sdkfileid 落盘；
- 只允许 GET。

如果调用方出口 IP 固定，可在 location 里加 `allow <IP>; deny all;` 再加一层。

### B. SSH 隧道（运维 / 不想走公网）

```bash
ssh -N -L 3090:127.0.0.1:3090 ubuntu@43.167.159.74
# 之后把网关地址当成 http://127.0.0.1:3090
```

路径与公网入口完全一致。**不要**把 `GATEWAY_HOST` 改成 `0.0.0.0` 绕开 nginx。

### 安全边界

- 公网入口意味着 token 泄漏 = 泄漏最近 5 天存档与群名/成员；token 不要进仓库、PR、聊天记录。
- 轮换 token：改 `/etc/zhiban/archive-gateway.env` 的 `GATEWAY_TOKEN`，`systemctl restart zhiban-archive-gateway`。
- 只读：网关没有任何写接口，也不能反向发企微消息。

## 6. 消费方实现

Node 示例（Python/Go 同理，两个 GET 而已）：

```js
const BASE = process.env.ARCHIVE_GATEWAY;        // 如 http://127.0.0.1:3090
const TOKEN = process.env.ARCHIVE_GATEWAY_TOKEN;
let seq = Number(process.env.ARCHIVE_SEQ ?? 0);  // 必须持久化到你自己的存储

async function poll() {
  const res = await fetch(`${BASE}/messages?seq=${seq}&limit=100`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  if (!res.ok) throw new Error(`gateway ${res.status}`);
  const { nextSeq, messages } = await res.json();

  for (const m of messages) {
    // 你自己的业务：按 msgtype 取 text / image.sdkfileid / voice.sdkfileid ...
  }
  if (nextSeq > seq) {
    seq = nextSeq;   // 落库；重启后从持久化值继续
  }
}

setInterval(() => poll().catch((e) => console.error(e.message)), 5000);
```

「昨天以来新增了哪些群」：

```js
const since = Date.now() - 24 * 3600 * 1000;
const list = await (
  await fetch(`${BASE}/groups?since=${since}`, { headers: { authorization: `Bearer ${TOKEN}` } })
).json();

for (const group of list.groups) {
  const detail = await (
    await fetch(`${BASE}/groups/${encodeURIComponent(group.chatId)}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
  ).json();
  // detail.name / detail.createdAt / detail.owner / detail.members
}
```

要点：

1. **先落库再推进 seq**：先处理完消息，再持久化 `nextSeq`，否则崩溃会丢消息；
2. **每条消费方独立游标**：不要和其他进程共用同一个 seq 文件；
3. **媒体按需下载**：`/media` 走同一把 token，下载前先看 `filesize`；
4. **别把 token 写进代码仓库**，用环境变量或你自己的 secret 管理。

## 7. 边界

| 事项 | 网关的行为 |
|---|---|
| 历史范围 | 只能读最近 **5 天**；消费方停太久就永久丢数据 |
| 落库 | 网关**不落库**；要历史查询得消费方自己存 |
| 频率 | `GetChatData` ≤ 4000 次/分，媒体 ≤ 25000 次/分；网关串行调用，轮询间隔 ≥ 5s 足够 |
| 单批 | `limit` 最大 1000 |
| 平台 | 依赖 Linux x86_64 的 `libWeWorkFinanceSdk_C.so`，只能在部署机上跑 |
| 读不到 | 机器人自己的聊天记录、5 天前历史、未开启存档/未同意的会话 |
| Token | 当前是单一共享 token；要按消费方隔离需扩展（可在 env 里放多个，按 header 匹配） |
| 群目录范围 | 按客户联系应用的「可调用范围」返回；与存档开启范围是两套配置，可能不一致 |
| 新群发现 | 群列出来即算发现；但**存档里要等到该群有存档范围内的成员发言**才会有消息 |
| 新增时间 | `firstSeenAt` 是网关首见时间（5 分钟粒度）；`createdAt` 才是企微 `create_time` |
| 群名/成员 | 属个人信息，只给带 token 的调用方；网关日志不记 |

## 8. 验收

- 本地：`node --test tests/archive-gateway.test.ts tests/archive-gateway-groups.test.ts` → 26 项通过
  （鉴权、参数校验、明文透传、媒体分片/截断/停滞、群目录翻页/首见时间/落盘/缓存/token 复用、Agent 文档/OpenAPI）。
- 已真机验证（2026-12-14）：
  1. `zhiban-archive-gateway` active，公网 `https://zhiban.xrunda.com/archive-gateway/health` → `{"ok":true,"groups":true}`；
  2. 公网 `/agent.md` 200（`text/markdown`）、`/openapi.json` 200（`3.1.0`）；
  3. 未带 token 的 `/messages` → 401；
  4. `/groups` 首扫 8 个群；`/groups/{chatId}` 返回群名、群主、`createdAt`、成员；
  5. `/messages?seq=650&limit=3` 返回真实 `nextSeq`（只核对结构，未记录正文）。
- ⏳ 待验证：
  1. 用真实 `sdkfileid` 拉一次媒体，校验字节数与消息里的 `filesize` 一致；
  2. 消费方端到端跑通（本地 Agent 读 `/agent.md` → 拉消息 → 下载媒体）；
  3. 跨天观察 `/groups?since=` 的新增群口径（首日存量群会一起出现）。
