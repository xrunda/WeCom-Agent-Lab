/**
 * 给 Agent 用的 OpenAPI 3.1 规范。
 *
 * 与 server.ts 的路由保持一致；改接口时同步改这里和 agent-api.md。
 */
export const agentApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'WeCom Archive Gateway',
    version: '1.0.0',
    description:
      '企业微信会话存档只读网关。按 seq 增量拉取存档消息与媒体，并提供客户群目录。' +
      '只监听 127.0.0.1，经 SSH 隧道/内网访问；除文档与健康检查外都需要 Bearer token。' +
      '存档只保留最近 5 天，网关不落库，消费方必须自己持久化 seq。',
  },
  servers: [
    {
      url: 'https://zhiban.xrunda.com/archive-gateway',
      description: '公网 HTTPS 入口（Bearer token；限流）',
    },
    {
      url: 'http://127.0.0.1:3090',
      description: '部署机回环 / SSH 隧道（运维备选）',
    },
  ],
  security: [{ bearerAuth: [] }],
  paths: {
    '/': {
      get: {
        operationId: 'index',
        summary: '服务索引（纯文本）',
        security: [],
        responses: {
          '200': {
            description: '指向 /agent.md、/openapi.json、/health 的纯文本索引',
            content: { 'text/plain': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/agent.md': {
      get: {
        operationId: 'agentDoc',
        summary: '给 Agent 的 Markdown 文档',
        security: [],
        responses: {
          '200': {
            description: 'Agent 接入文档',
            content: { 'text/markdown': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/llms.txt': {
      get: {
        operationId: 'llmsTxt',
        summary: '/agent.md 的别名',
        security: [],
        responses: {
          '200': {
            description: '与 /agent.md 相同',
            content: { 'text/markdown': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/openapi.json': {
      get: {
        operationId: 'openapi',
        summary: '本 OpenAPI 规范',
        security: [],
        responses: {
          '200': {
            description: 'OpenAPI 3.1 文档',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    },
    '/health': {
      get: {
        operationId: 'health',
        summary: '健康检查',
        security: [],
        responses: {
          '200': {
            description: '服务状态',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Health' } } },
          },
        },
      },
    },
    '/messages': {
      get: {
        operationId: 'listMessages',
        summary: '按 seq 增量拉取会话存档明文',
        description:
          '语义同企微 GetChatData：返回 seq 之后的记录与 nextSeq。网关无状态、不过滤；' +
          '消费方持久化 nextSeq，并用 msgid 去重。消息为原样透传的存档 JSON，字段随 msgtype 变化。',
        parameters: [
          {
            name: 'seq',
            in: 'query',
            required: false,
            description: '上次返回的 nextSeq；首次传 0',
            schema: { type: 'integer', format: 'int64', minimum: 0, default: 0 },
          },
          {
            name: 'limit',
            in: 'query',
            required: false,
            description: '单批条数，1..1000',
            schema: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
          },
        ],
        responses: {
          '200': {
            description: '一批明文消息',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/MessagesResponse' } },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '502': { $ref: '#/components/responses/UpstreamError' },
          '504': { $ref: '#/components/responses/Timeout' },
        },
      },
    },
    '/media': {
      get: {
        operationId: 'getMedia',
        summary: '下载图片/语音/视频',
        description:
          '按 sdkfileid 流式返回二进制；内部 512K 分片拼接。默认单文件上限 100MB，超限截断并断开。不支持 Range。',
        parameters: [
          {
            name: 'sdkfileid',
            in: 'query',
            required: true,
            description: '消息里的 image.sdkfileid / voice.sdkfileid / video.sdkfileid',
            schema: { type: 'string', minLength: 1, maxLength: 4096 },
          },
        ],
        responses: {
          '200': {
            description: '二进制流',
            content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '502': { $ref: '#/components/responses/UpstreamError' },
          '504': { $ref: '#/components/responses/Timeout' },
        },
      },
    },
    '/groups': {
      get: {
        operationId: 'listGroups',
        summary: '客户群清单（按首见时间过滤）',
        description:
          '数据来自客户联系 API，每 5 分钟扫描一次。firstSeenAt 是网关首次看到该群的时间，' +
          '不是企微创建时间；真实创建时间用 /groups/{chatId} 的 createdAt。' +
          '未配置客户联系凭据时返回 503 GROUP_API_DISABLED。',
        parameters: [
          {
            name: 'since',
            in: 'query',
            required: false,
            description: '只返回 firstSeenAt >= since 的群（毫秒时间戳）',
            schema: { type: 'integer', format: 'int64', minimum: 0 },
          },
        ],
        responses: {
          '200': {
            description: '群快照',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/GroupSnapshot' } },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '503': { $ref: '#/components/responses/GroupsDisabled' },
        },
      },
    },
    '/groups/{chatId}': {
      get: {
        operationId: 'getGroup',
        summary: '单群详情（群名/群主/创建时间/成员）',
        parameters: [
          {
            name: 'chatId',
            in: 'path',
            required: true,
            schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,200}$' },
          },
        ],
        responses: {
          '200': {
            description: '群详情，10 分钟缓存',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/GroupDetail' } },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '502': { $ref: '#/components/responses/UpstreamError' },
          '503': { $ref: '#/components/responses/GroupsDisabled' },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer' },
    },
    responses: {
      BadRequest: {
        description: '参数不合法',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      Unauthorized: {
        description: 'token 缺失或错误',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      UpstreamError: {
        description: '存档子进程或客户群接口失败；建议指数退避重试',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      Timeout: {
        description: '存档子进程超时；建议指数退避重试',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      GroupsDisabled: {
        description: '未配置客户联系凭据；存档接口不受影响',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
    schemas: {
      Health: {
        type: 'object',
        required: ['ok', 'groups'],
        properties: {
          ok: { type: 'boolean' },
          groups: { type: 'boolean', description: '客户群目录是否启用' },
        },
      },
      Error: {
        type: 'object',
        required: ['error'],
        properties: { error: { type: 'string', description: '稳定错误码' } },
      },
      ArchiveMessage: {
        type: 'object',
        description:
          '原样透传的存档 JSON。这里只列出常见字段，其余字段随 msgtype 变化，消费方应按需读取。',
        required: ['msgid'],
        additionalProperties: true,
        properties: {
          msgid: { type: 'string', description: '全局唯一；用它去重' },
          action: { type: 'string', enum: ['send', 'recv'] },
          from: { type: 'string', description: '发送者 userid' },
          tolist: { type: 'array', items: { type: 'string' } },
          roomid: { type: 'string', description: '群 id；单聊为空串' },
          msgtime: { type: 'integer', format: 'int64', description: '毫秒时间戳' },
          msgtype: {
            type: 'string',
            description: 'text/image/voice/video/file/revoke/...；少量系统记录没有该字段',
          },
          text: {
            type: 'object',
            properties: { content: { type: 'string' } },
          },
          image: {
            type: 'object',
            properties: {
              sdkfileid: { type: 'string' },
              md5: { type: 'string' },
              filesize: { type: 'integer' },
            },
          },
          voice: {
            type: 'object',
            properties: {
              sdkfileid: { type: 'string' },
              play_length: { type: 'integer' },
            },
          },
          video: {
            type: 'object',
            properties: {
              sdkfileid: { type: 'string' },
              filesize: { type: 'integer' },
              play_length: { type: 'integer' },
            },
          },
        },
      },
      MessagesResponse: {
        type: 'object',
        required: ['nextSeq', 'count', 'messages'],
        properties: {
          nextSeq: { type: 'integer', format: 'int64', description: '本批最大 seq；无新消息时等于入参' },
          count: { type: 'integer' },
          messages: { type: 'array', items: { $ref: '#/components/schemas/ArchiveMessage' } },
        },
      },
      GroupEntry: {
        type: 'object',
        required: ['chatId', 'firstSeenAt', 'lastSeenAt'],
        properties: {
          chatId: { type: 'string', description: '与存档 roomid 同值' },
          status: { type: 'integer', description: '企微客户群状态' },
          firstSeenAt: { type: 'integer', format: 'int64', description: '网关首次看到的时间（毫秒）' },
          lastSeenAt: { type: 'integer', format: 'int64', description: '最近一次扫描看到的时间（毫秒）' },
        },
      },
      GroupSnapshot: {
        type: 'object',
        required: ['scannedAt', 'count', 'groups'],
        properties: {
          scannedAt: { type: 'integer', format: 'int64', description: '最近一次成功扫描；0 表示未扫过' },
          count: { type: 'integer' },
          groups: { type: 'array', items: { $ref: '#/components/schemas/GroupEntry' } },
        },
      },
      GroupMember: {
        type: 'object',
        required: ['userId', 'isExternal'],
        properties: {
          userId: { type: 'string' },
          name: { type: 'string', description: '外部成员优先用群昵称；个人信息，勿写日志' },
          isExternal: { type: 'boolean', description: 'type=2 的外部联系人' },
          joinedAt: { type: 'integer', format: 'int64', description: '入群时间（毫秒）' },
          joinScene: { type: 'integer' },
        },
      },
      GroupDetail: {
        type: 'object',
        required: ['chatId', 'members', 'fetchedAt'],
        properties: {
          chatId: { type: 'string' },
          name: { type: 'string', description: '群名；个人信息，勿写日志' },
          owner: { type: 'string', description: '群主 userid' },
          createdAt: { type: 'integer', format: 'int64', description: '企微 create_time（已转毫秒）' },
          firstSeenAt: { type: 'integer', format: 'int64' },
          members: { type: 'array', items: { $ref: '#/components/schemas/GroupMember' } },
          fetchedAt: { type: 'integer', format: 'int64' },
        },
      },
    },
  },
} as const;

export function openApiJson(): string {
  return JSON.stringify(agentApiSpec);
}
