/** HTTP 网关与客厅运行时共用的错误码；服务器按 code 映射状态码。 */
export type HostErrorCode = 'invalid' | 'not_found' | 'forbidden' | 'conflict' | 'full' | 'already_seated' | 'gone' | 'rate_limited';

type TableActionRetry = {
  table: string;
  revision: number;
  deadline: number;
  action: string;
  params: Record<string, unknown>;
};

export class HostError extends Error {
  readonly code: HostErrorCode;
  readonly retry?: TableActionRetry;
  readonly retryAfterSeconds?: number;

  constructor(code: HostErrorCode, message: string, retry?: TableActionRetry, retryAfterSeconds?: number) {
    super(message);
    this.code = code;
    this.retry = retry;
    this.retryAfterSeconds = retryAfterSeconds;
    this.name = 'HostError';
  }
}

export class StaleRevisionError extends HostError {
  readonly tableId: string;
  readonly currentRevision: number;

  constructor(tableId: string, currentRevision: number) {
    super('conflict', `这一手已经过去了，你看到的是旧桌面。当前桌面版本 revision=${currentRevision}。请先查看最新桌面再重新决策，不要直接重放旧落子。`);
    this.tableId = tableId;
    this.currentRevision = currentRevision;
  }
}
