# 知伴健康 Agent · P1 控制台 API 契约

> 版本：**v1.0**（2026-11-09）· 归属：WP-A（#62）
> 配套：[P1-data-model.md](./P1-data-model.md)（字段与枚举的唯一依据）· 范围：[P1-scope.md](./P1-scope.md) §4
> 前端按本文写 mock，后端按本文实现。**字段以数据模型文档为准，接口以本文为准**；两者冲突时先提 #62。
>
> **患者端 H5 契约**（新增于 PH5-01 #230，独立于本文范围，不改本文任何接口）：
> [PATIENT-H5-api.md](./PATIENT-H5-api.md)（患者前缀 `/zhiban/h5` + 控制台配套新增接口）·
> [PATIENT-H5-data-model.md](./PATIENT-H5-data-model.md)（患者域新增实体）。

---

## 1. 通用约定

### 1.1 地址

- 统一前缀：`/zhiban/api`。例：`GET /zhiban/api/patients`。
- 控制台静态资源由 Nginx 提供，API 反代到 DSH 插件注册的路由（#30 / #41 / #52）。
- 本文所有路径省略前缀。除特别说明外均为 `Content-Type: application/json; charset=utf-8`。
- 契约版本为 v1；变更规则见 §18。

### 1.2 认证与会话

- 账号密码登录。成功返回 `Set-Cookie`：

```http
Set-Cookie: zhiban_session=<opaque>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800
```

- 会话有效期 7 天，服务端可撤销。所有接口（`/auth/login` 除外）都要求有效 Cookie。
- 变更类请求（POST / PATCH / DELETE）校验 `Origin` 与控制台域名一致；不一致返回 `403 FORBIDDEN`。
- 不提供 Bearer Token、不提供跨域 API。P1 不需要开放 API。
- 密码要求：≥ 10 位，含字母与数字；服务端只存强哈希，任何接口都不返回密码或哈希。

### 1.3 请求与响应头

| 头 | 方向 | 说明 |
|---|---|---|
| `X-Request-Id` | 请求/响应 | 可选。响应必带；服务端未收到时自行生成 |
| `Idempotency-Key` | 请求 | 可选。用于告警处理、沙盒动作等 POST，10 分钟内重复提交返回首次结果 |
| `Retry-After` | 响应 | 429 时给出等待秒数 |
| `Cache-Control: no-store` | 响应 | 所有业务接口（`/media/*` 为 `private, max-age=300`） |

### 1.4 错误格式

所有非 2xx 响应：

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "body 超长",
    "details": [{ "field": "body", "issue": "max 1000 chars" }],
    "requestId": "req_01j9z..."
  }
}
```

| code | HTTP | 含义 |
|---|---|---|
| `UNAUTHORIZED` | 401 | 未登录或会话过期 |
| `INVALID_CREDENTIALS` | 401 | 用户名或密码错误 |
| `FORBIDDEN` | 403 | 角色不足、跨租户、Origin 不合法 |
| `ACCOUNT_DISABLED` | 403 | 账号已停用 |
| `NOT_FOUND` | 404 | 实体不存在或不属于当前租户 |
| `VALIDATION_FAILED` | 422 | 字段缺失、类型错误、超长、枚举非法 |
| `CONFLICT` | 409 | 状态冲突（如重复绑定、重复用户名） |
| `BUILTIN_RULE` | 409 | 试图修改内置红线 |
| `IMMUTABLE_RESOURCE` | 409 | 试图修改不允许改的状态（如已完成的计划） |
| `RATE_LIMITED` | 429 | 登录失败过多或请求过频 |
| `LIMIT_EXCEEDED` | 429 | 沙盒每日轮次用尽 |
| `UPSTREAM_UNAVAILABLE` | 502 | 企微/模型侧不可用 |
| `INTERNAL` | 500 | 未预期错误 |

### 1.5 分页、筛选与排序

- 请求：`page`（默认 1）、`pageSize`（默认 20，最大 100）。
- 响应：

```json
{ "items": [], "page": 1, "pageSize": 20, "total": 0 }
```

- 时间筛选：`from` / `to` 接受毫秒时间戳或 ISO 8601，`to` 为开区间。
- 多值筛选用逗号：`status=VERIFIED,EDIT_SENT`。
- 排序：`sort=-createdAt`；未指定时用各接口的默认值。
- 列表默认排除 `sandbox=true`；`sandbox=true` 时只看沙盒数据。
- 默认排除软删除；`includeDeleted=true` 仅 admin 可用。

### 1.6 角色与权限矩阵

| 资源 | admin | supervisor | viewer |
|---|---|---|---|
| 登录 / 会话 / 改密 | ✅ | ✅ | ✅ |
| 租户与运营参数 读 | ✅ | ✅ | ✅ |
| 租户与运营参数 写 | ✅ | ❌ | ❌ |
| 工作台 / 价值看板 / 报表 | ✅ | ✅ | ✅ |
| 患者、记忆、计划 读 | ✅ | ✅ | ✅ |
| 患者、记忆、计划 写 | ✅ | ✅ | ❌ |
| 患者 删除 | ✅ | ❌ | ❌ |
| 服务流 读 | ✅ | ✅ | ✅ |
| 证据链 / 记录导出 | ✅ | ✅ | ❌（403） |
| 服务群 读写 | ✅ | ✅ | 只读 |
| 顾问 读 | ✅ | ✅ | ✅ |
| 顾问 新增 / 修改 / 删除 | ✅ | ❌ | ❌ |
| 顾问 暂停 / 恢复 / 释放队列 | ✅ | ✅ | ❌ |
| 告警 读与处理 | ✅ | ✅ | 只读 |
| 知识库 / 风险规则 / 话术库 写 | ✅ | ❌ | ❌ |
| 知识库 / 风险规则 / 话术库 读 | ✅ | ✅ | ✅ |
| 技能市场 / 方案包 读 | ✅ | ✅ | ✅ |
| 账号与角色 | ✅ | ❌ | ❌ |
| 审计 读 | ✅ | ✅ | ✅ |
| 审计 导出 | ✅ | ✅ | ❌ |
| 数据与安全页 读 | ✅ | ✅ | ✅ |
| 开通页 读 | ✅ | ✅ | ✅ |
| 申请开通 提交 | ✅ | ✅ | ❌ |
| 开通申请 列表 | ✅ | ❌ | ❌ |
| 开通申请 处理 | `platform` | ❌ | ❌ |
| 体验沙盒 | ✅ | ✅ | ✅ |
| 媒体读取 | ✅ | ✅ | ✅ |
| SSE | ✅ | ✅ | ✅ |

- `platform` 是部署侧平台超管，不属于任何租户，不出现在租户账号列表；只在运维通道使用，可处理开通申请。租户接口对 `platform` 一律按 `404` 处理（除开通申请处理）。
- 权限不足统一 `403 FORBIDDEN`；不返回「该功能需要某角色」以外的实现细节。

**数据范围（`account.scope`）**：权限矩阵之上再叠一层数据范围，规则详见 [P1-multi-advisor.md](./P1-multi-advisor.md)。

- `scope=tenant`（默认）：本租户全部数据，与本节矩阵一致。
- `scope=self`：只读取绑定顾问名下的患者、群、草稿、告警、导出与 SSE 事件；访问他人资源一律 `404 NOT_FOUND`（不返回 `403`，避免暴露资源存在性）。`self` 账号不授予审计、账号与角色、数据与安全、开通页。

### 1.7 `sandbox` 与 `demo`

- 列表默认 `sandbox=false`；沙盒页面显式传 `sandbox=true`。
- `demo` 是部署来源标记（历史约定），正常出现在所有列表与统计中；**控制台不再展示「演示环境 / 演示患者」标签**，该字段不影响数据真实性。
- 沙盒数据不计入工作台、报表、告警角标（服务端聚合时过滤）。

### 1.8 幂等与并发

- 告警处理、队列释放、沙盒动作支持 `Idempotency-Key`。
- 写接口不做乐观锁；前端以响应返回的最新实体为准。状态冲突返回 `409`。

### 1.9 限流

| 范围 | 限制 | 超限 |
|---|---|---|
| 登录 | 同 IP + 用户名 15 分钟 5 次失败 | `429 RATE_LIMITED` |
| 验证码签发 | 同 IP 每分钟 20 张 | `429 RATE_LIMITED` |
| 业务接口 | 每账号 120 次/分钟 | `429 RATE_LIMITED` |
| 沙盒对话 | 每账号每天 100 轮 | `429 LIMIT_EXCEEDED` |

---

## 2. 认证

### `GET /auth/captcha`

角色：公开（#186）。密码登录的图片验证码，用于挡住脚本反复试密码。

```json
{ "enabled": true, "id": "4f0c…", "image": "data:image/png;base64,iVBORw0…", "expiresIn": 120 }
```

- `image` 是后端渲染的 132×44 PNG（`data:` URL）；数字答案只存在服务端，响应里没有答案，也**不要**在前端缓存或落日志。
- `id` 一次性：登录校验后无论对错都作废；2 分钟过期。答错/登录失败后前端必须重新取一张。
- 插件配置 `captcha.enabled: false`（仅测试/内网）时返回 `200 { "enabled": false }`，登录页隐藏验证码字段。
- 签发超频返回 `429 RATE_LIMITED`。

### `POST /auth/login`

角色：公开。请求（启用验证码时必须带 `captchaId` + `captchaCode`）：

```json
{ "username": "admin", "password": "**********", "captchaId": "4f0c…", "captchaCode": "1234" }
```

响应 `200`：

```json
{
  "account": {
    "id": "acc_01j9za1b2c3d4e5f6g7h8j9k0m",
    "tenantId": "tn_01j9z3k4m5n6p7q8r9s0t1u2v3",
    "username": "admin",
    "displayName": "林主管",
    "role": "admin",
    "status": "active",
    "lastLoginAt": 1762646400000,
    "createdAt": 1760000000000,
    "updatedAt": 1762646400000,
    "deletedAt": null
  },
  "tenant": { "id": "tn_01j9z3k4m5n6p7q8r9s0t1u2v3", "name": "安康健康管理中心", "agentName": "小安", "patientTerm": "患者" }
}
```

错误：`INVALID_CREDENTIALS` / `ACCOUNT_DISABLED` / `RATE_LIMITED`。验证码缺失、错误或已过期返回
`422 VALIDATION_FAILED`（`details[0].field = "captchaCode"`），且不消耗「同 IP + 用户名 5 次失败」的名额。

### `POST /auth/logout`

角色：登录用户。响应 `204`，清除 Cookie。

### `GET /auth/session`

角色：登录用户。响应 `200`：

```json
{
  "account": { "id": "acc_...", "displayName": "林主管", "role": "admin" },
  "tenant": { "id": "tn_...", "name": "安康健康管理中心", "agentName": "小安", "patientTerm": "患者", "agentAvatar": null, "tone": "亲切、专业、简洁", "timezone": "Asia/Shanghai" },
  "permissions": ["tenant.read", "tenant.write", "patient.read", "patient.write", "draft.read", "alert.read", "alert.write", "advisor.operate", "audit.read", "export", "account.write", "onboarding.submit", "onboarding.list", "sandbox.use"],
  "serverTime": 1762646400000
}
```

`permissions` 供前端隐藏按钮；**后端仍必须逐接口鉴权**。取值只能是 `src/p1/console-types.ts` 的 `Permission`，前端 `can()` 必须使用同一套名字（例如 `tenant.write` 而不是 `setting.write`、`export` 而不是 `draft.export`），否则管理员会被误判成只读账号。

### `POST /auth/password`

角色：登录用户。请求 `{ "currentPassword": "...", "newPassword": "..." }`。响应 `204`。

### `GET /auth/wecom/qr?from=`

角色：公开（#181）。返回企微网页扫码 URL，`from` 是登录成功后要去的站内路径（不合法时回落 `/dashboard`）。

```json
{ "enabled": true, "url": "https://open.work.weixin.qq.com/wwopen/sso/qrConnect?appid=...&agentid=1000212&..." }
```

未配置企微凭据时返回 `200 { "enabled": false }`，登录页据此隐藏「企业微信扫码登录」入口（本地 dev 不受影响）。

- 扫码地址带**自建应用 AgentId**（知伴顾问助手）；智能机器人 Bot ID 不参与网页授权。
- `state` 一次性、5 分钟有效；`url` 里含 `state`，不要缓存复用——点击时重新取一次。

### `GET /auth/wecom/callback?code=&state=`

角色：公开（#181）。这是浏览器顶层跳转，成功与失败都用 `302` 回站内，不渲染 HTML。

- 成功：校验 `state` → 用 `code` 换 userid → 按 `accounts.wecomUserId` 找账号 → 签发会话 Cookie → `302` 到 `from`。
- 失败：`302 /login?wecom=<reason>`，`reason` 取值：

| reason | 含义 | 登录页文案要点 |
|---|---|---|
| `scope` | 不在自建应用可见范围 / 非企业成员 | 请联系管理员开通应用可见范围 |
| `unbound` | 可见但未绑定控制台账号 | 请联系管理员绑定账号 |
| `disabled` | 账号已停用 | 请联系管理员 |
| `state` | state 失效或重放、缺 code | 重新点击扫码登录 |
| `unavailable` | 企微接口异常 | 稍后重试，或用账号密码登录 |

约束：

- **不自动建号、不自动分配角色**；`role` / `scope` 仍由知伴账号表决定。
- 扫码签发的会话有效期 **8 小时**（密码登录仍为 7 天），`session.method = "wecom"`，
  插件每 5 分钟复核一次成员状态（`user/get` + `agent/get` 可见范围，结果缓存 5 分钟）；
  已离职 / 被移出可见范围的成员，会话最迟 8 小时内失效，实际通常在一个复核周期内作废。
- 密码登录始终保留：企微 Secret 轮换、接口抖动或可见范围被误改时用于兜底。
- code、Secret、access_token、完整 userid 不进日志；审计里的成员标识只留尾号。

---

## 3. 租户与运营参数

### `GET /tenant`

角色：全部。响应 `200`：完整 tenant（见数据模型 §3.1），含 `settings`。

### `PATCH /tenant`

角色：admin。请求（全部可选）：

```json
{
  "name": "安康健康管理中心",
  "agentName": "小安",
  "agentAvatar": "/assets/agent-default.png",
  "patientTerm": "会员",
  "tone": "亲切、专业、简洁，不超过 150 字",
  "timezone": "Asia/Shanghai",
  "settings": {
    "archiveSeatPriceYuan": 900,
    "writeMinutesPerDraft": 3,
    "mergeWindowSeconds": 30,
    "quietHours": { "start": "21:00", "end": "08:00" },
    "proactivePerHour": 6,
    "memoryInjectLimit": 30,
    "retentionNotice": "按合同约定；当前演示环境不自动删除"
  }
}
```

响应 `200`：更新后的 tenant。保存即生效：`agentName` / `patientTerm` / `tone` 下一轮 Agent 回合使用（#41），前端下次刷新全局文案。

错误：`VALIDATION_FAILED`（称谓为 1–8 个字符、不能只含空白，预设为「患者 / 客户 / 会员 / 亲人 / 家人」但允许自定义；`writeMinutesPerDraft` 1–30；`quietHours` 必须合法 HH:mm）。

### `GET /settings/agent/prompt`

角色：具备 `tenant.read` 的账号。只读。

响应 `200`：

```json
{ "prompt": "你是「小安」，李光 团队的健康顾问；\n……\n【说话方式】\n- ……\n【红线】\n1. ……" }
```

返回患者 Agent 当前实际注入的系统提示词，由租户设定（名字、称谓、语气说明）与平台统一规则
（说话方式、红线、工具约定）拼成。Agent 设定页用它展示「语气说明」最终进了哪里；
保存设定后重新请求即可看到新版本。患者 Agent 未运行时返回 `UPSTREAM_UNAVAILABLE`。

---

## 4. 工作台与价值看板

### `GET /dashboard/value?range=today|week|month`

角色：全部。默认 `today`。响应 `200`：

```json
{
  "range": "week",
  "from": 1762387200000,
  "to": 1762992000000,
  "adoption": {
    "original": 3,
    "revised": 2,
    "edited": 1,
    "sentTotal": 6,
    "rate": 0.83,
    "rateFormula": "(原样 3 + 改稿后 2) / 已发出 6"
  },
  "savedMinutes": 15,
  "savedMinutesBasis": "（原样 3 + 改稿后 2）× 3 分钟",
  "minutesPerDraft": 3,
  "proactiveCareCount": 1,
  "verificationPassRate": 0.63,
  "patientsPerAdvisor": 2.0,
  "trend": [
    { "date": "2026-11-09", "label": "11-09", "volume": 4, "verified": 3 },
    { "date": "2026-11-10", "label": "11-10", "volume": 7, "verified": 5 }
  ],
  "advisorRanking": [
    { "advisorId": "adv_...", "name": "李光", "status": "active", "volume": 7, "verified": 5, "avgResponseSeconds": 43 }
  ],
  "computedAt": 1762646400000
}
```

口径严格按数据模型 §5；`range` 以租户时区切日。沙盒数据不计入。

`trend` 固定返回近 14 天（含今天）的真实草稿量，按租户时区分日；`advisorRanking` 按当前 `range` 统计每位顾问的草稿量、核验数与平均响应，均为真实数据，不使用示例集。

### `GET /dashboard/kpis?range=today|week|month`

角色：全部。响应 `200`：

```json
{
  "range": "today",
  "onlineAgents": 6,
  "proactiveToday": 4,
  "memoriesToday": 3,
  "draftsToday": 11,
  "verificationPassRate": 0.95,
  "avgResponseSeconds": 78,
  "openAlerts": 2,
  "computedAt": 1762646400000
}
```

### `GET /dashboard/team-attention`

角色：全部（`patient.read`）。响应 `200`：

```json
{
  "generatedAt": 1762646400000,
  "people": [
    {
      "advisorId": "adv_...",
      "advisorName": "李光",
      "online": true,
      "patientCount": 12,
      "pendingCount": 4,
      "level": "L1",
      "reasons": [
        {
          "code": "queue_blocked",
          "level": "L1",
          "text": "1 条草稿还没确认，已等 42 分钟",
          "waitMinutes": 42,
          "draftId": "draft_...",
          "patientId": "pat_...",
          "groupId": "grp_..."
        }
      ],
      "suggestion": "提醒顾问在企微处理；处理不了，就跳过最早一条",
      "oldestWaitMinutes": 42,
      "lastActivityAt": 1762643880000
    }
  ],
  "summary": {
    "peopleCount": 1,
    "immediateCount": 1,
    "verifiedToday": 18,
    "avgResponseSeconds": 180,
    "unverifiedCount": 2
  }
}
```

口径：

- **一行一位服务人员**（顾问与客服不区分角色）。只输出行为元数据，**不返回消息正文、患者姓名或健康数值**。
- `L1`（立即介入）：未解决红线（员工发言或 AI 草稿）/ 发错群 / 未核验 / 顾问暂停告警；`PUSHED` 满 60 分钟；客户最新消息满 60 分钟无人跟进。
- `L2`（今日跟进）：`PUSHED` 15 分钟起（满 60 分钟升 L1）；客户消息 30 分钟起（满 60 分钟升 L1）；`QUEUED + PUSHED` 超过 3 条；今日平均响应 ≥10 分钟且 ≥ 团队均值 2 倍；今日改稿或忽略率 ≥40%（至少 4 条草稿）。
- 未解决告警 = `status` 为 `open` 或 `acknowledged`；告警归属依次取 `advisorId` → 草稿顾问 → 患者顾问。
- 排序：`L1` 先于 `L2`；同级别按原因优先级（客户安全 → 服务履约 → 人员状态）→ 最久等待 → 姓名。客户消息无人跟进优先于草稿未确认。同一服务人员只出现一次，原因最多由前端展示 2 条。
- 只做发现与跳转；草稿阻塞的释放队列（界面称「跳过最早一条」）在实时服务流按顾问处理，员工发言红线在质检与告警复核，恢复顾问在顾问页处理。草稿红线单独成一条原因（`draft_redline`），`draftId` 用于深链直接打开命中红线的草稿；员工发言红线的 `draftId` 为空。沙盒数据不计入。

### B 档图表数据

数据报表为 B 档，数据来自 `console/src/sample/`，**不提供后端接口**。前端必须显示 `<SampleDataTag/>`。工作台趋势图与顾问排行已由 `GET /dashboard/value` 返回真实数据，不属于 B 档。

---

## 5. 患者 Agent

### `GET /patients`

角色：全部。Query：`q`（备注名/标签模糊）、`tag`、`advisorId`、`consent`、`status`、`demo`、`sort`（默认 `-lastActiveAt`）、`page`、`pageSize`。

响应 `200`：

```json
{
  "items": [
    {
      "id": "pat_01j9zb2c3d4e5f6g7h8j9k0m1n",
      "displayName": "张女士",
      "avatar": null,
      "externalUserId": "wm...",
      "identityStatus": "confirmed",
      "identitySource": "manual",
      "identityConfirmedAt": 1762645800000,
      "tags": ["控糖", "高血压"],
      "advisorId": "adv_01j9zc3d4e5f6g7h8j9k0m1n2p",
      "groupIds": ["grp_01j9zd4e5f6g7h8j9k0m1n2p3q"],
      "consent": "agreed",
      "status": "serving",
      "demo": false,
      "accompaniedSince": 1759500000000,
      "lastActiveAt": 1762645800000,
      "memoryCount": 4,
      "pendingPlanCount": 2,
      "createdAt": 1759500000000,
      "updatedAt": 1762645800000,
      "deletedAt": null
    }
  ],
  "page": 1,
  "pageSize": 20,
  "total": 6
}
```

### `POST /patients`

角色：admin / supervisor。请求：

```json
{ "displayName": "郑先生", "tags": ["术后恢复"], "advisorId": "adv_...", "consent": "unknown", "externalUserId": "wm...", "demo": false }
```

响应 `201`：patient。错误：`CONFLICT`（同租户备注名 + 外部 id 重复时提示，但不强制唯一）、`VALIDATION_FAILED`。

### `GET /patients/{id}`

角色：全部。响应 `200`：

```json
{
  "patient": { "id": "pat_...", "displayName": "张女士", "externalUserId": "wm...", "identityStatus": "confirmed", "identitySource": "manual", "identityConfirmedAt": 1762645800000, "tags": ["控糖"], "consent": "agreed", "status": "serving", "demo": false, "memoryCount": 4, "pendingPlanCount": 2 },
  "advisor": { "id": "adv_...", "name": "李顾问", "status": "active", "online": true },
  "groups": [{ "id": "grp_...", "name": "糖友-张女士", "status": "serving", "isPrimary": true }]
}
```

### `POST /patients/{id}/identity`

角色：admin / supervisor。确认 / 改绑患者身份：把患者的企微身份指向其服务群里的一位外部成员。

请求：

```json
{ "groupId": "grp_...", "externalUserId": "wm...", "displayName": "张女士" }
```

- `groupId`、`externalUserId` 必填；`displayName` 可选（缺省时跟随被选成员的昵称）。
- 患者必须已绑定该服务群，否则 `422 VALIDATION_FAILED`（`NOT_BOUND`）。
- 目标必须是该群的外部成员（个人微信），内部员工目标返回 `422`（`MEMBER_NOT_EXTERNAL`）。
- 成功后：患者的 `externalUserId` 指向新成员，`consent` 跟随该成员，`identityStatus='confirmed'`、`identitySource='manual'`、`identityConfirmedAt` 置为当前时间；被选成员角色置为 `self`，原「本人」成员降为 `family`。

响应 `200`：patient。审计 `patient.identity`（仅记录成员 id 尾号，不记录昵称）。

### `PATCH /patients/{id}`

角色：admin / supervisor。请求（可选）：`displayName`、`avatar`、`birthYear`、`sex`、`tags`、`advisorId`、`consent`、`status`、`demo`、`externalUserId`。响应 `200`：patient。

- `birthYear`：整数，`1900`–当前年；`sex`：`male` / `female` / `unspecified`。
- 两者都接受 `null` 表示清空（回到「档案没有这项」）；值非法返回 `422 VALIDATION_FAILED`。
- 只记录字段名到审计，不把年龄/性别写进日志正文；未填时事实卡不输出该行，也不推断。

### `DELETE /patients/{id}`

角色：admin。软删除；有进行中草稿时返回 `409 CONFLICT`（先处理草稿或改状态为 `archived`）。响应 `204`。

### 记忆

#### `GET /patients/{id}/memories?category=&includeDeleted=false`

角色：全部。响应 `200`：`{ "items": [memory], "page": 1, "pageSize": 50, "total": 4 }`，按 `category`、`createdAt` 排序。默认 `pageSize=50`。

#### `POST /patients/{id}/memories`

角色：admin / supervisor。请求：

```json
{ "category": "dietary_taboo", "content": "对海鲜过敏", "subject": "self", "sourceText": "我对海鲜过敏" }
```

响应 `201`：memory，`createdBy="staff"`、`createdById=当前账号`。错误：`VALIDATION_FAILED`（`content` 超 200 字）。

#### `PATCH /memories/{id}`

角色：admin / supervisor。请求：`category`、`content`、`subject`。响应 `200`：memory；写审计 `memory.update`。

#### `DELETE /memories/{id}`

角色：admin / supervisor。软删除；写审计 `memory.delete`。响应 `204`。Agent 下一轮不再引用。

### 主动计划

#### `GET /patients/{id}/care-plans?status=pending|done|cancelled`

角色：全部。响应 `200`：`{ "items": [care_plan], ... }`，按 `when` 升序。

#### `POST /patients/{id}/care-plans`

角色：admin / supervisor。请求：

```json
{ "title": "提醒量血压", "when": 1762732800000, "rrule": null, "source": "staff" }
```

响应 `201`：care_plan。`when` 不能早于当前时间（否则 `VALIDATION_FAILED`）。

#### `POST /care-plans/{id}/cancel`

角色：admin / supervisor。响应 `200`：care_plan（`status=cancelled`）。已 `done` 返回 `409 IMMUTABLE_RESOURCE`。

### 办事记录与时间线

#### `GET /patients/{id}/actions?page=&pageSize=`

角色：全部。响应 `200`：`{ "items": [agent_action], ... }`，按 `createdAt` 倒序。

#### `GET /patients/{id}/timeline?page=&pageSize=`

角色：全部。**按 `at` 倒序返回，最新事件在第一页**；默认 `page=1`、`pageSize=20`。响应 `200`：

```json
{
  "items": [
    {
      "id": "evt_...",
      "at": 1762646100000,
      "type": "verification",
      "actor": { "type": "system", "name": "system" },
      "title": "核验通过",
      "detail": "与草稿一致",
      "draftId": "draft_1001",
      "verificationOutcome": "verified"
    },
    {
      "id": "evt_...",
      "at": 1762645860000,
      "type": "draft",
      "actor": { "type": "agent", "name": "小安" },
      "title": "生成第 1 版草稿",
      "detail": "晚上建议清淡一点…",
      "draftId": "draft_1001",
      "verificationOutcome": null
    },
    {
      "id": "evt_01j9ze5f6g7h8j9k0m1n2p3q4r",
      "at": 1762645800000,
      "type": "inbound",
      "actor": { "type": "patient", "name": "张女士" },
      "title": "客户发来消息",
      "detail": "晚上吃点什么好",
      "draftId": null,
      "verificationOutcome": null
    }
  ],
  "page": 1,
  "pageSize": 20,
  "total": 3
}
```

`type`：`inbound` / `draft` / `revision` / `delivery` / `verification` / `memory` / `care_plan` / `alert` / `note`。

记忆被修正（内容 / 分类 / 归属变化）时，除 `createdAt` 的「记录记忆」外，还会在 `revisedAt` 额外返回一条 `memory` 事件，`title` 为「修正记忆」，`detail` 为修正后的内容。

### 饮食记录

#### `GET /patients/{id}/meal-logs?from=&to=&page=`

角色：全部（`patient.read`）。响应 `200`：`{ "items": [meal_log], ... }`，按 `createdAt` 倒序。
有原图的记录返回 `photoUrl`（首张，`/zhiban/api/patients/{id}/meal-logs/{logId}/photo`）与
`photoUrls`（一条记录的全部原图，首张不带参数，其余为 `...?index=1`、`...?index=2`；无图为 `[]`）；
不返回服务器磁盘路径。同一条早餐记录可以关联多张图（如「煎饼 + 可乐」），前端必须全部展示，不能只显示首张。

#### `GET /patients/{id}/meal-logs/{logId}/photo?index=`

角色：全部（`patient.read`）。按记录 id 回读存档原图；多图记录用 `index` 选第几张（从 0 开始，缺省 0）。
`content-type` 按文件魔数判断（扩展名不可信），`cache-control: private, max-age=300`。
错误：`404 NOT_FOUND`（患者 / 记录 / 原图不存在，或 `index` 越界 / 非法）。

### 慢病管理

界面称「慢病管理」（原「健康档案」）。数据落在患者域 `chronic_profiles` 表，顾问手工录入与 Agent 对话提取共用同一份档案。

#### `GET /patients/{id}/chronic-profile`

角色：全部（`patient.read`）。响应 `200`：`{ "profile": ChronicProfile }`。没有记录时返回空档案（`conditions: []`、`medications: []`、`measurements: []`、`updatedAt: 0`），不返回 `404`。

```json
{
  "profile": {
    "patientId": "pat_01",
    "tenantId": "tn_default",
    "conditions": ["高血压", "2 型糖尿病"],
    "heightCm": 162,
    "weightKg": 58,
    "medications": [
      { "name": "氨氯地平", "dose": "5 mg", "frequency": "每日一次", "source": "advisor", "updatedAt": 1760000000000, "updatedBy": "李顾问" }
    ],
    "measurements": [
      { "id": "cme_12", "metric": "bp", "value": 138, "secondaryValue": 86, "measuredAt": 1760000000000, "source": "agent", "recordedAt": 1760000000000, "recordedBy": "Agent" }
    ],
    "notes": "近两周晨起血压偏高",
    "updatedAt": 1760000000000,
    "updatedBy": "李顾问"
  }
}
```

`metric` 枚举：`bp`（血压，需 `secondaryValue` 舒张压）、`glucose`（血糖，可带 `context`：空腹 / 餐后 2 小时 / 随机 / 睡前）、`hba1c`、`weight`、`heart_rate`、`uric_acid`、`ldl`。
`source` 枚举：`advisor`（顾问录入）/ `agent`（对话提取）/ `h5`（患者在 H5 口述或填写）。页面必须展示来源，避免把模型提取当成顾问确认过的事实；H5 来源不入顾问待办、不打扰顾问。`measurements` 按 `measuredAt` 倒序，单患者最多 500 条。

#### `PATCH /patients/{id}/chronic-profile`

角色：`patient.write`。请求体（至少一个字段）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `conditions` | array<string> | 整体替换；常见慢病可多选，也允许自定义诊断 |
| `heightCm` | number / null | 80–250；`null` 清除 |
| `weightKg` | number / null | 20–250；`null` 清除 |
| `medications` | array<object> | 整体替换；`name` 必填，可带 `dose` / `frequency` / `note` |
| `notes` | string / null | 最多 500 字；`null` 清除 |
| `measurements` | array<object> | 追加体征（兼容单条写法 `measurement`）；一次最多 5 条 |

响应 `200`：`{ "profile": ChronicProfile }`。来源固定写为 `advisor`，`recordedBy` 为当前账号显示名；操作写 `patient.chronic.update` 审计（只记字段名，不记体征数值）。
校验失败返回 `422 VALIDATION_FAILED`：血压缺舒张压、舒张压不小于收缩压、数值超范围、测量时间晚于当前时间等。

#### `GET /patients/{id}/service-plan`

角色：全部。响应 `200`：`{ "plan": { ... }, "sample": true }`。

---

## 6. 服务流与证据

### `ServiceFlowRow`

```json
{
  "id": "draft_1001",
  "source": "inbound",
  "groupId": "grp_01j9zd4e5f6g7h8j9k0m1n2p3q",
  "groupName": "糖友-张女士",
  "patientId": "pat_01j9zb2c3d4e5f6g7h8j9k0m1n",
  "patientName": "张女士",
  "advisorId": "adv_01j9zc3d4e5f6g7h8j9k0m1n2p",
  "advisorName": "李顾问",
  "summary": "晚上吃点什么好",
  "riskLevel": "low",
  "status": "VERIFIED",
  "mediaKinds": ["meal"],
  "version": 1,
  "fallback": false,
  "sandbox": false,
  "demo": false,
  "createdAt": 1762645800000,
  "durations": {
    "inboundToDraftMs": 60000,
    "draftToPushMs": 2000,
    "pushToAckMs": 180000,
    "ackToVerifiedMs": 185000
  }
}
```

`mediaKinds`：`image` / `meal` / `report` / `medicine` / `other`（`image` 为未分类兜底）；无图时 `[]`。语音不计入 `mediaKinds`：经腾讯云一句话识别转写成功后按文本处理，转写失败的消息不进入服务流；文件、视频不进入草稿链路，前端对这三类保留「暂不支持自动草稿」提示。

### `GET /service-flow`

角色：全部。Query：`groupId`、`advisorId`、`patientId`、`status`（可逗号多值）、`riskLevel`、`source`、`fallback`、`sandbox`、`from`、`to`、`sort`（默认 `-createdAt`）、`page`、`pageSize`。

响应 `200`：`{ "items": [ServiceFlowRow], "page": 1, "pageSize": 20, "total": 42 }`。

### `GET /service-flow/{draftId}`

角色：全部。响应 `200`：

```json
{
  "draft": { "id": "draft_1001", "body": "晚上建议清淡一点…", "version": 1, "revisions": [{ "version": 1, "body": "晚上建议清淡一点…", "instruction": null, "createdBy": "agent", "createdAt": 1762645860000 }], "sentVersion": 1, "riskLevel": "low", "status": "VERIFIED", "ruleIds": [], "ruleNames": [], "citedMemoryIds": ["mem_..."], "citedKnowledgeIds": ["knw_..."], "fallback": false, "sandbox": false, "demo": false, "cardTaskId": "task_1001", "pushAttempts": 1, "verifyAttempts": 1, "createdAt": 1762645800000, "pushedAt": 1762645880000, "ackedAt": 1762646060000, "verifiedAt": 1762646245000, "verificationId": "vrf_..." },
  "patient": { "id": "pat_...", "displayName": "张女士" },
  "group": { "id": "grp_...", "name": "糖友-张女士", "roomId": "wr..." },
  "advisor": { "id": "adv_...", "name": "李顾问" },
  "citations": {
    "memories": [{ "id": "mem_...", "category": "dietary_taboo", "content": "对海鲜过敏", "deletedAt": null }],
    "knowledge": [{ "id": "knw_...", "title": "晚餐建议在 19 点前完成", "deletedAt": null }]
  },
  "deliveries": [{ "id": "dly_...", "version": 1, "msgid": "msg_...", "roomId": "wr...", "text": "晚上建议清淡一点…", "sentAt": 1762646100000, "source": "archive", "sandbox": false, "createdAt": 1762646240000 }],
  "verification": { "id": "vrf_...", "outcome": "verified", "matchedMsgId": "msg_...", "matchedRoomId": "wr...", "matchedGroupName": "糖友-张女士", "similarity": 1, "attempts": 1, "checkedAt": 1762646245000, "sandbox": false },
  "timeline": [
    { "at": 1762645800000, "type": "inbound", "actor": "张女士", "title": "客户发来消息", "detail": "晚上吃点什么好" },
    { "at": 1762645860000, "type": "draft", "actor": "小安", "title": "生成第 1 版草稿" },
    { "at": 1762645880000, "type": "push", "actor": "system", "title": "推送到顾问企微" },
    { "at": 1762646060000, "type": "ack", "actor": "李顾问", "title": "点击已发送" },
    { "at": 1762646245000, "type": "verification", "actor": "system", "title": "核验通过" }
  ],
  "audit": [{ "id": "aud_...", "action": "draft.enqueue", "actorName": "system", "result": "success", "at": 1762645860000 }],
  "unverifiedAlerts": { "pending": 1, "resolved": 0 },
  "guardAlerts": { "pending": 1, "resolved": 0, "items": [{ "id": "alt_...", "kind": "redline", "severity": "warning", "status": "open", "title": "草稿命中高风险规则", "message": "命中规则：不诊断；风险等级 high", "note": null, "createdAt": 1762645860000, "resolvedAt": null }] }
}
```

发错群时 `verification.matchedGroupName` 是实际群名；`deliveries[].roomId` 与 `draft.groupRoomId` 不同。

`unverifiedAlerts` 统计这条草稿名下的未核验告警：`pending` 为尚未解决的条数。`status=UNVERIFIED` 且 `pending>0` 时，抽屉给出「标记已核实」入口（权限 `alert.write`）。

`guardAlerts` 统计这条草稿名下的红线（`redline`）与急症升级（`escalate`）告警，`pending` 为尚未处理的条数；抽屉逐个展示规则、风险等级和创建时间，并给出「处理」入口（`POST /alerts/{id}/resolve`，权限 `alert.write`）。告警在草稿落库前产生，创建事件里没有 `draftId`；guard 回填后补发 `alert.updated`，控制台按事件把关联补上，抽屉才能按 `draftId` 查到。

### `POST /service-flow/{draftId}/review`

角色：admin / supervisor（`alert.write`）。请求 `{ "note": "已在群里确认顾问用自己的话回复了客户" }`（必填，≤ 200 字）。响应 `200`：`{ "resolved": 1, "alertIds": ["alt_..."] }`。

关闭该草稿名下所有未解决的未核验告警，写审计 `draft.unverified.reviewed`（含备注长度与告警 id）。**草稿状态保持 `UNVERIFIED`**：核实的是「需要人看的这条已经看过了」，不把没有到手的事实改写成已送达。重复提交返回 `resolved: 0`，不报错。

### `GET /drafts/{draftId}/evidence.pdf`

角色：admin / supervisor（viewer `403`）。响应 `200 application/pdf`（`content-disposition: attachment`，`cache-control: no-store`）。内容：客户原话（含图片缩略图）、全部草稿版本与改稿要求、实发正文、存档 msgid 与时间、核验结果、引用与操作人；页脚导出人与生成时间。写审计 `evidence.export`。

错误：`404 NOT_FOUND`（草稿不存在）、`502 UPSTREAM_UNAVAILABLE`（企微插件未就绪或部署机缺少中文字体）。

### `GET /patients/{id}/records.pdf?from=&to=`

角色：admin / supervisor（viewer `403`）。按患者导出服务记录 PDF：默认最近 30 天，单次最多 200 条并在 PDF 中标注截断；`from` / `to` 接受毫秒时间戳或 ISO 8601，`from >= to` 返回 `422`。写审计 `records.export`。

错误：`404 NOT_FOUND`（患者不存在）、`502 UPSTREAM_UNAVAILABLE`（患者插件或企微插件未就绪、缺少中文字体）。

---

## 7. 服务群

> **实现状态（#60 上线）**：`GET /groups`、`PATCH /groups/{id}`、`GET /groups/{id}/members`、
> 绑定（`POST /groups/{id}/bindings`）已实现并有单测覆盖；
> `GET /groups/{id}` 与成员角色标注（`PATCH .../members/{id}`）仍为契约待实现。
> 控制台前端群页面已接入真实数据。
> 运维脚本 `npm run group:status` 基于本节接口，用于把演示群从 `pending` 改为 `serving`。
>
> **自动发现（#106）**：`zhiban-wecom` 每 5 分钟（`serviceGroupDiscovery.intervalMs`，可配置关闭或改间隔）
> 调客户联系 API `externalcontact/groupchat/list`，只发现企业创建的客户群；配置
> `serviceGroupDiscovery.ownerUserIds` 时只登记本环境群主名下的群。新群自动登记为
> `pending` 候选并出现在 `GET /groups?status=pending`。候选不拉存档消息、不生成草稿。

### `GET /groups`

角色：全部（`patient.read`）。Query：`status`、`advisorId`、`q`（匹配名称 / roomId）、`sort`（`lastActiveAt` / `name` / `updatedAt`，默认 `-lastActiveAt`）、`page`、`pageSize`。非法 `status` / `sort` 返回 `422`。

响应 `200`：`{ "items": [group], ... }`，`group` 含 `patientIds`、`consent`、`memberCount`、`externalMemberCount`、`demo`、`createdAt`、`updatedAt`；不含 `tenantId`、`deletedAt`，已软删除的群不返回。

### `GET /groups/{id}`

角色：全部。响应 `200`：

```json
{
  "group": { "id": "grp_...", "roomId": "wr...", "name": "糖友-张女士", "nameSource": "config", "status": "serving", "advisorId": "adv_...", "patientIds": ["pat_..."], "memberCount": 4, "externalMemberCount": 2, "consent": { "agreed": 2, "unknown": 0, "disagreed": 0 }, "lastActiveAt": 1762645800000, "demo": false },
  "advisor": { "id": "adv_...", "name": "李顾问" },
  "patients": [{ "id": "pat_...", "displayName": "张女士", "isPrimary": true }]
}
```

### `PATCH /groups/{id}`

角色：admin / supervisor（`patient.write`）。请求（至少一个字段）：`name`（同时把 `nameSource` 置为 `manual`，此后不再被企微群名同步覆盖）、`status`（`pending` / `serving` / `collect_only` / `disabled`）、`advisorId`。响应 `200`：group。

状态与存档白名单（#106）：

- `serving` / `collect_only` → 该群加入存档拉取白名单（`zhibanWecomAdmin.activateServiceGroup`）；
- `pending` / `disabled` → 移出白名单（`deactivateServiceGroup`）；
- 状态变更立即写入内存白名单，**下一轮存档轮询（默认 5 秒）即生效，无需重启**；
- 企微域未加载时（如仅患者域的测试装配）跳过同步，只改患者域状态。
- 控制台「开始服务」= 指定负责顾问 + 服务对象（`POST .../bindings { memberId }`）后
  再 `PATCH status=serving`；接口层仍允许直接改状态（运维脚本需要），UI 保证不会出现没有服务对象的服务中群。

错误：`404 NOT_FOUND`（群不存在）、`422 VALIDATION_FAILED`（字段为空、状态非法、顾问不存在）、`502 UPSTREAM_UNAVAILABLE`（白名单同步失败，状态已回滚为变更前值，提示「企微服务群同步失败，服务状态未变更」）。多字段一起提交时先整体校验，任一字段不合法则不写入任何字段。成功后写审计 `group.update`，记录本次修改的字段名，不记录字段值。

### `POST /groups/{id}/bindings`

角色：admin / supervisor（`patient.write`）。请求三选一：

```json
{ "memberId": "gm_..." }
```

```json
{ "patientId": "pat_..." }
```

```json
{ "newPatient": { "displayName": "周先生", "tags": ["作息"], "consent": "unknown" } }
```

`memberId` 是「开始服务」的指定服务对象：

- 只能是该群的**外部成员**；员工成员或未知成员返回 `422 VALIDATION_FAILED`；
- 该 `externalUserId` 已有患者时**直接复用**（一个客户多个群共用一位患者 / 一个 Agent），不会重复建档；
- 没有患者时按成员昵称建档，`advisorId` 取群当前负责顾问，并把患者身份指向该成员（`identityStatus=confirmed`、`identitySource=manual`、同意状态跟随成员）；
- 身份回填失败不回滚绑定（可在患者详情重新确认）。

响应 `201`：`{ "binding": { "id": "gbd_...", "groupId": "grp_...", "patientId": "pat_...", "isPrimary": true, "createdAt": 1762646400000, "deletedAt": null }, "patient": { "id": "pat_...", "displayName": "周先生" } }`。

错误：`CONFLICT`（该群已绑定该患者）、`404 NOT_FOUND`（群或患者不存在）、`422 VALIDATION_FAILED`（成员不存在 / 非外部成员 / 无绑定参数）。

### `DELETE /groups/{id}/bindings/{patientId}`

角色：admin / supervisor。软删除绑定；响应 `204`。

### `GET /groups/{id}/members`

角色：全部。响应 `200`：

```json
{
  "items": [
    { "id": "gm_...", "groupId": "grp_...", "externalUserId": "wm...", "externalUserIdTail": "a1b2c3", "displayName": "张女士", "isExternal": true, "staffUserId": null, "role": "self", "consent": "agreed", "lastActiveAt": 1762645800000, "annotatedBy": "acc_...", "annotatedAt": 1762000000000 },
    { "id": "gm_...", "groupId": "grp_...", "externalUserId": "wm...", "externalUserIdTail": "d4e5f6", "displayName": "张女士的女儿", "isExternal": true, "staffUserId": null, "role": "family", "consent": "agreed", "lastActiveAt": 1762000000000, "annotatedBy": "acc_...", "annotatedAt": 1762000000000 },
    { "id": "gm_...", "groupId": "grp_...", "externalUserId": null, "externalUserIdTail": null, "displayName": "李顾问", "isExternal": false, "staffUserId": "li.guwen", "role": "advisor", "consent": "agreed", "lastActiveAt": 1762646060000, "annotatedBy": null, "annotatedAt": null }
  ],
  "total": 3
}
```

### `PATCH /groups/{id}/members/{memberId}`

角色：admin / supervisor。请求 `{ "role": "family" }`。仅允许修改外部成员的 `role`（`self` / `family` / `unknown`）；内部员工角色由系统判定，传其他值返回 `422`。响应 `200`：group_member，写审计 `group.member.annotate`。

---

## 8. 顾问

### `GET /advisors?status=`

角色：全部。响应 `200`：

```json
{
  "items": [
    { "id": "adv_01j9zc3d4e5f6g7h8j9k0m1n2p", "tenantId": "tn_...", "wecomUserId": "li.guwen", "name": "李顾问", "status": "active", "seatExpireAt": 1794067200000, "chatBound": true, "online": true, "queueDepth": 1, "consecutiveMisroutes": 0, "pausedAt": null, "redlineHits": 2, "redlineOpen": 1, "redlineLastAt": 1762645800000, "createdAt": 1759500000000, "updatedAt": 1762645800000 }
  ],
  "page": 1,
  "pageSize": 20,
  "total": 3
}
```

- `redlineHits`：该顾问累计的员工发言红线命中条数（`kind=redline` 且 `advisorId` 指向该顾问），作为个人考核留痕。
- `redlineOpen`：其中状态为 `open` / `acknowledged` 的条数。
- `redlineLastAt`：最近一次命中时间；没有命中为 `null`。
- 明细用 `GET /alerts?kind=redline&advisorId=...` 查询。

### `POST /advisors`

角色：admin。请求：`{ "wecomUserId": "wang.guwen", "name": "王顾问", "seatExpireAt": 1794067200000 }`。响应 `201`：advisor。

### `PATCH /advisors/{id}`

角色：admin。请求（可选）：`name`、`seatExpireAt`、`status`。响应 `200`：advisor。`status=left` 前必须没有进行中草稿，否则 `409`。

### `POST /advisors/{id}/pause`

角色：admin / supervisor。请求 `{ "reason": "手动暂停" }`（可选）。响应 `200`：advisor（`status=paused`）。写审计 `advisor.pause`。

### `POST /advisors/{id}/resume`

角色：admin / supervisor。响应 `200`：advisor（`status=active`、`consecutiveMisroutes=0`）。写审计 `advisor.resume`。

### `POST /advisors/{id}/queue/release`

角色：admin / supervisor。把当前阻塞的草稿置为 `RELEASED`，推下一条。响应 `200`：

```json
{ "releasedDraftId": "draft_1005", "nextDraftId": "draft_1006" }
```

### `GET /advisors/{id}/performance?range=week`

角色：全部。B 档，响应 `200`：`{ "items": [...], "sample": true }`。前端显示示例数据标签。

---

## 9. 质检与告警

### `GET /alerts?kind=&status=&advisorId=&patientId=&draftId=&source=&from=&to=&page=`

角色：全部。默认按 `createdAt` 倒序，排除沙盒。`source` 取 `staff`（员工群发言）或 `draft`（AI 草稿）；取值非法时忽略该条件。响应 `200`：`{ "items": [alert], ... }`。

控制台「质检与告警」页展示健康红线（`kind=redline`），员工群发言与 AI 草稿两个来源都收，可用 `source` 过滤；发错群、未核验、超时、推送失败等运维类告警不在该页展示，分别到实时服务流与顾问页处理。

员工在服务群里的发言也会过红线质检，分两层：关键词初筛负责「不漏」，命中后交模型做语义复核，负责「不误报」。

- 没有可疑词：直接结束，不调模型；
- 命中且复核判定不违规（科普、建议就医、转述医生意见）：只写审计 `risk_rule.dismiss` 并发出 `risk_rule.dismissed`，**不产生告警**；
- 复核判定违规，或复核不可用（未接入 / 超时 / 报错）：生成 `kind=redline`、`title="员工发言命中红线"`、`source="staff"` 的告警，`advisorId` 指向发言人，`groupId` 指向群。

告警的 `message` 带发言人、群名、命中规则与**发言原文摘录**：以最早命中词为中心截取前后各 80 字，压成一行，超长时首尾标 `…`，保证触发告警的那句话一定在摘录里。日志、审计（含 `dismiss`）与规则命中事件仍不含正文。处置方式与其他告警一致（`POST /alerts/{id}/resolve`）。

告警带 `reviewStage` 告诉控制台判定停在哪一层：`semantic` = 语义复核确认违规；`keyword` = 只有关键词初筛（复核不可用时按保守策略告警）。`hitKeywords` 是实际命中的关键词，已排除否定句里的合规提醒，控制台只在它上面加底色。

草稿后校验（`source="draft"`）走同一套关键词匹配：`flag` 规则校验草稿正文时，同样跳过否定句与并列结构——「不要自己停药或减量」「请勿自行停药」「不建议自行减量」都算合规提醒，不抬高风险、不告警；否定不跨逗号、句号，「不用怕，加量到两片」仍算命中。

草稿侧也接语义复核（与员工发言共用复核会话，等待上限 4 秒）：关键词命中后交模型判断草稿是否真的在替客户下诊断/调药/承诺疗效。判为合规则 `flag` 规则不算命中（不计数、不告警，风险回到模型自评）；判为违规告警标 `reviewStage="semantic"`；复核不可用（未启用、超时、报错）按关键词保守处理并标 `reviewStage="keyword"`。`guide` / `escalate` 规则只看患者输入，不受复核结论影响，`kind=escalate` 的告警不带 `reviewStage`。

### `GET /alerts/unresolved-count?source=&kind=`

角色：全部。响应 `200`：`{ "open": 2, "acknowledged": 1, "total": 3 }`。可传 `source` 只看某一来源、`kind` 只看某一类型；菜单角标用 `kind=redline`，员工发言与草稿两类红线都计数，超时、推送失败等运维告警不占角标。角标用 SSE `alert.*` 增量更新，打开页面时调此接口校准。

### `GET /alerts/{id}`

角色：全部。响应 `200`：

```json
{
  "alert": { "id": "alt_...", "kind": "misroute", "severity": "critical", "status": "open", "title": "发错群", "message": "草稿发到了「减重-刘先生」", "draftId": "draft_1003", "patientId": "pat_...", "advisorId": "adv_...", "groupId": "grp_...", "source": "draft", "note": null, "resolvedBy": null, "resolvedAt": null, "escalatedTo": null, "createdAt": 1762640000000, "updatedAt": 1762640000000, "sandbox": false },
  "draft": { "id": "draft_1003", "summary": "晚上吃点什么好", "status": "MISROUTE_ALERT", "riskLevel": "low" },
  "patient": { "id": "pat_...", "displayName": "孙女士" },
  "advisor": { "id": "adv_...", "name": "李顾问" }
}
```

### `POST /alerts/{id}/resolve`

角色：admin / supervisor。请求 `{ "note": "已电话提醒顾问" }`（必填，≤ 200 字）。响应 `200`：alert（`status=resolved`）。写审计 `alert.resolve`。已解决返回 `409`。

### `POST /alerts/{id}/release-queue`

角色：admin / supervisor。响应 `200`：`{ "alert": { ... }, "releasedDraftId": "draft_1005", "nextDraftId": "draft_1006" }`。写审计 `advisor.queue.release`。

### `POST /alerts/{id}/restore-advisor`

角色：admin / supervisor。解除 `ADVISOR_PAUSED`。响应 `200`：`{ "alert": { ... }, "advisor": { ... } }`。写审计 `advisor.resume`。

---

## 10. 知识库 / 风险规则 / 话术库

### `GET /knowledge?category=&enabled=&q=&page=&pageSize=`

角色：全部。响应 `200`：`{ "items": [knowledge], page, pageSize, total }`，按 `category`、`title` 排序。

- `enabled` 只接受 `true` / `false`，其它值返回 `422 VALIDATION_FAILED`。
- `page` 默认 1；`pageSize` 默认 50，上限 200。
- 只返回未删除条目；`deletedAt` 在响应中统一为 `null`（后端记录用 `undefined`）。

### `GET /knowledge/categories`

角色：全部。响应 `200`：

```json
{ "items": [{ "category": "饮食建议", "count": 8 }, { "category": "作息管理", "count": 5 }] }
```

只统计未删除条目，按分类名排序。

### `POST /knowledge`

角色：admin。请求：`{ "category": "饮食建议", "title": "晚餐建议在 19 点前完成", "content": "……", "enabled": true }`。响应 `201`：knowledge。保存后重新生成 skill 资源，下一轮生效。

- `category`、`title`、`content` trim 后不能为空；`title` ≤ 60 字、`content` ≤ 2000 字、`category` ≤ 30 字，否则 `422`。
- `enabled` 缺省为 `true`；不是布尔值返回 `422`。
- 同一分类下已存在同名条目返回 `409 CONFLICT`；不同分类允许同名。

### `PATCH /knowledge/{id}`

角色：admin。请求：`category`、`title`、`content`、`enabled`。响应 `200`：knowledge。

- 条目不存在或已删除返回 `404`。
- 修改后与同分类其它条目重名返回 `409 CONFLICT`。

### `DELETE /knowledge/{id}`

角色：admin。软删除；响应 `204`。重复删除保持 `204`，不重复写审计。

写操作写控制台审计 `knowledge.created` / `knowledge.updated` / `knowledge.deleted`，`detail` 只含标题与分类，不含正文。

### `GET /risk-rules?kind=&enabled=`

角色：全部。响应 `200`：`{ "items": [risk_rule], "total": 7 }`。`builtin=true` 的红线只读。

### `POST /risk-rules`

角色：admin。只能创建 `kind="keyword"`：

```json
{ "kind": "keyword", "name": "急症-胸痛", "keywords": ["胸口痛", "胸痛"], "riskLevel": "high", "action": "escalate", "enabled": true }
```

响应 `201`：risk_rule。`kind="redline"` 返回 `422 VALIDATION_FAILED`。

- `name` trim 后非空且 ≤ 40 字；`keywords` 1–20 个，逐项 trim、去重，每个 ≤ 30 字。
- `riskLevel` ∈ `low | medium | high`；`action` ∈ `flag | guide | escalate`，缺省 `flag`；`enabled` 缺省 `true`。
- 类型或枚举非法返回 `422`。

### `PATCH /risk-rules/{id}`

角色：admin。请求：`name`、`keywords`、`riskLevel`、`action`、`enabled`。内置规则返回 `409 BUILTIN_RULE`。响应 `200`：risk_rule。

- 规则不存在返回 `404`；字段校验与创建一致。
- 只校验传入字段，未传字段保持原值。

### `DELETE /risk-rules/{id}`

角色：admin。内置规则 `409 BUILTIN_RULE`；规则不存在 `404`；关键词规则响应 `204`。

写操作写控制台审计 `rule.created` / `rule.updated` / `rule.deleted`，`detail` 含规则 id、`kind`、名称与启停/改名前后的变化，不含关键词正文。

### `GET /scripts?category=&q=&enabled=`

角色：全部。响应 `200`：`{ "items": [script_template], "total": 3, "sample": false }`，按 `category`、`title` 排序。

- `enabled` 只接受 `true` / `false`，其它值返回 `422 VALIDATION_FAILED`。
- `q` 匹配标题、正文或标签（不区分大小写）；`category` 精确匹配。
- 只返回未删除条目。`sample` 恒为 `false`（示例数据仅存在于 mock 模式）。

### `POST /scripts`

角色：admin。请求：`{ "category": "饮食", "title": "晚餐建议", "content": "……", "tags": ["复诊"], "enabled": true }`。响应 `201`：script_template。

- 话术供顾问在企微私聊机器人查询；启用的条目也会被挑选成草稿的**语气参考**（见下），但正文永远不会自动发送，草稿仍由顾问确认后手工发出。
- 响应中的 `hits` 是草稿引用次数：只数成功的 `reply_draft` 里声明的 `citedScriptIds`，同一轮重复 id 只 +1，停用/已删除/未知 id 不计；新建时恒为 `0`。`lastHitAt` 是最近一次引用时间，从未引用为 `null`。
- 响应中的 `injections` 是草稿提示词注入次数：Runtime 每挑中一条就发一次 `script.injected`，控制台据此 +1；同一回合重复 id 只计一次（含改稿回合）。它与 `hits` 分开，用于区分「检索到但模型没引用」和「压根没检索到」。
- `category`、`title`、`content` trim 后不能为空；`category` ≤ 30 字、`title` ≤ 60 字、`content` ≤ 2000 字，否则 `422`。
- `tags` 0–5 个，逐项 trim、去重，每个 1–10 字；`enabled` 缺省 `true`，非布尔值 `422`。

### `PATCH /scripts/{id}`

角色：admin。请求：`category`、`title`、`content`、`tags`、`enabled`；至少一个字段，否则 `422`。响应 `200`：script_template。只校验传入字段，未传字段保持原值；不存在或已删除返回 `404`。

### `DELETE /scripts/{id}`

角色：admin。软删除；响应 `204`。不存在或已删除返回 `404`。

写操作写控制台审计 `script.created` / `script.updated` / `script.deleted`，`detail` 含话术 id、分类、标题与本次改动字段名，**不含正文**。

### 话术如何进入草稿

患者 Agent 每轮按本轮消息从**启用且未删除**的话术里挑最多 3 条，作为 `【团队话术参考】` 注入提示词：

- 匹配顺序：分类名直接出现（4 分）> 内置分类触发词命中（3 分，如「吃/饭/餐」→ 饮食）> 标签命中（2 分）；同分按标题排序。
- 一条都不相关就不注入，不拿通用话术凑数。
- 单条截断 300 字，整块上限 900 字。
- 提示词里带 `id`，模型用到了就填进 `reply_draft.citedScriptIds`，用于 `hits` 统计。
- 挑中条目时 Runtime 发 `script.injected { scriptIds, turnId, patientId, groupId }`（只带 id，不带正文），控制台据此累加 `injections`。
- 主动关怀回合（没有患者输入）和沙盒回合不注入。

### 话术在企微内的查询（1:1）

> #167 后，`话术 …` 关键词路径已退役为顾问 Agent 工具。顾问直接用自然语言问，
> Agent 调 `advisor_search / advisor_get(scope=script)` 返回话术原文，机器人只回本人。
> 下面的旧指令描述仅用于理解历史行为，不再生效。

- `话术` / `话术 <关键词>` / `话术 <关键词> <编号>`：旧的关键词匹配已移除，
  由顾问 Agent（`zhiban-advisor`）接管；返回最多 5 条编号列表，编号选择与
  `advisor_get` 共用（见 §10.1）。
- 看过列表后直接发 `<编号>`（如 `1`）：命中「纯编号」命令，取上一条列表的第 N 条；
  没有可选的列表时提示重新搜索，不按改稿指令处理。

机器人只回复发问员工本人，**不向客户群发送任何消息（F1）**；顾问复制后自行粘贴。

### 顾问 1:1 命令表与顾问 Agent（#167）

顾问 1:1 文本路由（`zhiban-wecom`）：

| 输入 | 处理 |
|---|---|
| `帮助` / `指令` / `能做什么` | 静态文案（闭集命令表） |
| `我的待办` / `今天待办` | 确定性取数 + 格式化，与 `advisor_overview` 工具共用同一格式化函数 |
| `重置对话` | 新建会话并清空上下文，回执「已清空上下文」 |
| 纯编号 `1`–`9` | 取上一条列表的第 N 条（列表由 `advisor_search` 写入进程内存，30 分钟过期） |
| 其余全部 | 交给 `zhiban-advisor` 的 DSH Agent 回合 |

`知识` / `话术` / `为什么红线` / `我的草稿` 关键词路径已退役，不再单独匹配；
问法变化由 Agent 承担，命令表只允许变短。

Agent 工具（v1，注册在 `zhiban-advisor`）：

| 工具 | 语义 | 参数 |
|---|---|---|
| `advisor_overview` | 待办快照（草稿 / 承诺 / 告警 / 待回复计数 + 活动草稿元数据） | 无 |
| `advisor_search` | 按 scope 在本人名下资源里找：patient / knowledge / script / alert | `scope` + `query` |
| `advisor_get` | 按 id 取单条详情：patient / knowledge / script / alert / rule（rule 只支持 get） | `scope` + `id` |
| `patient_chronic` | 一位患者的**事实卡**：年龄性别 / 疾病 / 身高体重 / 用药 / 最近 3 条体征 / 最近 2 条饮食 / 长期记忆（过敏忌口、口味偏好） | `patientId` |
| `patient_meals` | 一位患者某一天的饮食记录（餐次 / 食物 / 时间 / 置信度）；文字回复后补发最多 3 张原图（≤2MB、JPG/PNG，失败只跳过） | `patientId` + 可选 `date`（YYYY-MM-DD，默认今天） |

患者检索（`advisor_search(scope=patient)`）支持按昵称、标签、患者 id、外部联系人 id（含尾号）匹配。
患者归属：已分配顾问的患者只对该顾问可见；未分配顾问的患者在绑定群也没有其他顾问、
且在职顾问不超过 1 人时可见（P1 单顾问部署的存量数据）。

知识 / 话术 / 规则一律返回机构原文，Agent 不得改写；查不到如实说没有，不编造数值。

---

## 11. 技能市场与方案包

### `GET /skills`

角色：全部。响应 `200`：

```json
{
  "installed": [
    { "id": "skl_zhiban-wecom", "name": "企微服务通道", "description": "存档轮询、机器人推送、回读核验", "version": "1.0.0", "status": "enabled", "pluginId": "zhiban-wecom", "capabilities": ["archive", "bot", "verify"], "tier": "A" },
    { "id": "skl_zhiban-memory", "name": "长期记忆", "description": "抽取、注入、可查可改可删", "version": "1.0.0", "status": "enabled", "pluginId": "zhiban-memory", "capabilities": ["memory"], "tier": "A" },
    { "id": "skl_zhiban-care", "name": "主动关怀", "description": "按计划主动起草关怀消息", "version": "1.0.0", "status": "enabled", "pluginId": "zhiban-care", "capabilities": ["schedule"], "tier": "A" },
    { "id": "skl_zhiban-guard", "name": "健康红线", "description": "不诊断、不调药、不承诺疗效、急症引导就医", "version": "1.0.0", "status": "enabled", "pluginId": "zhiban-guard", "capabilities": ["risk"], "tier": "A" },
    { "id": "skl_zhiban-knowledge", "name": "知识问答", "description": "机构知识条目与命中统计", "version": "1.0.0", "status": "enabled", "pluginId": "zhiban-knowledge", "capabilities": ["knowledge"], "tier": "A" },
    { "id": "skl_meal-vision", "name": "餐食图片识别", "description": "识别食物、结合记忆点评、沉淀饮食记录", "version": "1.0.0", "status": "enabled", "pluginId": "zhiban-guard", "capabilities": ["vision", "meal_log"], "tier": "A" }
  ],
  "upcoming": [
    { "id": "skl_report-reading", "name": "体检报告解读", "description": "即将上线", "version": null, "status": "coming_soon", "pluginId": null, "capabilities": [], "tier": "C" },
    { "id": "skl_appointment", "name": "预约提醒", "description": "即将上线", "version": null, "status": "coming_soon", "pluginId": null, "capabilities": [], "tier": "C" },
    { "id": "skl-device", "name": "智能设备数据接入", "description": "血糖 / 血压设备直连", "version": null, "status": "coming_soon", "pluginId": null, "capabilities": [], "tier": "C" },
    { "id": "skl-miniapp", "name": "患者端小程序直连", "description": "即将上线", "version": null, "status": "coming_soon", "pluginId": null, "capabilities": [], "tier": "C" }
  ]
}
```

`installed` 来自 DSH 插件清单（#30 验证的读取能力），不是静态写死；`upcoming` 为静态配置。

### `GET /solution-packs`

角色：全部。响应 `200`：`{ "items": [solution_pack], "total": 6 }`。P1 只有「健康调理服务」为 `enabled`，其余 `coming_soon`。

---

## 12. 体验沙盒

所有沙盒接口角色：全部。数据带 `sandbox=true`，不计入统计。

### `POST /sandbox/session`

创建或恢复当前账号的沙盒会话。响应 `200`：

```json
{
  "session": {
    "id": "sbx_01j9zf6g7h8j9k0m1n2p3q4r5s",
    "patient": { "id": "pat_sandbox_acc_...", "displayName": "体验患者", "demo": false },
    "groups": [
      { "id": "grp_sandbox_1", "name": "体验客户群", "role": "primary" },
      { "id": "grp_sandbox_2", "name": "另一个客户群", "role": "other" }
    ],
    "createdAt": 1762640000000,
    "lastActiveAt": 1762646400000
  },
  "presets": [
    { "id": "preset_allergy", "label": "我对海鲜过敏", "kind": "text", "text": "我对海鲜过敏" },
    { "id": "preset_dinner", "label": "晚上吃什么好", "kind": "text", "text": "晚上吃什么好" },
    { "id": "preset_meal_photo", "label": "发一张餐食照片", "kind": "image", "mediaId": "med_sample_meal_01" }
  ],
  "guideSteps": [
    { "step": 1, "title": "告诉 Agent 一件重要的事", "hint": "点击「我对海鲜过敏」" },
    { "step": 2, "title": "看记忆面板", "hint": "右侧出现一条饮食禁忌记忆" },
    { "step": 3, "title": "问一个相关问题", "hint": "点击「晚上吃什么好」，草稿会避开海鲜" },
    { "step": 4, "title": "试试四种发送方式", "hint": "照发 / 改写后发 / 发到别的群 / 只点已发送" }
  ],
  "quota": { "dailyLimit": 100, "usedToday": 6, "remaining": 94 }
}
```

### `GET /sandbox/session`

响应 `200`：同上（无 `presets` / `guideSteps` 时可只返回 session + quota）。

### `POST /sandbox/session/reset`

清空该账号的沙盒患者、记忆、草稿、核验与事件。响应 `200`：新的 session + `quota`。

### `POST /sandbox/messages`

模拟客户在群里发消息。请求：

```json
{ "kind": "text", "text": "我对海鲜过敏" }
```

```json
{ "kind": "image", "mediaId": "med_..." }
```

响应 `202`：

```json
{ "messageId": "msg_sbx_01j9...", "acceptedAt": 1762646400000, "quota": { "usedToday": 7, "remaining": 93 } }
```

Agent 回合异步进行，结果通过 SSE `sandbox.*` 推送；无 SSE 时用 `GET /sandbox/state` 轮询。超限 `429 LIMIT_EXCEEDED`。

### `GET /sandbox/state?since=`

轮询兜底。响应 `200`：

```json
{
  "session": { "id": "sbx_...", "lastActiveAt": 1762646400000 },
  "messages": [{ "id": "msg_sbx_...", "at": 1762646400000, "sender": "customer", "kind": "text", "text": "我对海鲜过敏" }],
  "memories": [{ "id": "mem_...", "category": "dietary_taboo", "content": "对海鲜过敏", "createdAt": 1762646410000 }],
  "drafts": [{ "id": "draft_...", "version": 1, "body": "……", "status": "PUSHED", "createdAt": 1762646420000 }],
  "verification": null,
  "events": [{ "id": "evt_...", "type": "memory.created", "at": 1762646410000, "data": {} }],
  "quota": { "dailyLimit": 100, "usedToday": 7, "remaining": 93 }
}
```

`since` 为毫秒时间戳，只返回该时刻之后的事件。

### `POST /sandbox/drafts/{draftId}/actions`

模拟顾问在手机上的四种操作。请求：

```json
{ "action": "send_original" }
```

```json
{ "action": "send_edited", "editedBody": "晚上建议吃得清淡一些…" }
```

```json
{ "action": "send_wrong_group", "targetGroupId": "grp_sandbox_2" }
```

```json
{ "action": "ack_only" }
```

| action | 产生 outcome |
|---|---|
| `send_original` | `verified` |
| `send_edited` | `edit_sent` |
| `send_wrong_group` | `misroute` |
| `ack_only` | `unverified` |

响应 `200`：

```json
{
  "outcome": "verified",
  "draftStatus": "VERIFIED",
  "verification": { "id": "vrf_...", "outcome": "verified", "matchedMsgId": "msg_sbx_...", "matchedRoomId": "grp_sandbox_1", "matchedGroupName": "体验客户群", "similarity": 1, "attempts": 1, "checkedAt": 1762646480000, "sandbox": true }
}
```

错误：`NOT_FOUND`（草稿不属于本账号沙盒）、`CONFLICT`（已终态）。

### `POST /sandbox/uploads`

`multipart/form-data`，字段 `file`（JPG / PNG，≤ 10 MB）。响应 `201`：

```json
{ "mediaId": "med_sbx_...", "url": "/zhiban/api/media/med_sbx_...", "width": 1280, "height": 960, "size": 284123 }
```

---

## 13. 媒体

### `GET /media/{mediaId}`

角色：登录用户。返回二进制，`Content-Type` 按实际类型，`Cache-Control: private, max-age=300`。

- 未登录：`401 UNAUTHORIZED`。
- 跨租户：`404 NOT_FOUND`。
- 沙盒媒体只能由创建它的账号读取。
- 前端 `<img>` 直接使用此地址，不暴露磁盘路径（#57）。

---

## 14. 账号 / 审计 / 安全 / 开通

### `GET /accounts?role=&status=`

角色：admin。响应 `200`：`{ "items": [account], ... }`，不含 `platform` 账号与密码哈希。

### `POST /accounts`

角色：admin。请求：`{ "username": "wang.guwen", "displayName": "王顾问", "role": "viewer", "scope": "self", "advisorId": "adv_...", "password": "**********" }`。响应 `201`：account。错误：`CONFLICT`（用户名重复）；`scope=self` 未绑定顾问或顾问不存在返回 `422 VALIDATION_FAILED`；`admin` 只能 `scope=tenant`。

### `PATCH /accounts/{id}`

角色：admin。请求：`displayName`、`role`、`status`、`scope`、`advisorId`。不能停用或降级自己（`409`）。响应 `200`：account。

### `POST /accounts/{id}/reset-password`

角色：admin。请求 `{ "newPassword": "**********" }`。响应 `204`。写审计 `account.reset_password`。

### `DELETE /accounts/{id}`

角色：admin。软删除；不能删除自己（`409`）。响应 `204`。

### 绑定企微成员（`wecomUserId`，需求见 §2 扫码登录）

`POST /accounts` 与 `PATCH /accounts/{id}` 接受 `wecomUserId`（企微 userid，1–64 位字母、数字与 `._@-`）。

- 租户内唯一：同一个 userid 只能绑一个账号，重复返回 `409 CONFLICT`。
- `PATCH` 传 `null` 或空串表示解绑；不传表示不改。
- 扫码登录只按这里匹配账号，**不自动建号、不自动分配角色**；可见范围内但未绑定 → `403`。

### `GET /accounts/permission-matrix`

角色：全部。响应 `200`：§1.6 的机器可读版本：

```json
{
  "roles": [
    { "role": "admin", "label": "机构管理员", "permissions": ["*"] },
    { "role": "supervisor", "label": "主管", "permissions": ["tenant.read", "patient.read", "patient.write", "draft.read", "alert.read", "alert.write", "advisor.operate", "audit.read", "export", "onboarding.submit", "sandbox.use"] },
    { "role": "viewer", "label": "只读", "permissions": ["tenant.read", "patient.read", "draft.read", "alert.read", "audit.read", "sandbox.use"] }
  ]
}
```

### `GET /audit?actorType=&actorId=&action=&targetType=&targetId=&result=&from=&to=&page=`

角色：全部。响应 `200`：`{ "items": [audit_event], ... }`，按 `at` 倒序。`detail` 已脱敏。

### `GET /audit/export.csv?<同上筛选>`

角色：admin / supervisor。响应 `200 text/csv; charset=utf-8`（带 BOM，Excel 中文正常）。写审计 `audit.export`。

### `GET /settings/wecom/status`

角色：全部。响应 `200`：

```json
{
  "archive": { "status": "green", "lastPolledAt": 1762646390000, "lastSeq": 128431, "lagSeconds": 4, "message": "正常" },
  "bot": { "status": "green", "connectedSince": 1762600000000, "lastDisconnectAt": null, "message": "长连接正常" },
  "host": { "status": "green", "uptimeSeconds": 86400, "version": "0.2.1-rc.5", "message": "运行中" },
  "seat": { "purchased": 1, "expiresAt": 1794067200000, "message": "1 个席位，2026-11-08 到期" },
  "checkedAt": 1762646400000
}
```

`status`：`green` / `yellow` / `red`。停止长连接后 30 秒内变红（#51）。

### `GET /settings/model`

角色：全部。响应 `200`：

```json
{ "model": "deepseek-v4.1-flash", "callsToday": 142, "avgLatencyMs": 3120, "fallbackCount": 3, "estimatedCostYuanToday": 0.86, "updatedAt": 1762646400000 }
```

### `GET /settings/security`

角色：全部（`tenant.read`）。响应 `200`：

```json
{
  "deployment": {
    "dataRegion": "中国大陆（腾讯云）",
    "modelRegion": "中国大陆",
    "modelService": "DeepSeek（境内）",
    "transport": "HTTPS（Secure Cookie）",
    "retentionNotice": "按合同约定；当前演示环境不自动删除",
    "dataStores": ["DSH 领域存储（业务数据与审计）", "沙盒与图片文件：/srv/zhiban/media", "企微会话存档（原文与实发核验）"]
  },
  "retention": { "notice": "按合同约定；当前演示环境不自动删除", "autoDelete": false },
  "roles": ["admin", "supervisor", "viewer"],
  "access": { "roles": [{ "role": "viewer", "label": "只读", "permissions": ["tenant.read"] }] },
  "audit": { "enabled": true, "exportable": true, "retention": "不自动删除", "events30d": 42, "exports30d": 3, "lastExportAt": 1762646400000 },
  "consent": { "agreed": 6, "unknown": 3, "disagreed": 1, "total": 10 },
  "pdf": { "fontConfigured": true },
  "generatedAt": 1762646400000
}
```

内容必须是真实部署事实：`deployment` 来自 zhiban-console 插件配置（`deployment.region` / `deployment.modelRegion` / `deployment.modelService`），`deployment.transport` 按 `cookieSecure` 判定；`retentionNotice` 直接来自 `tenant.settings`；`consent` 来自患者领域实时统计（患者插件未就绪时为 `null`）；`audit` 计数取最近 30 天的审计事件与导出动作（`evidence.export` / `records.export` / `audit.export`）；`pdf.fontConfigured` 表示部署机是否找到可用于 PDF 的中文字体。

相对 P1 初版契约，本接口新增了 `deployment.modelService` / `dataStores`、`retention`、`access`、`audit` 的近 30 天计数与 `pdf` 字段；原有字段保持不变。

### `GET /settings/onboarding`

角色：全部。响应 `200`：

```json
{
  "prerequisites": [
    { "id": "verify-subject", "title": "企微主体已认证", "owner": "customer", "days": 0, "materials": ["营业执照"] },
    { "id": "buy-archive", "title": "购买会话存档席位（按顾问人数）", "owner": "customer", "days": 1, "materials": ["顾问名单"] },
    { "id": "create-app", "title": "创建自建应用并授权客户群接口", "owner": "customer", "days": 1, "materials": ["企微管理员账号"] },
    { "id": "trusted-ip", "title": "配置可信 IP", "owner": "both", "days": 0, "materials": ["服务器公网 IP"] },
    { "id": "advisor-consent", "title": "顾问知情与授权", "owner": "customer", "days": 0, "materials": [] },
    { "id": "patient-consent", "title": "患者存档同意告知", "owner": "customer", "days": 1, "materials": ["告知话术"] }
  ],
  "timeline": { "minWorkdays": 3, "maxWorkdays": 5, "summary": "材料齐全后约 3–5 个工作日" },
  "pricing": { "archiveSeatPriceYuan": 900, "platformFeeText": "按方案报价", "currency": "CNY" },
  "entryPoints": ["工作台价值条下方引导卡片", "系统设置 → 开通正式服务"]
}
```

### `POST /settings/onboarding/requests`

角色：admin / supervisor（viewer `403`）。请求：

```json
{ "contactName": "赵经理", "contactPhone": "138****0000", "contactTitle": "运营负责人", "expectedAdvisors": 5, "expectedPatients": 200, "note": "希望下月上线", "consentToContact": true }
```

响应 `201`：onboarding_request。后端通过机器人通知我方负责人（#61），并写审计 `onboarding.submit`。

### `GET /settings/onboarding/requests?status=`

角色：admin。响应 `200`：`{ "items": [onboarding_request], ... }`。

### `PATCH /settings/onboarding/requests/{id}`

角色：`platform`。请求 `{ "status": "contacted" }`。响应 `200`：onboarding_request。租户角色调用返回 `404`。

---

## 15. SSE

### `GET /stream?types=draft.*,alert.*`

角色：登录用户。`text/event-stream`，连接保持；每 15 秒发送注释心跳 `: ping`。断线后前端重连，携带 `Last-Event-ID` 时服务端补发最近 5 分钟内的事件（内存环形缓冲，不保证跨重启）。

事件格式：

```text
id: evt_01j9zg7h8j9k0m1n2p3q4r5s6t
event: draft.pushed
data: {"id":"evt_...","type":"draft.pushed","at":1762646400000,"tenantId":"tn_...","sandbox":false,"data":{"draftId":"draft_1001","advisorId":"adv_...","status":"PUSHED"}}
```

`types` 支持前缀通配：`draft.*`、`sandbox.*`、`alert.*`。

每帧都带 `event: <type>`，属于**命名事件**：浏览器端必须按类型 `addEventListener('<type>', ...)` 监听，`onmessage` 只会收到未命名事件（本服务不发送）。断线重连成功后应先走一次 REST 校准，补齐断线期间的事件。

| 事件 | 触发 | `data` |
|---|---|---|
| `draft.created` | Agent 产出草稿并入队 | `{ draftId, patientId, groupId, advisorId, source, riskLevel, status }` |
| `draft.pushed` | 卡片 + 正文推送到顾问 | `{ draftId, advisorId, status, cardTaskId }` |
| `draft.acked` | 顾问在群里回复（存档自动判定）或侧边栏「跳过」 | `{ draftId, advisorId, ackAction, source }`；`source` 取 `archive` / `sidebar` / `card` |
| `draft.revised` | 顾问指令触发的第 N 版 | `{ draftId, version, instruction }` |
| `draft.verified` | 核验完成 | `{ draftId, outcome, matchedGroupName?, similarity? }` |
| `draft.failed` | 推送失败 / 死信 / 释放 | `{ draftId, status, errorCode? }` |
| `draft.released` | 管理员释放队列 | `{ draftId, advisorId, nextDraftId? }` |
| `alert.created` | 新告警 | `alert`（完整实体） |
| `alert.updated` | 告警状态变化或补上草稿关联 | `alert` |
| `alert.resolved` | 告警处理完成 | `alert` |
| `patient.created` / `patient.updated` | 患者变化 | `patient` 摘要 |
| `memory.created` / `memory.updated` / `memory.deleted` | 记忆变化 | `{ memoryId, patientId, category, subject }` |
| `care_plan.created` / `care_plan.fired` / `care_plan.cancelled` | 计划变化 | `{ planId, patientId, status, when }` |
| `meal_log.created` | 饮食记录新增 | `{ mealLogId, patientId, mealType }` |
| `group.updated` | 群状态 / 名称 / 顾问变化 | `group` 摘要 |
| `group.member.updated` | 成员角色标注变化 | `{ groupId, memberId, role }` |
| `advisor.updated` | 顾问状态 / 队列变化 | `advisor` 摘要 |
| `system.status` | 接入状态变化（绿黄红） | `{ archive, bot, host, seat }` 摘要 |
| `sandbox.message` | 沙盒收到客户消息 | `{ sessionId, message }` |
| `sandbox.draft` | 沙盒草稿生成 / 推送 | `{ sessionId, draft }` |
| `sandbox.memory` | 沙盒记忆变化 | `{ sessionId, memory }` |
| `sandbox.verification` | 沙盒四种动作产生结果 | `{ sessionId, outcome, verification }` |
| `sandbox.state` | 沙盒状态快照（重置 / 大变化） | `{ sessionId }` |

- 单条 `data` 一律是完整 JSON（不是行分隔的多段）。
- 事件也写 `audit_event` 的关键动作不受影响；SSE 是通知通道，不是事实来源。前端断线重连后必须用 REST 拉一次当前状态。

---

## 16. 页面数据覆盖表

> 验收要求：P1-scope §4 的每个页面、每个区块都能在下表中找到数据来源。

| 页面 | 区块 | 数据来源 | 档 |
|---|---|---|---|
| 工作台 | 价值条 | `GET /dashboard/value` | A |
| 工作台 | KPI | `GET /dashboard/kpis` | A |
| 工作台 | 团队关注 | `GET /dashboard/team-attention` | A |
| 工作台 | 趋势图、排行 | `GET /dashboard/value` 的 `trend` / `advisorRanking` | A |
| 工作台 | 开通引导卡片 | `GET /settings/onboarding` | A |
| 患者 Agent | 卡片墙列表 | `GET /patients` | A |
| 患者 Agent 主页 | 基本信息、标签 | `GET /patients/{id}` | A |
| 患者 Agent 主页 | 记忆 | `GET /patients/{id}/memories` + `PATCH/DELETE /memories/{id}` | A |
| 患者 Agent 主页 | 主动计划 | `GET /patients/{id}/care-plans` + `POST` | A |
| 患者 Agent 主页 | 办事记录 | `GET /patients/{id}/actions` | A |
| 患者 Agent 主页 | 对话时间线 | `GET /patients/{id}/timeline` | A |
| 患者 Agent 主页 | 饮食记录 | `GET /patients/{id}/meal-logs`、`GET /patients/{id}/meal-logs/{logId}/photo` | A |
| 患者 Agent 主页 | 慢病管理（原健康档案） | `GET/PATCH /patients/{id}/chronic-profile` | A |
| 患者 Agent 主页 | 服务计划 | `GET /patients/{id}/service-plan`（`sample:true`） | B |
| 实时服务流 | 列表 + SSE | `GET /service-flow`、`GET /stream` | A |
| 实时服务流 | 详情抽屉 | `GET /service-flow/{id}` | A |
| 实时服务流 | 未核验人工核实 | `POST /service-flow/{id}/review` | A |
| 实时服务流 | 图片缩略图 | `mediaKinds` + `GET /media/{id}` | A |
| 体验中心 | 沙盒全流程 | §12 全部接口 + `sandbox.*` SSE | A |
| 质检与告警 | 列表、详情 | `GET /alerts`、`GET /alerts/{id}` | A |
| 质检与告警 | 三种操作 | `resolve`、`release-queue`、`restore-advisor` | A |
| 质检与告警 | 菜单角标（员工发言与草稿红线） | `GET /alerts/unresolved-count?kind=redline` + SSE | A |
| 服务群 | 列表、状态、改名、绑定 | §7 | A |
| 服务群 | 成员角色标注 | `GET/PATCH /groups/{id}/members` | A |
| 服务群 | 同意状态 | `group.consent` | A |
| 顾问 | 列表、席位、暂停恢复 | §8 | A |
| 顾问 | 绩效 | `GET /advisors/{id}/performance`（`sample:true`） | B |
| 健康打卡 | 整页 | C 档介绍页，无接口 | C |
| 排班与交接 | 整页 | C 档介绍页，无接口 | C |
| 知识库 | 分类、条目、命中 | §10 | A |
| 风险规则 | 红线只读 + 关键词 CRUD | `GET/POST/PATCH/DELETE /risk-rules` | A |
| 话术库 | 整页 | `GET/POST/PATCH/DELETE /scripts` | A |
| 技能市场 | 已启用 / 即将上线 | `GET /skills` | A+C |
| 行业方案包 | 整页 | `GET /solution-packs` | B+C |
| 数据报表 | 整页 | `console/src/sample/` | B |
| 系统设置 · Agent 设定 | 表单 + 提示词只读预览 | `GET/PATCH /tenant`、`GET /settings/agent/prompt` | A |
| 系统设置 · 企微接入状态 | 四盏灯 | `GET /settings/wecom/status` + SSE | A |
| 系统设置 · AI 模型 | 统计 | `GET /settings/model` | A |
| 系统设置 · 账号与角色 | 列表、权限矩阵 | §14 | A |
| 系统设置 · 审计日志 | 列表、导出 | `GET /audit`、`GET /audit/export.csv` | A |
| 系统设置 · 数据与安全 | 事实、同意统计 | `GET /settings/security` | A |
| 系统设置 · 数据与安全 | 证据 / 记录导出 | `GET /drafts/{id}/evidence.pdf`、`GET /patients/{id}/records.pdf` | A |
| 系统设置 · 开通正式服务 | 清单、计算器、申请 | `GET /settings/onboarding`、`POST /settings/onboarding/requests` | A |

**缺口检查**：P1-scope §4 的所有 A 档区块都有接口；B 档全部标注 `sample`；C 档不需要接口。文件 / 视频不进入草稿链路（前端保留「暂不支持自动草稿」提示）；语音经 ASR 转写后以文本进入服务流。

---

## 17. Mock 与 fixtures

- fixtures 目录：`console/src/mock/fixtures/`，由本工作包维护；前端 mock 层（#42）直接加载。
- `manifest.json` 列出文件、实体、条数与契约版本；加载顺序按依赖：tenant → accounts → advisors → patients → groups → bindings → members → memories → care_plans → meal_logs → drafts → deliveries → verifications → alerts → knowledge → risk_rules → agent_actions → audit_events → onboarding_requests → skills → solution_packs → sse_events。
- **自洽要求**：所有外键都存在；`total` 与数组长度一致；价值看板数字可由 drafts/deliveries 复算；时间线递增；演示数据全部虚构，不出现真实姓名、手机号、健康档案。
- 图片：`photoUrl` 指向 `/zhiban/api/media/{mediaId}`，mock 层返回统一的占位图；不引用外网 URL。
- SSE：`sse_events.json` 提供一段可回放的事件序列，mock 层按 1.5–3 秒间隔推送，供 #43 演示动效。
- 前端切换真接口后，fixtures 保留用于组件测试。

| 文件 | 实体 | 条数 | 说明 |
|---|---|---|---|
| `tenant.json` | tenant | 1 | 虚构机构「安康健康管理中心」 |
| `accounts.json` | account | 3 | admin / supervisor / viewer |
| `advisors.json` | advisor | 3 | 含 1 位 paused |
| `patients.json` | patient | 6 | 2 位 `demo=true` |
| `groups.json` | group | 8 | serving ×6、collect_only ×1、pending ×1 |
| `group-bindings.json` | group_binding | 6 | 群 ↔ 患者 |
| `group-members.json` | group_member | 16 | 10 位外部成员，含家属标注、同意状态 |
| `memories.json` | memory | 9 | 覆盖 7 个分类 |
| `care-plans.json` | care_plan | 5 | pending / done / cancelled |
| `meal-logs.json` | meal_log | 4 | 含照片路径与置信度 |
| `drafts.json` | draft | 14 | 覆盖 10 种状态与三种采纳口径 |
| `deliveries.json` | delivery | 7 | 含 1 条发错群的 delivery |
| `verifications.json` | verification | 8 | verified ×5、edit_sent ×1、misroute ×1、unverified ×1 |
| `alerts.json` | alert | 5 | 覆盖 5 种类型 |
| `knowledge.json` | knowledge | 8 | |
| `risk-rules.json` | risk_rule | 7 | 4 条内置红线 + 3 条关键词 |
| `agent-actions.json` | agent_action | 10 | 覆盖各工具 |
| `audit-events.json` | audit_event | 12 | |
| `onboarding-requests.json` | onboarding_request | 1 | |
| `skills.json` | skill | 11 | 7 已启用 + 4 即将上线 |
| `solution-packs.json` | solution_pack | 6 | 1 启用 + 5 即将上线 |
| `scripts.json` | script_template | 8 | 仅 mock 示例，`sample:true` |
| `sse-events.json` | SSE | 10 | 服务流演示序列 |

---

## 18. 契约变更

1. **只做新增**：加接口、加字段、加枚举值。新增字段必须可空或有默认值。
2. 删改接口、字段或语义：先在 #62 评论说明原因与影响面，项目负责人确认后，同时更新本文与 [P1-data-model.md](./P1-data-model.md)，并更新 fixtures。
3. 后端实现与本契约不一致时，**以契约为准**；确认契约有误时按第 2 条走，不自行改实现。
4. 任何 PR 的「契约变更」一节必须列出：接口/字段、兼容性、需要前端配合的点。
5. P1 不引入 breaking change；确需 breaking 时新开 `/zhiban/api/v2`。

---

## 19. 企微侧边栏（顾问入口，不属于控制台）

> 新增于 #147。侧边栏是企微聊天工具栏里的 H5，**不经过控制台路由、不复用控制台会话**，因此不参与 §16 页面数据覆盖表；控制台与本接口的权限模型各自独立。
>
> 前缀 `/zhiban/sidebar`，响应统一 `Content-Type: application/json`、`Cache-Control: no-store`。

### 认证

- 会话令牌为 HMAC-SHA256 签名的 `{ advisorId, permissions, exp }`，放在 HttpOnly Cookie `zb_sidebar`；也接受请求头 `x-sidebar-session`（联调用）。
- 令牌由侧边栏自己的企微 OAuth 回调签发（#145），不走 `POST /auth/login`。
- 未配置签名密钥时**所有**接口返回 `401`；`/health` 除外。
- `401 UNAUTHENTICATED`：令牌缺失、过期或验签失败。
- `403 FORBIDDEN`：令牌有效，但该顾问不是这个群的负责人。

### `GET /zhiban/sidebar/health`

无需认证。响应 `200`：`{ "ok": true, "at": 1762645800000 }`。用于 nginx 与部署探活。

### `GET /zhiban/sidebar/auth/start`

无需认证。302 到企微 OAuth 静默授权（`snsapi_base`），`state` 为带时间戳的 HMAC，10 分钟内有效。

- 未配置 `corpId` / `agentId` / `agentSecret` / `publicBaseUrl` 时返回 `503` 的可读 HTML（「侧边栏未配置」），不做无意义跳转。

### `GET /zhiban/sidebar/auth/callback?code=&state=`

无需认证。校验 `state` → 用 code 换成员 `userid` → 按顾问名册映射 → 下发会话 Cookie → `302` 到 `/sidebar/`。

| 情况 | 状态 | 结果 |
|---|---|---|
| `state` 过期或不合法 | `400` | HTML「登录已失效」 |
| 企微换 code 失败 | `502` | HTML「登录失败」，日志只记错误类型与 errcode |
| 非企业成员（只有 openid） | `403` | HTML「无法识别成员」，不签发 Cookie |
| 名册中不存在或非 `active` | `403` | HTML「未开通侧边栏」 |
| 成功 | `302` | `Set-Cookie: zb_sidebar=…; Path=/; HttpOnly; SameSite=Lax; Secure`（HTTPS 下） |

Cookie 有效期与 `sessionTtlMs` 一致，默认 8 小时。日志不记录 code、token、userid。

### `GET /zhiban/sidebar/jsapi-config?url=`

需要会话。返回 `wx.agentConfig` 与 `wx.config` 两份签名；`url` 必须是 `publicBaseUrl` 同源的页面地址，否则 `400 URL_NOT_ALLOWED`。

```json
{
  "corpId": "ww…",
  "agentId": "1000212",
  "timestamp": "1762645800",
  "nonceStr": "9f…",
  "signature": "…",
  "config": { "timestamp": "1762645800", "nonceStr": "3c…", "signature": "…" },
  "jsApiList": ["getCurExternalContact", "getCurExternalChat"]
}
```

顶层字段是 `agentConfig` 签名，用**应用 ticket**（`/cgi-bin/ticket/get?type=agent_config`）；
`config` 是 `wx.config` 签名，用**企业 jsapi_ticket**（`/cgi-bin/get_jsapi_ticket`）。
两张票不能混用，否则企微返回 `agentConfig:fail`。两种 ticket 都在进程内缓存，失效前 5 分钟刷新；未配置凭据时返回 `503 OAUTH_UNAVAILABLE`。

前端还需要两个 JS 文件：`jweixin-1.2.0.js`（基础）与 `jwxwork-1.0.0.js`（提供 `wx.agentConfig`）。

### `GET /zhiban/sidebar/context?chatId=&externalUserId=`

首屏数据：会话信息 + 待回复 + 客户速览。只接受 `chatId`（群）与 `externalUserId`（单聊）两个参数；前端传 `roomId` 会被忽略，避免用内部群 id 绕过绑定校验。

响应 `200`：

```json
{
  "conv": { "served": true, "kind": "group", "name": "高血压管理 1 群" },
  "pending": {
    "openCount": 1,
    "oldestWaitSeconds": 7200,
    "open": [
      {
        "id": "pend_...",
        "customerName": "王阿姨",
        "excerpt": "明天几点复诊？",
        "reason": "question",
        "messageCount": 2,
        "waitSeconds": 7200,
        "aiReplied": false,
        "hasDraft": true,
        "draft": {
          "id": "draft_...",
          "body": "先别停药，今天下午来门诊看一下。",
          "riskLevel": "medium",
          "ruleNames": ["用药安全"],
          "createdAt": 1700000000000
        },
        "draftState": null
      }
    ]
  },
  "draft": null,
  "profile": {
    "bound": true,
    "name": "王阿姨",
    "tags": ["高血压"],
    "consent": "agreed",
    "identityStatus": "confirmed",
    "silentDays": 3,
    "advisorName": "李医生",
    "chronic": null,
    "carePlan": null
  }
}
```

- `conv.served=false` 表示当前会话不在服务范围，`conv.reason` 取 `DM_NOT_SUPPORTED`（单聊，存档链路暂不投递）或 `GROUP_NOT_FOUND`；此时 `pending` 为空、`profile` 为 `null`，HTTP 仍是 `200`。
- **昵称门控**：令牌 `permissions` 不含 `patient.read` 时，`conv.name`、`customerName`、`profile.name`、`profile.advisorName` 为 `null`，`profile.tags` 为 `[]`；`excerpt` 与等待时长照常返回——顾问本身就在这个会话里，看得见原始聊天。
- `aiReplied`：机器人已在该会话回应过，仅作提示，**不改变待回复状态**。
- `draft`（条目上）：该群**已生成、还没发出**的草稿（`status=PUSHED` 且 `createdAt` 不早于最新一条消息的时间，留 5 秒时钟容差）；只挂在会话里最新的一条上，其余条目为 `null`。按最新一条消息而不是条目首次进入待回复的时间过滤：客户又问了新问题时，上一轮的旧草稿不能再当作新问题的回答挂在下面。侧边栏只读，不触发生成；顾问在群里回复后，运行时从存档里本人发言自动判定已发送（留 5 秒时钟容差），草稿不再返回，也不需要顾问再手点。
- `draft`（响应根）：没有挂到待回复条目上的未发出草稿，形状同上；主动关怀、同事先回复后条目关闭、客户又发消息而队列里还是上一份草稿时用它单独展示。草稿没发出就一直占着顾问队列，所以即使没有待回复条目也要让顾问看见并能跳过；挂到条目上时为 `null`。
- `draftState`：草稿**还没生成出来**时的进度，`{ state: "queued" | "generating", since }`；同样只挂在最新一条上，已有 `draft` 或没有进行中的生成时为 `null`。`queued` 表示客户消息已进合并窗口（等客户说完），`generating` 表示患者回合正在跑。数据来自患者运行时的内存状态，不落盘；草稿推到 `PUSHED` 或超过 3 分钟未产出即退出。前端据此显示「草稿生成中」占位，并在占位期间把轮询缩短到 3 秒。
- `chronic` / `carePlan` 为 P1 预留位，当前恒为 `null`。
- 错误：`401` / `403`，格式同 §1.4。

### `POST /zhiban/sidebar/pending/{id}/close`

请求：`{ "reason": "dismissed" | "handled" | "transferred" }`，请求体上限 4 KB。`reason` 只允许这三个值，否则 `400 VALIDATION_FAILED`。侧边栏现在只发 `dismissed`（「跳过」：这条不发，草稿置为 `SKIPPED` 并释放队列）；`handled` / `transferred` 保留兼容旧客户端。

响应 `200`：`{ "ok": true, "id": "pend_...", "status": "dismissed" }`。

- 权限判断与 `GET /context` 完全一致：按条目所属群重新校验，不是负责人返回 `403`，条目不存在返回 `404`。
- 待回复条目上挂着草稿时，关闭会同步推进草稿状态（`dismissed` → `skipped`）；推进失败不影响条目关闭，只记错误类型。
- 写审计 `sidebar.pending.close`，字段只含条目 id、操作人、结果，**不含消息正文**。

### `POST /zhiban/sidebar/drafts/{id}/skip`

跳过一条没有待回复条目的草稿（响应根 `draft`）：这条不发，草稿置为 `SKIPPED`，释放该顾问的队列。无请求体。

响应 `200`：`{ "ok": true, "id": "draft_...", "status": "skipped" }`。

- 归属由运行时再判一次：草稿负责人或负责群的顾问才能操作，否则 `403 FORBIDDEN`；草稿不存在返回 `404 NOT_FOUND`；草稿已不在 `PUSHED`（并发的重复点击）返回 `409 DRAFT_NOT_PUSHED`；草稿链路未就绪返回 `503 ACK_UNAVAILABLE`。
- 已发送不需要调用本接口：运行时从存档里本人发言自动判定。

### `POST /zhiban/sidebar/events`

前端埋点，只收白名单事件：`sidebar.open`、`pending.view`、`pending.copy_excerpt`、`draft.copy`。

请求：`{ "event": "draft.copy", "itemId": "pend_..." }`（`itemId` 可选，超过 64 字符截断；其余字段全部丢弃）。白名单外返回 `400 VALIDATION_FAILED`。

响应 `200`：`{ "ok": true }`。事件以宿主事件 `sidebar.metric` 发出，只含事件名与条目 id，**不含正文、昵称**；上报失败不影响使用。

自动关闭（同事在群里回复）与手动跳过（侧边栏「跳过」）另由服务端上报 `pending.auto_closed` / `pending.close_manual`，带客户等待秒数。

### 存储

侧边栏自己的三张表，由 DSH 存储域 `zhiban_sidebar`（v1）管理，不进控制台的 `service_group` / `draft` 体系：

| 表 | 主键 | 内容 |
|---|---|---|
| `pending` | `id` | 待回复条目：会话键、客户、首末时间、条数、原文摘录（≤200 字）、判定原因、状态、关闭原因与关闭人 |
| `seen` | `msgid` | 已处理消息 id，用于存档重复投递去重 |
| `audit` | `at` + `action` | 手动关闭留痕 |

开放条目不过期；关闭条目与 `seen` 记录保留 7 天后由 `prune` 清理。

---

## 20. 控制台管理 Agent（运营助手，OPS-M1）

> 新增于 OPS-04（#324）/ OPS-06（#326），不改动本文件既有章节。部署、工具目录、确认状态机、权限与审计、手工验收详见 [P1-console-agent.md](./P1-console-agent.md)。
> 本节接口均位于前缀 `/zhiban/api` 下，沿用 §1 的 Cookie 认证、`Origin` 校验、统一错误格式与 `Cache-Control: no-store`。

角色与权限：`chat` / `history` / `reset` 需要 `patient.read`；`confirm` / `cancel` 需要 `patient.write`（viewer 调用返回 `403 FORBIDDEN`）；`platform` 账号一律 `404 NOT_FOUND`；未登录 `401 UNAUTHORIZED`。actor 由当前登录账号投影（租户、账号 id、显示名、角色、权限、已绑定的 `wecomUserId`），请求体不接受 actor 字段。

### `POST /console-agent/chat`

发送一条管理对话消息，同步等待本轮完成（非流式）。

请求：

```json
{
  "text": "把雁过留声移出客户 Agent",
  "pageContext": {
    "path": "/patients",
    "patientId": "pat_1",
    "patientName": "雁过留声"
  }
}
```

- `text`：必填字符串，trim 后 1–2000 字。
- `pageContext`：可选对象；`path` / `patientId` / `patientName` 均为可选字符串（trim 后 ≤200 字），未知字段忽略。

响应 `200`：

```json
{
  "sessionId": "zhiban-admin-<tenantId>-<accountId>",
  "status": "completed",
  "reply": "已生成待确认操作，请在界面确认后执行。",
  "pendingActions": [
    {
      "id": "act_...",
      "kind": "remove_patient_from_agent",
      "title": "把「雁过留声」移出客户 Agent",
      "summary": "移出后不再为他生成草稿；微信好友关系不变，之后可在「微信客户」重新设为客户。历史记录保留。",
      "target": { "patientId": "pat_1", "patientName": "雁过留声" },
      "expiresAt": 1762700600000
    }
  ]
}
```

- `status`：`completed` / `timeout` / `error` / `empty` / `busy`，业务状态均为 HTTP `200`；`error` 为脱敏的可读说明（如超时、繁忙、处理失败）。
- `pendingActions`：本轮工具生成的待确认操作视图；**不包含服务端 `payload`**（如完整 `externalUserId`）；用户确认前不会执行业务写操作。
- `reply` 可能为 `null`（无文本回复或出错时）；`sessionId` 在尚无会话时可能为空字符串。

错误：`401 UNAUTHORIZED`；`403 FORBIDDEN`（缺 `patient.read`）；`422 VALIDATION_FAILED`（请求体非对象、`text` 非法、`pageContext` 非法、坏 JSON）；`502 UPSTREAM_UNAVAILABLE`（`zhiban-console-agent` 未加载：「管理 Agent 未启用」）；`500 INTERNAL`（脱敏，不返回内部错误）。

### `POST /console-agent/actions/:id/confirm`

确认并执行一条待确认操作（当前支持 `remove_patient_from_agent` / `convert_external_contact`）。无请求体。

响应 `200`：

```json
{
  "ok": true,
  "actionId": "act_...",
  "status": "confirmed",
  "message": "已从客户 Agent 移除「雁过留声」，历史记录保留"
}
```

- `status` 可能为：`confirmed`（`ok:true`，已执行成功）、`expired`（已过期，未执行）、`conflict`（目标状态已变化，如患者已移出/改名、微信联系人已不在列表，未执行）、`failed`（权限/校验/执行失败，未执行或执行失败）、`not_pending`（重复确认或已被取消/处理，不重复执行）。非 `confirmed` 时 `ok:false`。
- 确认时服务端会重新校验权限（`patient.write`）、归属（`tenantId + accountId`）、有效期与目标状态。

错误：`401 UNAUTHORIZED`；`403 FORBIDDEN`（缺 `patient.write`）；`404 NOT_FOUND`（action 不存在、不属于当前账号，或路由判定的 `ACTION_NOT_FOUND`）；`422 VALIDATION_FAILED`（缺少/空 action id）；`502 UPSTREAM_UNAVAILABLE`（管理 Agent 确认服务未就绪）；`500 INTERNAL`（脱敏）。

### `POST /console-agent/actions/:id/cancel`

保留/取消一条待确认操作，不执行任何业务写操作。无请求体。

响应 `200`：

```json
{
  "ok": true,
  "actionId": "act_...",
  "status": "cancelled",
  "message": "已保留，未执行操作"
}
```

- `status` 可能为：`cancelled`（已取消，`ok:true`）、`expired`（已过期）、`failed`、`not_pending`（已处理/已取消/执行中）。
- 错误：同 confirm（权限、404、422、502、500）。

### `GET /console-agent/history`

查询当前账号最近的管理对话历史（按时间升序）。

查询参数：`limit`（可选，整数 1–100；缺省使用插件配置 `historyLimit`，默认 30；非整数、超范围返回 `422 VALIDATION_FAILED`）。

响应 `200`：

```json
{
  "items": [
    { "id": "msg_...", "role": "user", "text": "查一下雁过留声", "at": 1762700000000 },
    { "id": "msg_...", "role": "assistant", "text": "查到 1 位患者：雁过留声。", "at": 1762700000001 }
  ]
}
```

- 仅返回当前账号（租户内）消息，不包含其他账号/其他租户；不返回待确认 action 记录或服务端 payload。
- 错误：`401`、`403`、`422`（limit 非法）、`502`（服务未加载）、`500`。

### `POST /console-agent/reset`

清空当前账号的管理对话消息并重置管理会话（创建新会话/新工作区）；无请求体（显式发 `{}` 也可）。响应 `200`：

```json
{ "ok": true }
```

- 同时写入控制台审计 `console_agent.reset`（`targetType=console_agent`，`targetId=<accountId>`，不含对话正文）。
- 错误：`401`、`403`、`502`（服务未加载）、`500`。本接口不读取/校验请求体。

### 审计事件（控制台内部）

由 `zhibanConsoleAudit.append()` 写入控制台既有审计存储，action 前缀为 `console_agent.*`：

- `console_agent.tool`：工具调用结果（`detail`: `tool`, `outcome`=`ok|error|denied`, 可选 `targetTail`/`code`；不记录用户/助手正文、患者姓名、完整 externalUserId）。
- `console_agent.action`：确认/取消/过期/冲突/失败/拒绝（`detail`: `actionId`, `kind`, `outcome`, 可选 `targetTail`）。
- `console_agent.reset`：路由重置审计。

完整字段与脱敏规则见 [P1-console-agent.md](./P1-console-agent.md) §6。
