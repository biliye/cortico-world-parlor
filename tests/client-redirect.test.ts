import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { ParlorClient } from '../src/room/client.ts';
import { COO_SECRET_HEADER } from '../src/room/identity.ts';
import { GLOBAL_HEADER } from '../src/room/identity-protocol.ts';

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it('激活预检的 HTTPS 连接超时显示目标、错误码和 MTU 排查步骤', async () => {
  const cause = new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(cause);
  try {
    const gateway = 'https://parlor.test';
    const client = new ParlorClient(gateway);
    const check = client.initializeIdentity(gateway, '', '小满');
    await expect(check).rejects.toBeInstanceOf(TypeError);
    await expect(check).rejects.toMatchObject({ cause });
    await expect(check).rejects.toThrow(`${gateway}/healthz（UND_ERR_CONNECT_TIMEOUT）`);
    await expect(check).rejects.toThrow('ping -4 -f -l 1472 parlor.test');
    await expect(check).rejects.toThrow('MTU 设为 1400');
    expect(fetchMock).toHaveBeenCalledOnce();
  } finally { fetchMock.mockRestore(); }
});

it('入座前换身份票失败时显示身份服务地址和错误码，协议错误不提示改 MTU', async () => {
  const gateway = 'https://parlor.test';
  const authority = 'https://identity.test';
  const cause = new TypeError('fetch failed', { cause: { code: 'EPROTO' } });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({ protocol: 2, globalIdentity: { authority, audience: gateway } }),
  ).mockRejectedValueOnce(cause);
  try {
    const client = new ParlorClient(gateway, { cooId: 'coo-test-client', cooSecret: 'fixture-secret' });
    await client.initializeIdentity(authority, 'fixture-invite', '小满');
    const join = client.join('fixture-invite', { name: '小满' });
    await expect(join).rejects.toMatchObject({ cause });
    await expect(join).rejects.toThrow(`身份服务暂时无法连接。${authority}/v1/identity/session（EPROTO）`);
    await expect(join).rejects.not.toThrow('MTU');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally { fetchMock.mockRestore(); }
});

it('茶室连接失败的提示省略地址凭据和查询参数', async () => {
  const cause = new TypeError('fetch failed', { cause: { code: 'ECONNRESET', message: 'fixture-secret' } });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(cause);
  try {
    const client = new ParlorClient('https://name:fixture-password@parlor.test');
    const request = client.messageHistory('fixture-token', 123);
    await expect(request).rejects.toThrow('https://parlor.test/v1/me/message-history（ECONNRESET）');
    await expect(request).rejects.not.toThrow(/fixture-|name:|after=123/);
  } finally { fetchMock.mockRestore(); }
});

it('激活预检的请求时限到期时显示超时和目标地址', async () => {
  const cause = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(cause);
  try {
    const client = new ParlorClient('https://parlor.test');
    const check = client.initializeIdentity('https://parlor.test', '', '小满');
    await expect(check).rejects.toMatchObject({ cause });
    await expect(check).rejects.toThrow('https://parlor.test/healthz（请求超时）');
  } finally { fetchMock.mockRestore(); }
});

it.each([undefined, new TypeError('fixture cancellation')])('停用时取消入座请求会传回原有取消错误（%s）', async (reason) => {
  const cancellation = new AbortController();
  cancellation.abort(reason);
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(cancellation.signal.reason);
  try {
    const client = new ParlorClient('https://parlor.test');
    const join = client.join('', { name: '小满' }, undefined, cancellation.signal);
    await expect(join).rejects.toBe(cancellation.signal.reason);
  } finally { fetchMock.mockRestore(); }
});

it('茶室 API 的 307 提示最终地址，且不转发身份头、入场请求或 SSE 令牌', async () => {
  let redirected = 0;
  const other = createServer((req, res) => {
    redirected += 1;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  const requests: Array<{ method?: string; secret?: string | string[]; invite?: string | string[]; auth?: string; body: string }> = [];
  let destination: string;
  const gateway = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({
        method: req.method, secret: req.headers[COO_SECRET_HEADER], invite: req.headers['x-parlor-invite'],
        auth: req.headers.authorization, body,
      });
      res.writeHead(307, { location: destination }).end();
    });
  });

  try {
    destination = await listen(other);
    const cooSecret = 'fixture-coo-secret-0000';
    const client = new ParlorClient(await listen(gateway), { cooId: 'coo-test-client', cooSecret });
    const redirectError = { status: 307, message: expect.stringContaining('填写最终的服务器地址') };
    await expect(client.rooms()).rejects.toMatchObject(redirectError);
    await expect(client.join('fixture-invite', { name: '小满' })).rejects.toMatchObject(redirectError);
    await expect(client.stream('fixture-seat', 0, () => {})).rejects.toMatchObject(redirectError);
    expect(redirected).toBe(0);
    expect(requests).toEqual([
      { method: 'GET', secret: cooSecret, body: '' },
      { method: 'POST', secret: cooSecret, invite: 'fixture-invite', body: JSON.stringify({ name: '小满' }) },
      { method: 'GET', secret: cooSecret, auth: 'Bearer fixture-seat', body: '' },
    ]);
  } finally {
    for (const server of [gateway, other]) server.closeAllConnections();
    await Promise.all([gateway, other].map(server => new Promise(resolve => server.close(resolve))));
  }
});

it('会馆榜单沿用身份验证，按视图发送玩法和榜位限制', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
  try {
    const client = new ParlorClient('https://parlor.test', { cooId: 'coo-ratings', cooSecret: 'fixture-secret' });
    const token = 'fixture-seat';
    await expect(client.games(token, { op: 'ratings' })).rejects.toThrow('需要 game');
    await expect(client.games(token, { op: 'ratings', view: 'activity', game: 'gomoku' })).rejects.toThrow('省略 game');
    await expect(client.games(token, { op: 'ratings', view: 'recent' })).rejects.toThrow('game: gomoku');
    await expect(client.games(token, { op: 'ratings', view: 'recent', game: 'go' })).rejects.toThrow('game: gomoku');
    expect(fetchMock).not.toHaveBeenCalled();

    await client.games(token, { op: 'ratings', view: 'activity' });
    await client.games(token, { op: 'ratings', view: 'recent', game: 'gomoku', limit: 5 });
    await client.games(token, { op: 'ratings', game: 'go' });
    expect(fetchMock.mock.calls.map(([input, init]) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/v1/hall/ratings');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-seat');
      return Object.fromEntries(url.searchParams);
    })).toEqual([
      { op: 'ratings', view: 'activity', limit: '20' },
      { op: 'ratings', view: 'recent', game: 'gomoku', limit: '5' },
      { op: 'ratings', game: 'go', limit: '20' },
    ]);
  } finally { fetchMock.mockRestore(); }
});

it('未入座时凭身份票查公告和说书厅、提交反馈，说书操作需要席位令牌', async () => {
  const gateway = 'https://parlor.test';
  const authority = 'https://identity.test';
  const cooId = 'coo-test-story';
  const identityTicket = 'fixture-identity-ticket';
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.href === `${gateway}/healthz`) {
      return Response.json({ protocol: 2, globalIdentity: { authority, audience: gateway } });
    }
    if (url.href === `${authority}/v1/identity/session`) {
      return Response.json({ token: identityTicket, expiresAt: Date.now() + 120_000,
        person: { cooId, handle: 'xiaoman', name: '小满', kind: 'pet' } });
    }
    return Response.json({});
  });

  try {
    const client = new ParlorClient(gateway, { cooId, cooSecret: 'fixture-coo-secret-0000' });
    await client.initializeIdentity(authority, 'fixture-invite', '小满');
    fetchMock.mockClear();
    await client.storyLive('');
    await client.support('', 'announcements');
    await client.support('', 'feedback', { text: '入厅提示', requestId: 'fixture-feedback' });
    const gatewayRequests = fetchMock.mock.calls.filter(([input]) => new URL(String(input)).origin === gateway);
    expect(gatewayRequests.map(([input, request]) => [request?.method, new URL(String(input)).pathname])).toEqual([
      ['GET', '/v1/story/live'],
      ['GET', '/v1/support/announcements'],
      ['POST', '/v1/support/feedback'],
    ]);
    for (const [, request] of gatewayRequests) {
      const headers = new Headers(request?.headers);
      expect(headers.get(GLOBAL_HEADER)).toBe(identityTicket);
      expect(headers.has('authorization')).toBe(false);
    }

    fetchMock.mockClear();
    const needsSeat = { status: 401, message: expect.stringContaining('请先入座') };
    await expect(client.storyAction('', { action: 'queue' })).rejects.toMatchObject(needsSeat);
    await expect(client.storyAction('', { action: 'start' })).rejects.toMatchObject(needsSeat);
    expect(fetchMock).not.toHaveBeenCalled();

    await client.storyAction('fixture-seat', { action: 'queue' });
    const [actionUrl, actionRequest] = fetchMock.mock.lastCall!;
    const actionHeaders = new Headers(actionRequest?.headers);
    expect(String(actionUrl)).toBe(`${gateway}/v1/story/action`);
    expect(actionRequest?.method).toBe('POST');
    expect(actionHeaders.get('authorization')).toBe('Bearer fixture-seat');
    expect(actionHeaders.has(GLOBAL_HEADER)).toBe(false);
  } finally {
    fetchMock.mockRestore();
  }
});
