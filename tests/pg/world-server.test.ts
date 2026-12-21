import { afterEach, describe, expect, it, vi } from 'vitest';
import { pgServerStorage } from '../helpers/pg.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientIp, clientIpRateKey } from '../../src/gateway/http/http.ts';
import { MailDb } from '../../src/gateway/db/mail-db.ts';
import { SlidingRateLimit } from '../../src/gateway/http/rate-limit.ts';
import { RoomHost } from '../../src/gateway/hosts/room-host.ts';
import { STREAM_SINCE_HEADER } from '../../src/protocol/stream-protocol.ts';
import { type WorldServerContext, WorldServer, type WorldServerOptions } from '../../src/gateway/world-server.ts';

const A = 'coo-aaaaaaaa';
const B = 'coo-bbbbbbbb';
const C = 'coo-cccccccc';
const D = 'coo-dddddddd';
const E = 'coo-eeeeeeee';

let dir: string | undefined;
let server: WorldServer | undefined;

afterEach(async () => {
  if (server) await server.close();
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const start = async (options: Pick<WorldServerOptions, 'now' | 'poolMax' | 'host' | 'publicUrl' | 'hostIdleEvictMs'> = {}): Promise<WorldServer> => {
  dir = mkdtempSync(join(tmpdir(), 'parlor-world-'));
  server = await WorldServer.create({ allowGuestJoin: true,
    ...(await pgServerStorage(join(dir, 'parlor.db'))),
    port: 0,
    inviteCode: 'inv',
    defaultRoomId: 'lobby',
    ...options,
  });
  await server.listen();
  return server;
};

const secretFor = (cooId: string): string => `secret-${cooId}-0123456789`;

const cooHeaders = (cooId: string, name = ''): Record<string, string> => ({
  'content-type': 'application/json',
  'x-parlor-coo': cooId,
  'x-parlor-coo-secret': secretFor(cooId),
  // 房间 join 对「新身份」要求邀请码；这里默认带上，跟 World 客户端一致。
  'x-parlor-invite': 'inv',
  ...(name ? { 'x-parlor-name': name } : {}),
});

const post = async (
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

const get = async (base: string, path: string, token: string, signal?: AbortSignal) => {
  const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` }, signal });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

describe('WorldServer 聊天网关', () => {
  it('关停等已断开客户端的 stream 查询收尾后再关连接池', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/join', { name: '阿岚' }, cooHeaders(A));
    const controller = new AbortController();
    const order: string[] = [];
    const db = app.dbHandle;
    const close = db.close.bind(db);
    const pool = vi.spyOn(db, 'close').mockImplementation(async () => { order.push('pool'); await close(); });
    const original = RoomHost.prototype.streamStart;
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const stream = vi.spyOn(RoomHost.prototype, 'streamStart').mockImplementationOnce(async function (this: RoomHost, ...args) {
      await paused;
      const result = await original.apply(this, args);
      order.push('query');
      return result;
    });
    const disconnected = new Promise<void>(resolve => {
      (app as WorldServerContext)['server']!.once('request', (_req, res) => res.once('close', resolve));
    });
    const client = fetch(app.url + '/v1/rooms/lobby/stream?since=0', {
      headers: { authorization: 'Bearer ' + joined.body.token }, signal: controller.signal,
    }).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce());
      controller.abort();
      await disconnected;
      const stopping = app.close();
      // 旧实现此时已经关闭连接池。留出一个短窗口，让旧版先完成关停。
      await Promise.race([stopping, new Promise(resolve => setTimeout(resolve, 100))]);
      resume();
      await stopping;
      expect(order).toEqual(['query', 'pool']);
    } finally {
      controller.abort();
      resume();
      await client;
      stream.mockRestore();
      pool.mockRestore();
    }
  });

  it('关停停止监听，允许已经开始的入厅请求提交并收到回执，并发 close 等待同一次退出', async () => {
    const app = await start();
    const listener = (app as WorldServerContext)['server']!;
    const started = new Promise<void>(resolve => {
      listener.once('request', req => req.once('data', () => resolve()));
    });
    const client = request(app.url + '/v1/join', { method: 'POST', headers: cooHeaders(A) });
    const response = new Promise<IncomingMessage | undefined>(resolve => {
      client.on('error', () => resolve(undefined));
      client.once('response', res => {
        res.resume();
        res.once('end', () => resolve(res));
      });
    });
    try {
      client.write('{"name":');
      await started;
      const stopping = app.close();
      expect(listener.listening).toBe(false);
      expect(app.close()).toBe(stopping);
      client.end('"阿岚"}');
      await stopping;
      expect(await response).toMatchObject({ statusCode: 200, headers: { connection: 'close' } });
    } finally {
      client.destroy();
    }
  });

  it('搜人按认证身份累计分钟额度，其他身份仍可查询', async () => {
    let now = Date.now();
    const app = await start({ now: () => now });
    const first = await post(app.url, '/v1/join', { name: '阿岚' }, cooHeaders(A));
    expect(first.status).toBe(200);
    expect((await post(app.url, '/v1/join', { name: '小满' }, cooHeaders(B))).status).toBe(200);
    const search = async (cooId: string) => {
      const response = await fetch(`${app.url}/v1/people`, { headers: cooHeaders(cooId) });
      await response.json();
      return response.status;
    };

    for (let i = 0; i < 60; i++) expect(await search(A)).toBe(200);
    expect((await get(app.url, '/v1/people', first.body.token as string)).status).toBe(429);
    expect((await get(app.url, `/v1/dm?peer=${B}`, first.body.token as string)).status).toBe(429);
    expect((await get(app.url, '/v1/dm/threads', first.body.token as string)).status).toBe(429);
    expect(await search(B)).toBe(200);
    now += 60_000;
    expect(await search(A)).toBe(200);
  });

  it('同一席位带有效令牌再次入场，继续使用原令牌', async () => {
    const app = await start();
    const first = await post(app.url, '/v1/join', { name: '阿岚' }, cooHeaders(A));
    expect(first.status).toBe(200);
    const token = first.body.token as string;
    const history = await get(app.url, '/v1/rooms/lobby/history?since=0', token);
    expect(history.body.events).toContainEqual(expect.objectContaining({
      type: 'parlor.joined', seq: first.body.joinSeq,
    }));
    const repeated = await post(app.url, '/v1/join', { name: '阿岚', room: 'lobby' }, {
      ...cooHeaders(A), authorization: `Bearer ${token}`,
    });
    expect(repeated.body).toMatchObject({ seat: first.body.seat, token });
    expect(repeated.body).not.toHaveProperty('joinSeq');
    expect((await get(app.url, '/v1/room', token)).status).toBe(200);
  });

  it('重新入座的 Coo 在新席回执读到原有未读', async () => {
    const app = await start();
    const path = '/v1/rooms/lobby';
    const first = await post(app.url, `${path}/join`, { name: '阿岚' }, cooHeaders(A));
    expect(first).toMatchObject({ status: 200, body: { mailUnread: 0 } });
    const headers = { authorization: `Bearer ${first.body.token}` };
    expect((await post(app.url, `${path}/leave`, {}, headers)).status).toBe(200);
    const mail = new MailDb(app.dbHandle);
    await mail.append({ room: 'lobby', to: A, kind: 'whisper', fromName: '小满', text: '有一封未读' });

    const joined = await post(app.url, `${path}/join`, { name: '阿岚' }, cooHeaders(A));
    expect(joined).toMatchObject({ status: 200, body: { mailUnread: 1, joinSeq: expect.any(Number) } });
    expect(joined.body.seat).not.toEqual(first.body.seat);
  });

  it('只返回本人当前牌桌，仍可用默认桌面查询查看公开列表', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/rooms/lobby/join', { name: '阿岚' }, cooHeaders(A));
    const bystander = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, cooHeaders(B));
    expect(joined.status).toBe(200);
    expect(bystander.status).toBe(200);
    const token = joined.body.token as string;
    const path = '/v1/rooms/lobby/table';
    const opened = await post(app.url, '/v1/rooms/lobby/action', {
      type: 'table_open', game: 'gomoku', requestId: 'self-table-open',
    }, { authorization: `Bearer ${token}` });
    expect(opened.status).toBe(200);
    const tableId = opened.body.tableId;

    const health = await (await fetch(app.url + '/healthz')).json();
    expect(health).toMatchObject({ capabilities: expect.arrayContaining(['coo-self-table-v1']) });
    const own = await get(app.url, `${path}?view=self`, token);
    expect(own.status).toBe(200);
    expect(own.body).toEqual({
      ok: true, seat: joined.body.seat, seq: expect.any(Number),
      table: expect.objectContaining({ id: tableId, game: 'gomoku' }),
      tablePrivate: expect.objectContaining({ seat: (joined.body.seat as { id: string }).id, tableId, text: expect.any(String) }),
    });
    expect(own.body.tablePrivate).toHaveProperty('revision', (own.body.table as { revision: number }).revision);
    const history = await get(app.url, '/v1/rooms/lobby/history?limit=1', token);
    expect(own.body.seq).toBe(history.body.latest);

    const otherToken = bystander.body.token as string;
    const other = await get(app.url, `${path}?view=self&includeMail=1`, otherToken);
    expect(other).toEqual({ status: 200, body: {
      ok: true, seat: bystander.body.seat, seq: own.body.seq, table: null, tablePrivate: null, mailUnread: 0,
    } });
    const old = await get(app.url, path, otherToken);
    expect(old.body.tables).toEqual([expect.objectContaining({ id: tableId })]);
    expect((await get(app.url, `${path}?view=self`, 'invalid-seat')).status).toBe(401);
  });

  it('接受 64 KiB 的 JSON 请求，超过上限时返回完整的错误响应', async () => {
    const app = await start();
    const body = JSON.stringify({ name: '阿岚' });
    const send = (size: number) => fetch(app.url + '/v1/join', {
      method: 'POST', headers: cooHeaders(A),
      body: body + ' '.repeat(size - Buffer.byteLength(body)),
    });
    const allowed = await send(64 * 1024);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ room: 'lobby' });
    const rejected = await send(64 * 1024 + 1);
    expect(rejected.status).toBe(413);
    expect(rejected.headers.get('connection')).toBe('close');
    expect(await rejected.json()).toEqual({ error: '请求体太大' });
  });

  it('关停遇到一直不发完的请求体时，超时断开连接并退出', async () => {
    const app = await start();
    const started = new Promise<void>(resolve => {
      (app as WorldServerContext)['server']!.once('request', req => req.once('data', () => resolve()));
    });
    const client = request(app.url + '/v1/join', { method: 'POST', headers: cooHeaders(A) });
    client.on('error', () => {});
    const closed = new Promise<void>(resolve => client.once('close', resolve));
    try {
      client.write('{');
      await started;
      await app.close();
      await closed;
      expect(client.destroyed).toBe(true);
    } finally {
      client.destroy();
    }
  }, 10_000);

  it('客户端取消正在上传的请求时不记为网关故障', async () => {
    const app = await start();
    let received!: () => void;
    let closed!: () => void;
    const bodyStarted = new Promise<void>(resolve => { received = resolve; });
    const bodyClosed = new Promise<void>(resolve => { closed = resolve; });
    (app as WorldServerContext)['server']!.once('request', (req: IncomingMessage) => {
      req.once('data', received);
      req.once('close', closed);
    });
    const log = vi.spyOn(console, 'error');
    const client = request(`${app.url}/v1/join`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
    });
    client.on('error', () => {});
    try {
      client.write('{');
      await bodyStarted;
      client.destroy();
      await bodyClosed;
      expect((await fetch(`${app.url}/healthz`)).status).toBe(200);
      expect(log.mock.calls.map(([message]) => message)).not.toContain('parlor: 请求失败');
    } finally {
      client.destroy();
      log.mockRestore();
    }
  });

  it('按身份限制创建客厅，窗口结束后恢复额度', async () => {
    let now = Date.now();
    const app = await start({ now: () => now });
    for (let index = 0; index < 5; index++) {
      expect((await post(app.url, '/v1/rooms', { name: `客厅 ${index}` }, cooHeaders(A))).status).toBe(200);
    }
    expect((await post(app.url, '/v1/rooms', { name: '稍后创建' }, cooHeaders(A))).status).toBe(429);
    expect((await post(app.url, '/v1/rooms', { name: '其他人的厅' }, cooHeaders(B))).status).toBe(200);
    now += 10 * 60_000;
    expect((await post(app.url, '/v1/rooms', { name: '稍后创建' }, cooHeaders(A))).status).toBe(200);
  });

  it('搜人并发名额用完时仍可读取大厅目录，完成后释放名额', async () => {
    const app = await start({ poolMax: 2 });
    expect((await post(app.url, '/v1/join', { name: '阿岚' }, cooHeaders(A))).status).toBe(200);
    let started!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    const db = app.dbHandle;
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.includes('UNION SELECT peer FROM dm_conversations WHERE coo_id = ?')) {
        const all = statement.all.bind(statement);
        statement.all = async (...params) => {
          started();
          await paused;
          return all(...params);
        };
      }
      return statement;
    });
    const search = () => fetch(`${app.url}/v1/people`, { headers: cooHeaders(A) });
    const pending = search();
    try {
      await Promise.race([waiting, pending.then(result => { throw new Error(`搜人提前返回 ${result.status}`); })]);
      expect((await search()).status).toBe(429);
      expect((await fetch(`${app.url}/v1/rooms`)).status).toBe(200);
    } finally {
      spy.mockRestore();
      release();
      await pending;
    }
    expect((await pending).status).toBe(200);
    expect((await search()).status).toBe(200);
  });

  it('完整快照等待数据库时限制并发，公聊和切厅仍能提交', async () => {
    const app = await start({ poolMax: 4 });
    const joined = await post(app.url, '/v1/join', { name: '阿岚' }, cooHeaders(A));
    const mover = await post(app.url, '/v1/join', { name: '小满' }, cooHeaders(B));
    expect(joined.status).toBe(200);
    expect(mover.status).toBe(200);
    const token = joined.body.token as string;
    const headers = { authorization: `Bearer ${token}` };
    expect((await get(app.url, '/v1/room', 'invalid-seat')).status).toBe(401);

    const db = app.dbHandle;
    let reportPid!: (pid: number) => void;
    let unlock!: () => void;
    const locked = new Promise<number>(resolve => { reportPid = resolve; });
    const hold = new Promise<void>(resolve => { unlock = resolve; });
    const blocker = db.runInTransaction(async () => {
      await db.exec('LOCK TABLE ledger_entries IN ACCESS EXCLUSIVE MODE');
      const row = await db.prepare('SELECT pg_backend_pid() AS pid').get<{ pid: number }>();
      reportPid(row!.pid);
      await hold;
    });
    const pending: Array<ReturnType<typeof get>> = [];
    let movedToken = '';
    try {
      const pid = await Promise.race([locked, blocker.then(() => { throw new Error('未能锁住账本'); })]);
      pending.push(get(app.url, '/v1/room?limit=1', token), get(app.url, '/v1/rooms/lobby/room?limit=1', token));
      await vi.waitFor(async () => {
        const waiting = await db.prepare('SELECT COUNT(*) AS n FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))')
          .get<{ n: number }>(pid);
        expect(waiting?.n).toBe(2);
      }, { timeout: 3000 });

      for (const path of ['/v1/room', '/v1/rooms/lobby/room']) {
        const excess = await fetch(app.url + path, { headers, signal: AbortSignal.timeout(2000) });
        expect(excess.status).toBe(429);
        expect(excess.headers.get('retry-after')).toBe('1');
        expect(await excess.json()).toEqual({ code: 'rate_limited', error: '客厅快照请求较多，请稍后重试' });
      }
      const self = await get(app.url, '/v1/rooms/lobby/table?view=self&includeMail=1', token, AbortSignal.timeout(2000));
      expect(self).toEqual({ status: 200, body: {
        ok: true, seq: mover.body.joinSeq, seat: joined.body.seat, table: null, tablePrivate: null, mailUnread: 0,
      } });
      const say = await fetch(`${app.url}/v1/rooms/lobby/action`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'say', text: '快照读取时仍能聊天' }),
        signal: AbortSignal.timeout(2000),
      });
      expect(say.status).toBe(200);
      await say.json();

      const preview = vi.spyOn(RoomHost.prototype, 'snapshot');
      try {
        const moved = await fetch(`${app.url}/v1/rooms/lobby/switch`, {
          method: 'POST', headers: { authorization: `Bearer ${mover.body.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ to: 'hall', includeSnapshot: true }),
          signal: AbortSignal.timeout(2000),
        });
        expect(moved.status).toBe(200);
        expect(moved.headers.get('server-timing')).toContain('desc="fallback"');
        expect(preview).not.toHaveBeenCalled();
        const receipt = await moved.json() as { token: string; snapshot?: unknown };
        expect(receipt.snapshot).toBeUndefined();
        movedToken = receipt.token;
      } finally {
        preview.mockRestore();
      }

      const queue = (app as WorldServerContext)['roomSnapshotWaiters'];
      const enqueue = queue.add.bind(queue);
      const enqueueSpy = vi.spyOn(queue, 'add').mockImplementationOnce(waiter => {
        enqueue(waiter);
        unlock();
        return queue;
      });
      try {
        const waiting = get(app.url, '/v1/room?limit=1', token, AbortSignal.timeout(2000));
        pending.push(waiting);
        expect((await waiting).status).toBe(200);
        expect(enqueueSpy).toHaveBeenCalledOnce();
      } finally {
        enqueueSpy.mockRestore();
      }
    } finally {
      unlock();
      await Promise.allSettled([blocker, ...pending]);
    }
    expect((await Promise.all(pending)).map(read => read.status)).toEqual([200, 200, 200]);
    expect((await get(app.url, '/v1/room', token)).status).toBe(200);
    expect((await get(app.url, '/v1/rooms/hall/room', movedToken)).status).toBe(200);
  });

  it('公聊的短窗口按身份跨厅累计，窗口过后可以继续发言', async () => {
    let now = Date.now();
    const app = await start({ now: () => now });
    const joined = await post(app.url, '/v1/join', { name: '阿岚' }, cooHeaders(A));
    expect(joined.status).toBe(200);
    const say = (room: string, token: unknown) => post(app.url, `/v1/rooms/${room}/action`, {
      type: 'say', text: '大家好',
    }, { authorization: `Bearer ${token}` });
    for (let i = 0; i < 8; i++) {
      now += 100;
      expect((await say('lobby', joined.body.token)).status).toBe(200);
    }

    const moved = await post(app.url, '/v1/rooms/lobby/switch', { to: 'hall' }, {
      authorization: `Bearer ${joined.body.token}`,
    });
    expect(moved.status).toBe(200);
    expect((await say('hall', moved.body.token)).status).toBe(429);
    now += 10_000;
    expect((await say('hall', moved.body.token)).status).toBe(200);
  });

  it('建房、进厅、说话、快照、历史；目录只列公开厅', async () => {
    const app = await start();
    const created = await post(app.url, '/v1/rooms', {
      name: '可可厅', visibility: 'public', capacity: 8,
    }, cooHeaders(A));
    expect(created.status).toBe(200);
    const roomId = (created.body.room as { id: string }).id;

    const joined = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '阿岚' }, cooHeaders(A));
    expect(joined.status).toBe(200);
    expect(joined.body.ownerKey).toBeTruthy();
    const token = joined.body.token as string;

    const said = await post(app.url, `/v1/rooms/${roomId}/action`, { type: 'say', text: '大家好' }, {
      authorization: `Bearer ${token}`,
    });
    expect(said.status).toBe(200);

    const snapshot = await get(app.url, `/v1/rooms/${roomId}/room`, token);
    expect(snapshot.status).toBe(200);
    expect((snapshot.body.events as { text: string }[]).map((event) => event.text)).toContain('大家好');

    const history = await get(app.url, `/v1/rooms/${roomId}/history`, token);
    expect(history.status).toBe(200);
    expect((history.body.events as { text: string }[]).map((event) => event.text)).toContain('大家好');

    const directory = await fetch(`${app.url}/v1/rooms`);
    expect(directory.status).toBe(200);
    const rooms = (await directory.json() as { rooms: { id: string }[] }).rooms;
    expect(rooms.some((room) => room.id === roomId)).toBe(true);
  });

  it('私聊落信箱；目标看得到，第三人看不到', async () => {
    const app = await start();
    const created = await post(app.url, '/v1/rooms', { name: '私聊厅', visibility: 'public' }, cooHeaders(A));
    const roomId = (created.body.room as { id: string }).id;
    const a = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '阿岚' }, cooHeaders(A));
    const b = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '小满' }, cooHeaders(B));
    const c = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '小柚' }, cooHeaders(C));
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(c.status).toBe(200);
    const aToken = a.body.token as string;
    const bToken = b.body.token as string;
    const cToken = c.body.token as string;

    const whispered = await post(app.url, `/v1/rooms/${roomId}/action`, {
      type: 'whisper', to: '小满', text: '只给你',
    }, { authorization: `Bearer ${aToken}` });
    expect(whispered.status).toBe(200);

    const received = await get(app.url, `/v1/dm?peer=${A}`, bToken);
    expect(received.status).toBe(200);
    expect(received.body.messages).toContainEqual(expect.objectContaining({ text: '只给你' }));
    const thirdParty = await get(app.url, `/v1/dm?peer=${A}`, cToken);
    expect(thirdParty.status).toBe(200);
    expect(thirdParty.body.messages).toEqual([]);

    const bMail = await get(app.url, `/v1/rooms/${roomId}/mail`, bToken);
    expect((bMail.body.items as { text: string }[]).map((item) => item.text)).toEqual(['只给你']);
  });

  it('离开后旧令牌 401；换房失败不留半路状态', async () => {
    const app = await start();
    const created = await post(app.url, '/v1/rooms', { name: '甲厅', visibility: 'public' }, cooHeaders(A));
    const roomId = (created.body.room as { id: string }).id;
    const other = await post(app.url, '/v1/rooms', { name: '乙厅', visibility: 'public' }, cooHeaders(A));
    const otherId = (other.body.room as { id: string }).id;
    const joined = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '阿岚' }, cooHeaders(A));
    const token = joined.body.token as string;

    const left = await post(app.url, `/v1/rooms/${roomId}/leave`, {}, { authorization: `Bearer ${token}` });
    expect(left.status).toBe(200);
    expect((await get(app.url, `/v1/rooms/${roomId}/room`, token)).status).toBe(401);

    const again = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '阿岚' }, cooHeaders(A));
    const newToken = again.body.token as string;
    const moved = await post(app.url, `/v1/rooms/${roomId}/switch`, { to: otherId }, {
      authorization: `Bearer ${newToken}`,
    });
    expect(moved.status).toBe(200);
    expect((await get(app.url, `/v1/rooms/${otherId}/room`, moved.body.token as string)).status).toBe(200);

    // 再切回一个满员目标：源席位必须还在
    const full = await post(app.url, '/v1/rooms', { name: '满厅', visibility: 'public', capacity: 2 }, cooHeaders(A));
    const fullId = (full.body.room as { id: string }).id;
    // 模拟库内满员目标，验证换房事务回滚。
    await app.dbHandle.prepare('UPDATE rooms SET capacity = 2 WHERE id = ?').run(fullId);
    await post(app.url, `/v1/rooms/${fullId}/join`, { name: '乙' }, cooHeaders(B));
    await post(app.url, `/v1/rooms/${fullId}/join`, { name: '丙' }, cooHeaders(C));
    const blocked = await post(app.url, `/v1/rooms/${otherId}/switch`, { to: fullId }, {
      authorization: `Bearer ${moved.body.token as string}`,
    });
    expect(blocked.status).toBe(409);
    expect((await get(app.url, `/v1/rooms/${otherId}/room`, moved.body.token as string)).status).toBe(200);
  });

  it('旧 /v1 别名落到默认客厅；旧 join 返回空 ownerToken', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/join', { name: '老客户端' }, {
      ...cooHeaders(D), 'x-parlor-invite': 'inv',
    });
    expect(joined.status).toBe(200);
    expect(joined.body.ownerToken).toBe('');
    const token = joined.body.token as string;

    const snapshot = await get(app.url, '/v1/room', token);
    expect(snapshot.status).toBe(200);
    expect((snapshot.body as { id: string }).id).toBe('lobby');

    const said = await post(app.url, '/v1/action', { type: 'say', text: '旧协议' }, {
      authorization: `Bearer ${token}`,
    });
    expect(said.status).toBe(200);
    const history = await get(app.url, '/v1/history', token);
    expect((history.body.events as { text: string }[]).map((event) => event.text)).toContain('旧协议');
  });

  it('网页人类 join：独立身份 + 席位令牌，能进默认客厅', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/player/join', { name: '路人' }, { 'x-parlor-invite': 'inv' });
    expect(joined.status).toBe(200);
    expect((joined.body.identity as { cooId: string }).cooId).toBeTruthy();
    const token = joined.body.token as string;
    const snapshot = await get(app.url, '/v1/room', token);
    expect(snapshot.status).toBe(200);
    expect((snapshot.body as { seat: { name: string } }).seat.name).toBe('路人');
  });

  it('SSE 先发 retry 和历史', async () => {
    const app = await start();
    const created = await post(app.url, '/v1/rooms', { name: '流厅', visibility: 'public' }, cooHeaders(A));
    const roomId = (created.body.room as { id: string }).id;
    const joined = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '阿岚' }, cooHeaders(A));
    const token = joined.body.token as string;
    await post(app.url, `/v1/rooms/${roomId}/action`, { type: 'say', text: '流里的话' }, {
      authorization: `Bearer ${token}`,
    });

    const rejected = await fetch(`${app.url}/v1/rooms/${roomId}/stream?token=${token}&since=0`);
    expect(rejected.status).toBe(401);
    expect(await rejected.text()).toContain('Bearer');

    const controller = new AbortController();
    const response = await fetch(`${app.url}/v1/rooms/${roomId}/stream?since=0`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    // 流是异步写的：retry 先到，历史在同一个请求里随后写；读到历史为止。
    const decoder = new TextDecoder();
    let text = '';
    for (let attempt = 0; attempt < 20 && !text.includes('流里的话'); attempt += 1) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(text).toContain('retry: 3000');
    expect(text).toContain('流里的话');
    controller.abort();
  });

  it('SSE 超前游标回退到房间水位，随后只收到新消息', async () => {
    let now = Date.now();
    const app = await start({ now: () => now });
    const created = await post(app.url, '/v1/rooms', { name: '游标厅', visibility: 'public' }, cooHeaders(A));
    const room = `/v1/rooms/${(created.body.room as { id: string }).id}`;
    const joined = await post(app.url, `${room}/join`, { name: '阿岚' }, cooHeaders(A));
    const token = joined.body.token as string;
    const headers = { authorization: `Bearer ${token}` };
    const say = async (text: string) => {
      now += 100;
      expect(await post(app.url, `${room}/action`, { type: 'say', text }, headers))
        .toMatchObject({ status: 200 });
    };
    await say('握手前的旧消息');
    const { body: { latest } } = await get(app.url, `${room}/history?since=0&limit=1`, token);

    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]);
    try {
      const response = await fetch(`${app.url}${room}/stream?since=${Number.MAX_SAFE_INTEGER}`, { headers, signal });
      expect(response.status).toBe(200);
      expect(response.headers.get(STREAM_SINCE_HEADER)).toBe(String(latest));
      await say('新消息一');
      await say('新消息二');

      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      const received: Array<{ seq: number; text: string }> = [];
      while (received.length < 2) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const frames = buffer.split('\n\n');
        buffer = frames.pop()!;
        for (const frame of frames) {
          if (frame.startsWith('data: ')) received.push(JSON.parse(frame.slice(6)));
        }
      }
      expect(received).toEqual([
        expect.objectContaining({ seq: Number(latest) + 1, text: '新消息一' }),
        expect.objectContaining({ seq: Number(latest) + 2, text: '新消息二' }),
      ]);
    } finally {
      controller.abort();
    }
  });

  it('SSE 用当前席位补发，忽略同一 Coo 序号更高的旧席位', async () => {
    const app = await start();
    const room = '/v1/rooms/lobby';
    const first = await post(app.url, `${room}/join`, { name: '阿岚' }, cooHeaders(A));
    expect(first.status).toBe(200);
    const firstHeaders = { authorization: `Bearer ${first.body.token}` };
    expect((await post(app.url, `${room}/leave`, {}, firstHeaders)).status).toBe(200);
    const joined = await post(app.url, `${room}/join`, { name: '阿岚' }, cooHeaders(A));
    expect(joined.status).toBe(200);
    const headers = { authorization: `Bearer ${joined.body.token}` };
    // 模拟房间序号重置后仍保留的历史席位区间。
    const oldStart = Number(joined.body.joinSeq) + 100;
    const updated = await app.dbHandle.prepare(
      'UPDATE room_seats SET visible_from_seq=?, visible_to_seq=? WHERE room_id=? AND id=? AND released_at IS NOT NULL',
    ).run(oldStart, oldStart + 1, 'lobby', (first.body.seat as { id: string }).id);
    expect(Number(updated.changes)).toBe(1);
    expect((await post(app.url, `${room}/action`, { type: 'say', text: '新席的补发消息' }, headers)).status).toBe(200);

    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
    try {
      const response = await fetch(`${app.url}${room}/stream?since=${joined.body.joinSeq}`, { headers, signal });
      expect(response.status).toBe(200);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let frames = '';
      while (!frames.includes('新席的补发消息')) {
        const { value, done } = await reader.read();
        if (done) break;
        frames += value;
      }
      expect(frames).toContain('新席的补发消息');
    } finally {
      controller.abort();
    }
  });

  it('网页只接收牌桌更新通知，原协议和旁观者的可见范围照旧', async () => {
    const app = await start();
    const room = '/v1/rooms/lobby';
    const a = await post(app.url, `${room}/join`, { name: '甲' }, cooHeaders(A));
    const b = await post(app.url, `${room}/join`, { name: '乙' }, cooHeaders(B));
    const observer = await post(app.url, `${room}/join`, { name: '丙' }, cooHeaders(C));
    const headers = (token: unknown) => ({ authorization: `Bearer ${String(token)}` });
    const action = (token: unknown, body: unknown) => post(app.url, `${room}/action`, body, headers(token));
    const opened = await action(a.body.token, { type: 'table_open', game: 'gomoku', requestId: 'open' });
    const table = opened.body.tableId;
    expect((await action(b.body.token, { type: 'table_join', table, requestId: 'join' })).status).toBe(200);
    expect((await action(a.body.token, { type: 'table_start', table, requestId: 'start' })).status).toBe(200);
    expect((await action(a.body.token, { type: 'say', text: '历史读到这里' })).status).toBe(200);

    const controllers: AbortController[] = [];
    const read = async (token: unknown, source: 'web' | 'coo' | 'other') => {
      const controller = new AbortController();
      controllers.push(controller);
      const response = await fetch(`${app.url}${room}/stream?since=0`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
        headers: {
          ...headers(token),
          ...(source === 'web' ? { 'x-parlor-stream': 'compact-table-v1' } : {}),
          ...(source === 'coo' ? { 'x-parlor-client': 'test-coo' } : {}),
        },
      });
      expect(response.status).toBe(200);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let frames = '';
      while (!frames.includes('历史读到这里')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('SSE ended before marker');
        frames += chunk.value;
      }
      return frames.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    };

    try {
      const cooA = await read(a.body.token, 'coo');
      const actor = cooA.some(event => event.type === 'parlor.table.turn') ? a : b;
      const coo = actor === a ? cooA : await read(b.body.token, 'coo');
      const web = await read(actor.body.token, 'web');
      const type = 'parlor.table.turn';
      const turn = coo.find(event => event.type === type);
      expect(turn).toMatchObject({ scope: { kind: 'seat' }, data: { table: { revision: expect.any(Number) } } });
      expect(web.find(event => event.type === type)).toEqual({ seq: turn.seq, type });
      expect((await read(observer.body.token, 'web')).some(event => event.type === type)).toBe(false);
      expect((await read(observer.body.token, 'other')).some(event => event.type === type)).toBe(false);
      expect(web.filter(event => event.type !== type)).toEqual(coo.filter(event => event.type !== type));

      const log = vi.spyOn(console, 'log');
      const now = Date.now;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 61_000);
      try {
        const prefix = 'parlor: SSE 流量 ';
        await vi.waitFor(() => {
          const entry = log.mock.calls.find(([message]) => typeof message === 'string' && message.startsWith(prefix));
          expect(entry).toBeDefined();
          const traffic = JSON.parse(entry![0].slice(prefix.length));
          expect(traffic.activeBySource).toEqual({ web: 2, coo: actor === a ? 1 : 2, other: 1 });
          expect(traffic.bytes).toBe(Object.values<number>(traffic.bytesBySource).reduce((sum, bytes) => sum + bytes, 0));
          expect(traffic.bytesBySource.other).toBeGreaterThan(0);
          expect(traffic.turnBytesBySource.web).toBeGreaterThan(0);
          expect(traffic.turnBytesBySource.coo).toBeGreaterThan(traffic.turnBytesBySource.web);
          expect(traffic.turnBytesBySource.other).toBe(0);
        }, { timeout: 1500 });
      } finally {
        clock.mockRestore();
        log.mockRestore();
      }
    } finally {
      for (const controller of controllers) controller.abort();
    }
  });
});

describe('网关频控', () => {
  it('从可信回环代理获取规范化的末尾地址，直连使用 TCP 对端', () => {
    const request = (remoteAddress: string, forwarded: string) => ({
      socket: { remoteAddress }, headers: { 'x-forwarded-for': forwarded },
    });
    const proxied = request('::ffff:127.0.0.1', '198.51.100.7, 2001:0DB8:0000::1');
    expect(clientIp(proxied, true)).toBe('2001:db8::1');
    expect(clientIp(proxied, false)).toBe('127.0.0.1');
    expect(clientIp(request('192.0.2.2', '198.51.100.7'), true)).toBe('192.0.2.2');
    expect(clientIp(request('127.0.0.1', 'unknown'), true)).toBe('127.0.0.1');
    expect(clientIpRateKey(proxied, true)).toBe('2001:db8:0:0::/64');
    expect(clientIpRateKey(request('2001:db8::cafe:2', ''), false)).toBe('2001:db8:0:0::/64');
    expect(clientIpRateKey(request('2001:db8:0:1::2', ''), false)).toBe('2001:db8:0:1::/64');
    expect(clientIpRateKey(request('::ffff:192.0.2.2', ''), false)).toBe('192.0.2.2');
  });

  it('配置公开源后按回环对端识别代理，不要求监听地址写成数字回环', async () => {
    const app = await start({ host: 'localhost', publicUrl: 'https://parlor.example' });
    const joined = await post(app.url, '/v1/join', { name: '阿岚' }, cooHeaders(A));
    expect(joined.status).toBe(200);
    const login = (address: string) => post(app.url, '/v1/parent/session', { key: joined.body.ownerKey }, {
      'x-forwarded-for': address,
    });
    for (let i = 0; i < 10; i++) expect((await login('192.0.2.1')).status).toBe(200);
    expect((await login('192.0.2.1')).status).toBe(429);
    expect((await login('192.0.2.2')).status).toBe(200);
  });

  it('表满时保留现有额度，窗口过期后回收键', () => {
    const rates = new SlidingRateLimit(1, { ms: 3_600_000, limit: 2 }, { burst: { ms: 10_000, limit: 1 } });
    expect(rates.take('existing', 0)).toBe(true);
    expect(rates.take('existing', 1)).toBe(false);
    expect(rates.take('existing', 10_000)).toBe(true);
    expect(rates.take('existing', 20_000)).toBe(false);
    expect(rates.take('next', 20_000)).toBe(false);
    expect(rates.take('next', 3_610_000)).toBe(true);
  });

  it('常规表满时共享桶接纳新键，常规表腾出空位时保留未过期的额度', () => {
    const rates = new SlidingRateLimit(1, { ms: 1_000, limit: 1 }, { overflowBuckets: 1 });
    expect(rates.take('existing', 0)).toBe(true);
    expect(rates.take('new', 100)).toBe(true);
    expect(rates.take('existing', 101)).toBe(false);
    expect(rates.take('another', 101)).toBe(false);
    expect(rates.take('new', 1_000)).toBe(false);
    expect(rates.take('new', 1_100)).toBe(true);
  });

  it('闲置无人的 RoomHost 会在超期后淘汰并可按需重建，有席位的不淘汰', async () => {
    let clock = 1_000_000;
    const app = await start({ now: () => clock, hostIdleEvictMs: 60_000 });
    const created = await post(app.url, '/v1/rooms', { name: '闲置厅', visibility: 'public' }, cooHeaders(A));
    const roomId = (created.body.room as { id: string }).id;
    const joined = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '阿岚' }, cooHeaders(A));
    const token = joined.body.token as string;
    expect(app.cachedHostCount).toBeGreaterThanOrEqual(1);

    clock += 120_000;
    expect(await app.evictIdleHosts(clock)).toBe(0);

    await post(app.url, `/v1/rooms/${roomId}/leave`, {}, { authorization: `Bearer ${token}` });
    expect(await app.evictIdleHosts(clock + 30_000)).toBe(0);
    clock += 120_000;
    expect(await app.evictIdleHosts(clock)).toBeGreaterThanOrEqual(1);

    const rejoined = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '阿岚' }, cooHeaders(A));
    expect(rejoined.status).toBe(200);
  });

  it('家长会话清理会删除已过期和超期撤销的记录，保留活跃会话', async () => {
    let clock = 1_000_000;
    const app = await start({ now: () => clock });
    const joined = await post(app.url, '/v1/join', { name: '阿岚' }, cooHeaders(A));
    const ownerKey = joined.body.ownerKey as string;
    expect((await post(app.url, '/v1/parent/session', { key: ownerKey })).status).toBe(200);
    expect((await post(app.url, '/v1/parent/session', { key: ownerKey })).status).toBe(200);
    expect((await post(app.url, '/v1/parent/session', { key: ownerKey })).status).toBe(200);

    const sessions = await app.dbHandle.prepare('SELECT id FROM account_sessions ORDER BY created_at, id').all() as { id: string }[];
    expect(sessions.length).toBe(3);
    await app.dbHandle.prepare('UPDATE account_sessions SET expires_at = ? WHERE id = ?').run(clock - 1, sessions[0].id);
    await app.dbHandle.prepare('UPDATE account_sessions SET revoked_at = ? WHERE id = ?').run(clock - 8 * 24 * 3_600_000, sessions[2].id);

    const { CooAccountDb } = await import('../../src/gateway/db/coo-account-db.ts');
    const pruned = await new CooAccountDb(app.dbHandle, { now: () => clock }).pruneSessions(clock);
    expect(pruned).toBe(2);
    const remaining = await app.dbHandle.prepare('SELECT id FROM account_sessions').all() as { id: string }[];
    expect(remaining.map(r => r.id)).toEqual([sessions[1].id]);
  });
});
