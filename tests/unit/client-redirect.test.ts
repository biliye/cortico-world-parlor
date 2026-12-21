import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { ParlorClient } from '../../src/client/client.ts';
import { COO_SECRET_HEADER } from '../../src/client/identity.ts';
import { GLOBAL_HEADER } from '../../src/protocol/identity-protocol.ts';

it.each(['UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET', 'EPROTO'])('启用茶室显示脱敏探测地址与排查指引 %s', async code => {
  const cause = Object.assign(new Error('internal?secret=hidden'), { code });
  const failure = new TypeError('fetch failed', { cause });
  const stub = vi.spyOn(globalThis, 'fetch').mockRejectedValue(failure);
  try {
    const client = new ParlorClient('https://parlor.test');
    const error = await client.initializeIdentity('', '', '').catch(e => e);
    expect(error.cause).toBe(failure);
    for (const part of ['https://parlor.test/healthz', code, '代理', 'MTU 1400', 'NODE_OPTIONS=--tls-max-v1.2']) {
      expect(error.message).toContain(part);
    }
    expect(error.message).not.toMatch(/secret|hidden/);
    expect(stub).toHaveBeenCalledTimes(1);
  } finally { stub.mockRestore(); }
});

it('失败信息不回显账号、查询参数或令牌，区分 DNS、超时和外部取消', async () => {
  const client = new ParlorClient('https://user:password@parlor.test');
  const stub = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }));
  try {
    const error = await client.rooms(true, 'private-token').catch(e => e);
    expect(error.message).toContain('https://parlor.test/v1/rooms');
    expect(error.message).toContain('ENOTFOUND');
    expect(error.message).not.toMatch(/user|password|all=|private-token|\?/);
    stub.mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('socket hang up?secret=hidden') }));
    const reset = await client.rooms().catch(e => e);
    expect(reset.message).toContain('连接被重置');
    expect(reset.message).not.toContain('hidden');
    stub.mockImplementation(async (_, init) => {
      const signal = init!.signal!;
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      throw signal.reason;
    });
    const timeout = AbortSignal.timeout(1);
    await expect(client.pollArchive(timeout)).rejects.toThrow(/超时.*MTU/);
    const controller = new AbortController();
    const cancelled = client.pollArchive(controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toBe(controller.signal.reason);
  } finally { stub.mockRestore(); }
});

it('双栈建连失败保留各路错误码、识别超时且不输出原文', async () => {
  const errors = ['ECONNREFUSED', 'ETIMEDOUT'].map(code => Object.assign(new Error('secret=hidden'), { code }));
  const failure = new TypeError('fetch failed', { cause: new AggregateError(errors, '') });
  const stub = vi.spyOn(globalThis, 'fetch').mockRejectedValue(failure);
  try {
    const error = await new ParlorClient('https://parlor.test').rooms().catch(e => e);
    expect(error.cause).toBe(failure);
    expect(error.message).toMatch(/超时.*ECONNREFUSED.*ETIMEDOUT.*端口/);
    expect(error.message).not.toMatch(/hidden|secret|MTU|NODE_OPTIONS/);
  } finally { stub.mockRestore(); }
});

it.each([
  ['http://127.0.0.1:8790', 'connection closed', /connection closed.*端口/],
  ['https://localhost', 'ETIMEDOUT', /超时.*ETIMEDOUT.*端口/],
  ['http://[::1]', 'ECONNRESET', /ECONNRESET.*端口/],
  ['https://parlor.test', 'ECONNREFUSED', /ECONNREFUSED.*端口/],
  ['https://parlor.test', 'fetch failed', /网关服务/],
] as const)('本机、端口拒绝或未知错误不误导修改 TLS 和 MTU %s %s', async (url, detail, expected) => {
  const failure = Object.assign(new Error(detail + '?secret=hidden'), { code: detail.startsWith('E') ? detail : undefined });
  const stub = vi.spyOn(globalThis, 'fetch').mockRejectedValue(failure);
  try {
    const error = await new ParlorClient(url).rooms().catch(e => e);
    expect(error.message).toMatch(expected);
    expect(error.message).not.toMatch(/hidden|MTU|HTTPS 扫描|NODE_OPTIONS/);
  } finally { stub.mockRestore(); }
});

it('远端 HTTP 超时不给出 HTTPS 专属指引', async () => {
  const stub = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Object.assign(new Error(), { code: 'ETIMEDOUT' }));
  try {
    const error = await new ParlorClient('http://parlor.test').rooms().catch(e => e);
    expect(error.message).toMatch(/超时.*代理/);
    expect(error.message).not.toMatch(/HTTPS 扫描|NODE_OPTIONS/);
  } finally { stub.mockRestore(); }
});

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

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
