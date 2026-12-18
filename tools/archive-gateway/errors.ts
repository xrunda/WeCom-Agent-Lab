/**
 * 网关与客户群目录共用的错误类型。
 *
 * 只携带 HTTP 状态与稳定错误码：不把子进程输出、路径、Secret、errmsg 带出去。
 */
export class GatewayError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
