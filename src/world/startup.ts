import { ParlorHttpError } from '../client/client.ts';
import { IdentityHttpError } from '../protocol/identity-protocol.ts';
import { messageOf } from '../protocol/error-message.ts';

const networkCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
  'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EHOSTDOWN', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

// fetch failed 也会包装证书、URL 等配置错误。有底层原因时只认具体的网络错误。
export function transientStartupError(error: unknown): boolean {
  if (error instanceof ParlorHttpError || error instanceof IdentityHttpError) {
    return [502, 503, 504].includes(error.status);
  }
  if (!error || typeof error !== 'object') return false;
  if ('name' in error && error.name === 'TimeoutError') return true;
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(transientStartupError);
  if ('code' in error && typeof error.code === 'string') return networkCodes.has(error.code);
  if (!(error instanceof Error) || error.name === 'AbortError') return false;
  if (error.cause) return transientStartupError(error.cause);
  return /^(fetch failed|socket hang up|connection (reset|closed|timed out))$/i.test(error.message);
}

export type StartupCall = <T>(request: (retrying: boolean) => Promise<T>, mode?: 'retry' | 'once') => Promise<T>;
export const once: StartupCall = request => request(false);

// 单个首连任务贯穿前台和后台。只重试失败的步骤，避免重复建服、换身份或入座。
export class Startup {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private background = false;
  private release!: () => void;
  private readonly mounted = new Promise<void>(resolve => { this.release = resolve; });
  task?: Promise<void>;
  hint = '茶室正在连接中';

  private readonly remote: boolean;

  constructor(remote: boolean) { this.remote = remote; }

  private detach() {
    this.background = true;
    this.release();
  }

  async start(connect: () => Promise<void>, onError: (error: unknown) => void): Promise<void> {
    // 保留快速成功和明确拒绝的原有启动语义。代理握手、长候位不阻塞其余 World。
    const timer = this.remote ? setTimeout(() => this.detach(), 3000) : undefined;
    this.task = connect().catch(error => {
      if (!this.background) throw error;
      if (!this.signal.aborted) onError(error);
    });
    try { await Promise.race([this.task, this.mounted]); }
    finally { clearTimeout(timer); }
  }

  cancel() {
    this.controller.abort();
  }

  // 部分代理在取消后仍迟迟不结束 fetch。停止等待，晚到的结果不能进入下一步。
  private async pending<T>(request: () => Promise<T>): Promise<T> {
    const { signal } = this;
    let cancel!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    try { return await Promise.race([request(), aborted]); }
    finally { signal.removeEventListener('abort', cancel); }
  }

  readonly call: StartupCall = async <T>(request: (retrying: boolean) => Promise<T>, mode: 'retry' | 'once' = 'retry') => {
    const signal = this.signal;
    let delay = 1000;
    for (;;) {
      signal.throwIfAborted();
      try {
        const value = await this.pending(() => request(delay > 1000));
        signal.throwIfAborted();
        return value;
      } catch (error) {
        signal.throwIfAborted();
        if (mode === 'once' || !this.remote || !transientStartupError(error)) throw error;
        this.hint = `茶室正在连接中，${delay / 1000} 秒后自动重试。\n${messageOf(error)}`;
        this.detach();
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, delay);
          timer.unref?.();
          signal.addEventListener('abort', done, { once: true });
        });
        delay = Math.min(delay * 2, 60_000);
      }
    }
  };
}
