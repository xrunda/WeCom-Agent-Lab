# 会话存档网关 · Agent API

Base URL（公网）：`https://zhiban.xrunda.com/archive-gateway`

运维/本机备选：`http://127.0.0.1:3090`（SSH 隧道后，路径相同）

**所有路径都相对于 Base URL。** 例如 `GET /messages` 实际是
`https://zhiban.xrunda.com/archive-gateway/messages`。

- 机器可读规范：`GET /openapi.json`
- 本文件：`GET /agent.md`（同 `GET /llms.txt`）
- 鉴权：除 `/health`、`/agent.md`、`/llms.txt`、`/openapi.json`、`/` 外，所有请求必须带
  `Authorization: Bearer <GATEWAY_TOKEN>`。
- 所有响应都是 UTF-8 JSON（`/media` 除外，返回二进制流）。

---

## 1. 先看这 6 条语义

1. **按 seq 增量拉消息**：`GET /messages` 返回 `nextSeq`；把它持久化，下次用新的 `seq`。
   网关无状态，不替你记游标。
2. **只能读最近 5 天**：企业微信会话存档的保留窗口。停轮询超过 5 天，数据永久丢失。
3. **消息不保证不重复**：用 `msgid` 去重；先处理完再把 `seq` 落库。
4. **群目录和消息流是两条链路**：`/groups` 来自客户联系 API（有群名/成员），
   `/messages` 来自会话存档（有消息）。群在 `/groups` 里，不代表存档里已有它的消息。
5. **媒体单独下载**：消息里只有 `sdkfileid`，再调 `GET /media?sdkfileid=...`。
6. **网关只监听回环**：不要把它暴露到公网；消息与成员昵称属于个人/健康数据。

---

## 2. 端点

### GET /health

无需鉴权。用于探活。

```json
{ "ok": true, "groups": true }
```

`groups: false` → 客户群目录未配置，`/groups` 会返回 503，`/messages`、`/media` 仍可用。

---

### GET /messages?seq=&lt;int&gt;&limit=&lt;int&gt;

增量拉取会话存档明文。语义与企微 `GetChatData` 一致。

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `seq` | integer | 否 | `0` | 上次返回的 `nextSeq`；首次传 `0` |
| `limit` | integer | 否 | `100` | 单批条数，`1..1000` |

响应：

```json
{
  "nextSeq": 12345,
  "count": 2,
  "messages": [
    {
      "msgid": "1234567890_1790000000_external",
      "action": "recv",
      "from": "wmXXXX",
      "tolist": ["LiGuang"],
      "roomid": "wrYYYY",
      "msgtime": 1790000000000,
      "msgtype": "text",
      "text": { "content": "今天血压 130/85" }
    }
  ]
}
```

- `nextSeq`：本批最大 seq；`messages` 为空时通常等于入参 `seq`。
  只有 `nextSeq > seq` 时才推进游标。
- `messages[]`：**原样透传**解密后的存档 JSON，字段随 `msgtype` 变化（见 §3）。
- 顺序：按 seq 递增；不要假设 `msgtime` 严格单调。
- 过滤：网关不过滤，返回存档里所有成员（含内部员工、单聊、群聊）。
- 历史：`seq=0` 从当前还能取到的最早记录开始，可能很多；冒烟先用 `limit=1`。
- 少量系统记录只有 `msgid/action/time/user`，没有 `msgtype`，**跳过**即可。

---

### GET /media?sdkfileid=&lt;string&gt;

下载消息对应的图片/语音/视频。返回 `application/octet-stream` 二进制流。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `sdkfileid` | string | 是 | 从 `/messages` 的 `image.sdkfileid` / `voice.sdkfileid` / `video.sdkfileid` 取 |

- 网关内部按 512K 分片拼接，直到企微返回 `isFinish`。
- 默认单文件上限 100MB，超限会截断并断开连接；建议先看消息里的 `filesize`。
- 不支持 HTTP Range；请一次下载完整文件。

---

### GET /groups?since=&lt;int 毫秒&gt;

客户群清单快照。网关每 5 分钟扫一次客户联系 API。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `since` | integer | 否 | 只返回 `firstSeenAt >= since` 的群；不传返回全部 |

响应：

```json
{
  "scannedAt": 1790000123000,
  "count": 2,
  "groups": [
    {
      "chatId": "wrYYYY",
      "status": 0,
      "firstSeenAt": 1790000000000,
      "lastSeenAt": 1790000123000
    }
  ]
}
```

- `firstSeenAt`：**网关第一次在列表里看到这个群**的时间（5 分钟粒度），不是企微创建时间。
  首次部署时，存量群会统一记为部署时间；要按真实创建时间筛选，请用详情里的 `createdAt`。
- `scannedAt`：最近一次成功扫描的时间；`0` 表示还没成功扫过。
- 群名、群主、成员、真实创建时间：调 `/groups/{chatId}`。

---

### GET /groups/&lt;chatId&gt;

单群详情。10 分钟缓存。

```json
{
  "chatId": "wrYYYY",
  "name": "客户群",
  "owner": "LiGuang",
  "createdAt": 1629339743000,
  "firstSeenAt": 1790000000000,
  "members": [
    {
      "userId": "wmXXXX",
      "name": "群昵称",
      "isExternal": true,
      "joinedAt": 1790000100000,
      "joinScene": 1
    }
  ],
  "fetchedAt": 1790000200000
}
```

- `createdAt`：企微 `create_time`（秒已转毫秒）；接口未返回时缺省。
- `owner`：群主企微 userid。
- `isExternal`：`type=2` 的外部联系人。
- `name`：外部成员优先用群昵称 `group_nickname`，内部成员用姓名。
- 群名与成员昵称是个人信息，不要写进日志或对外输出。

---

## 3. `messages[]` 的常见字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `msgid` | string | 全局唯一；用它去重 |
| `action` | `"send"` \| `"recv"` | 企业成员发出 / 收到 |
| `from` | string | 发送者 userid（外部成员 `wm...`/`wo...`） |
| `tolist` | string[] | 接收方列表 |
| `roomid` | string | 群聊为群 id（`wr...`），单聊为空串 |
| `msgtime` | integer | 毫秒时间戳 |
| `msgtype` | string | `text` / `image` / `voice` / `video` / `file` / `revoke` / ... |
| `text.content` | string | 文字正文 |
| `image.sdkfileid` | string | 图片媒体 id；另有 `md5`、`filesize` |
| `voice.sdkfileid` | string | 语音媒体 id；另有 `play_length` |
| `video.sdkfileid` | string | 视频媒体 id；另有 `filesize`、`play_length` |

`roomid` 与 `/groups` 的 `chatId` 在企业客户群里是同一个值；首次接入建议发一条消息核对。

---

## 4. 错误

响应体统一为 `{ "error": "CODE" }`。

| HTTP | CODE | 含义 | 建议 |
|---|---|---|---|
| 400 | `BAD_SEQ` / `BAD_LIMIT` / `BAD_SINCE` / `BAD_CHAT_ID` / `BAD_SDKFILEID` | 参数不合法 | 修正参数，不要重试 |
| 401 | `UNAUTHORIZED` | token 缺失/错误 | 检查 `Authorization` |
| 404 | `NOT_FOUND` | 路径不存在 | 核对 URL |
| 405 | `METHOD_NOT_ALLOWED` | 只接受 GET | 改方法 |
| 502 | `ARCHIVE_EXEC_FAILED` / `ARCHIVE_BAD_OUTPUT` | 存档子进程失败 | 指数退避重试 |
| 502 | `GROUP_API_ERROR` / `GROUP_TOKEN_FAILED` / `GROUP_API_UNREACHABLE` | 客户群接口失败 | 退避重试 |
| 503 | `GROUP_API_DISABLED` | 未配置客户联系凭据 | 只用 `/messages`、`/media` |
| 504 | `ARCHIVE_TIMEOUT` | 存档子进程超时 | 退避重试 |

---

## 5. 推荐工作流

### A. 持续拉消息（每 5–15 秒）

```python
import os, time, requests
BASE = os.environ["ARCHIVE_GATEWAY"]          # http://127.0.0.1:3090
H = {"Authorization": f"Bearer {os.environ['ARCHIVE_GATEWAY_TOKEN']}"}

seq = load_cursor()                            # 你自己的持久化存储
while True:
    r = requests.get(f"{BASE}/messages", params={"seq": seq, "limit": 100}, headers=H, timeout=40)
    r.raise_for_status()
    data = r.json()
    for m in data["messages"]:
        if "msgtype" not in m:
            continue                           # 系统记录
        handle(m)                              # 先处理
    if data["nextSeq"] > seq:
        seq = data["nextSeq"]
        save_cursor(seq)                       # 处理完再落游标
    time.sleep(10)
```

### B. 每天找出新增的群

```python
since = int(time.time() * 1000) - 24 * 3600 * 1000
groups = requests.get(f"{BASE}/groups", params={"since": since}, headers=H).json()["groups"]
for g in groups:
    detail = requests.get(f"{BASE}/groups/{g['chatId']}", headers=H).json()
    print(detail["name"], detail["createdAt"], len(detail["members"]))
```

> 上线首日：存量群会一次性出现在 `since` 结果里；用 `detail["createdAt"]` 再筛一次真实创建时间。

### C. 把消息归到群

```python
roomid = message.get("roomid") or ""
if roomid:                       # 群消息
    group = groups_by_chat_id.get(roomid)
```

### D. 下载媒体

```python
msg_type = message["msgtype"]
if msg_type in ("image", "voice", "video"):
    sdkfileid = message[msg_type]["sdkfileid"]
    r = requests.get(f"{BASE}/media", params={"sdkfileid": sdkfileid}, headers=H, timeout=120)
    open(f"out-{message['msgid']}", "wb").write(r.content)
```

---

## 6. 限制与边界

- 会话存档只保留最近 **5 天**；网关不落库、不缓存消息。
- 消息拉取 ≤ 4000 次/分，媒体 ≤ 25000 次/分；网关串行调用，轮询间隔 ≥ 5 秒即可。
- `/messages` 单批最多 1000 条；`/media` 单文件默认 ≤ 100MB。
- 群目录按客户联系应用的「可调用范围」返回；存档按「存档开启范围」入档，两者可能不一致。
- 新群进了 `/groups` 不代表有消息：要等存档范围内的成员在群里发言。
- 机器人自己的聊天记录、5 天前历史、未同意存档的外部联系人消息：读不到。
- 本服务只监听 `127.0.0.1`，经 SSH 隧道或内网访问；不要暴露公网。

---

## 7. 机器可读规范

`GET /openapi.json` 提供 OpenAPI 3.1 文档，包含全部路径、参数、响应 schema 与错误码。
