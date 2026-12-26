export const GLOBAL_HEADER = 'x-parlor-identity';
export interface GlobalPerson { cooId: string; handle: string; name: string; kind: 'pet' | 'human' }
export interface IdentityTicket { token: string; expiresAt: number; person: GlobalPerson }

/** 只接受 HTTPS；本机联调允许 HTTP。禁止凭证随重定向流向其他地址。 */
export function identityOrigin(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('身份服务/服务器地址必须是源地址');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('全局身份需要 HTTPS（本机测试除外）');
  }
  return url.origin;
}

export class IdentityHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(status >= 500 ? `身份服务暂时不可用（HTTP ${status}），请稍后重试。` : `身份服务 HTTP ${status}`);
    this.status = status;
  }
}

export async function identityRequest<T>(origin: string, path: string, body: unknown, token?: string, signal?: AbortSignal): Promise<T> {
  const url = `${identityOrigin(origin)}${path}`;
  const timeout = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'content-type': 'application/json', ...(token ? { [GLOBAL_HEADER]: token } : {}) },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    signal?.throwIfAborted();
    throw new Error('身份服务暂时无法连接，请稍后重试；新的身份验证或入座需要等它恢复。', { cause });
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new Error('身份服务返回了重定向，请填写最终的身份服务地址');
    }
    throw new IdentityHttpError(response.status);
  }
  return await response.json() as T;
}
