# 会话存档只读网关

> 给**同一企业**的其他项目提供一个读取会话存档的 HTTP 入口。
> 私钥与 Secret 只留在部署机，消费方拿不到任何企微凭据。
> 代码：[tools/archive-gateway/server.ts](../tools/archive-gateway/server.ts)；单元测试：`node --test tests/archive-gateway.test.ts`。

## 1. 为什么不让另一个项目直连 SDK

直连也能跑（复制 `archive_dump` + `.so` + `config.txt` + 私钥），但：

- RSA 私钥是**企业级敏感凭据**，复制一份就多一个泄漏面；
- 每个消费方都要自己处理 Linux x86_64 SDK、seq 游标、媒体分片；
- 调用方出口 IP 都要加进企微「可信 IP」。

网关把这四件事收口到一台机器：消费方只需要一个 HTTP 地址和一个 token。

## 2. 组件

| 文件 | 作用 |
|---|---|
| [tools/archive-gateway/server.ts](../tools/archive-gateway/server.ts) | 只读 HTTP 服务，串行调用 `archive_dump`，不落库、不缓存 |
| [deploy/systemd/zhiban-archive-gateway.service](../deploy/systemd/zhiban-archive-gateway.service) | systemd 单元（User=zhiban，只监听回环） |
| [deploy/systemd/archive-gateway.env.example](../deploy/systemd/archive-gateway.env.example) | 配置模板（token 自己填） |

网关复用现有 `zhiban-wecom` 的凭据与工具，**不复制第二份**：

```
/opt/zhiban/bin/archive_dump.sh
/opt/zhiban/bin/archive_dump
/opt/zhiban/bin/libWeWorkFinanceSdk_C.so
/etc/zhiban/archive/config.txt          # 第 1 行 corpid，第 2 行会话存档 Secret
/etc/zhiban/archive/private_key.pem     # 与后台「消息加密公钥」配套
```

## 3. API

所有请求：`Authorization: Bearer <GATEWAY_TOKEN>`。`/health` 除外。

### GET /health

```json
{ "ok": true }
```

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

### 错误

| 状态 | `error` | 含义 |
|---|---|---|
| 400 | `BAD_SEQ` / `BAD_LIMIT` / `BAD_SDKFILEID` | 参数不合法 |
| 401 | `UNAUTHORIZED` | token 缺失或错误 |
| 405 | `METHOD_NOT_ALLOWED` | 只接受 GET |
| 502 | `ARCHIVE_EXEC_FAILED` / `ARCHIVE_BAD_OUTPUT` | 子进程失败或输出不是 JSON |
| 504 | `ARCHIVE_TIMEOUT` | 子进程超时（默认 30s） |

日志只记 `seq / 条数 / 耗时 / sdkfileid 尾号`，**不记消息正文，也不记 token**。

## 4. 部署（在知伴 VM 上）

> 前置：`archive_dump` 与凭据已就绪（`zhiban-wecom` 正在用）。

```bash
# 1. 代码：合并到 main 后部署到 /opt/zhiban/app（或按线上方式 rsync）
sudo rsync -a /path/to/app/tools/ /opt/zhiban/app/tools/
sudo rsync -a /path/to/app/docs/archive-gateway.md /opt/zhiban/app/docs/

# 2. 配置：生成 token，写 env 文件（不要回显 token）
sudo install -o root -g zhiban -m 0640 \
  /opt/zhiban/app/deploy/systemd/archive-gateway.env.example \
  /etc/zhiban/archive-gateway.env
sudo sh -c 'printf "GATEWAY_TOKEN=%s\n" "$(openssl rand -hex 32)" >> /etc/zhiban/archive-gateway.env'

# 3. systemd
sudo install -o root -g root -m 0644 \
  /opt/zhiban/app/deploy/systemd/zhiban-archive-gateway.service \
  /etc/systemd/system/zhiban-archive-gateway.service
sudo systemctl daemon-reload
sudo systemctl enable --now zhiban-archive-gateway

# 4. 冒烟：健康检查 + 只拉一条，避免 seq=0 一次拉太多
curl -sS http://127.0.0.1:3090/health
TOKEN=$(sudo awk -F= '/^GATEWAY_TOKEN=/{print $2}' /etc/zhiban/archive-gateway.env)
curl -sS -H "Authorization: Bearer $TOKEN" \
  'http://127.0.0.1:3090/messages?seq=0&limit=1'
```

> 注意：`/messages?seq=0&limit=1` 会触发一次真实拉取，输出里有明文消息，别贴到聊天/issue。
> 冒烟时用 `jq '{nextSeq, count, types: [.messages[].msgtype]}'`，只看结构不看正文。

## 5. 另一台 Linux 服务器怎么接入

**推荐：SSH 隧道**（网关保持只监听 127.0.0.1，不新增公网暴露面）。

在另一台服务器上：

```bash
# 常驻隧道（建议用专用 key、systemd 或 autossh 托管）
ssh -N -L 3090:127.0.0.1:3090 ubuntu@43.167.159.74
# 之后把网关地址当成 http://127.0.0.1:3090
```

其他形态：

| 形态 | 做法 | 前提 |
|---|---|---|
| 同一 VPC / 内网 | `GATEWAY_HOST=<内网 IP>`，安全组只放行另一台服务器 | 两台机器内网互通 |
| Tailscale / WireGuard | 绑定虚拟网卡地址 + token | 两边都装 |
| 公网 nginx | `location /archive/` + `allow <对方出口 IP>; deny all;` + TLS | 对方出口 IP 固定 |

**不要**把 `GATEWAY_HOST` 改成 `0.0.0.0` 直接暴露。存档里是健康相关对话。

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

## 8. 验收

- 本地：`node --test tests/archive-gateway.test.ts` → 13 项通过（鉴权、参数校验、明文透传、媒体分片/截断/停滞、非 JSON 输出）。
- ⏳ 待真机（部署后由项目负责人执行）：
  1. `systemctl status zhiban-archive-gateway` active；
  2. `/health` 200，未带 token 的 `/messages` 401；
  3. `seq=0&limit=1` 返回真实 `nextSeq` 与一条消息结构（不贴正文）；
  4. 用该消息里的 `sdkfileid` 拉一次媒体，校验字节数与消息里的 `filesize` 一致；
  5. 另一台服务器经 SSH 隧道调用成功。
