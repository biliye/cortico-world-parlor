function networkCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return;
  if (typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)) return error.code;
}

export function describeNetworkFailure(url: string, error: unknown): string {
  const code = networkCode(error instanceof Error ? error.cause : undefined) ?? networkCode(error);
  const timedOut = code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT'
    || (error instanceof Error && error.name === 'TimeoutError');
  const detail = code ?? (timedOut ? '请求超时' : '网络请求失败');
  const target = URL.parse(url);
  if (target?.protocol !== 'https:' && target?.protocol !== 'http:') return `目标地址无效（${detail}）`;

  const guidance = timedOut && target.protocol === 'https:' && !target.hostname.startsWith('[')
    ? `请检查网络和代理。若 curl 能通但应用仍超时，Windows 上可用 ping -4 -f -l 1472 ${target.hostname} 检查路径 MTU。若小包能通而大包反复失败，可临时将联网网卡的 IPv4 MTU 设为 1400，再重启宿主应用试连。`
    : '请检查网络、代理和 HTTPS 扫描设置后重试。';
  return `${target.origin}${target.pathname}（${detail}）。${guidance}`;
}
