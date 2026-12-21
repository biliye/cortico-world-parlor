/**
 * 家长下场：ownerKey 换的会话可以给自己领一个 human 席位。
 * 关键约束：同一个家长链接在任何浏览器都是同一个玩家身份（cooId 不变），
 * 但账本/筹码与孩子那份分开；孩子自己的席位不受影响。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pgServerStorage } from '../helpers/pg.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { RoomHost } from '../../src/gateway/hosts/room-host.ts';
import { EventDb } from '../../src/gateway/db/event-db.ts';
import { LedgerDb } from '../../src/gateway/db/ledger-db.ts';

const COO = 'coo-parenttest1';

let dir: string | undefined;
let server: WorldServer | undefined;

afterEach(async () => {
  if (server) await server.close();
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const start = async (publicUrl?: string): Promise<WorldServer> => {
  dir = mkdtempSync(join(tmpdir(), 'parlor-parent-'));
  server = await WorldServer.create({ allowGuestJoin: true,
    ...(await pgServerStorage(join(dir, 'parlor.db'))),
    port: 0,
    inviteCode: 'inv',
    defaultRoomId: 'lobby',
    trustLoopbackProxy: true,
    ...(publicUrl ? { publicUrl } : {}),
  });
  await server.listen();
  return server;
};

const cooHeaders = (cooId: string): Record<string, string> => ({
  'content-type': 'application/json',
  'x-parlor-coo': cooId,
  'x-parlor-coo-secret': `secret-${cooId}-0123456789`,
});

type Json = Record<string, unknown>;

const post = async (base: string, path: string, body: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Json, headers: response.headers };
};

const getWith = async (base: string, path: string, headers: Record<string, string>) => {
  const response = await fetch(`${base}${path}`, { headers });
  return { status: response.status, body: await response.json() as Json };
};

const cookieOf = (response: Response): string => (response.headers.get('set-cookie') || '').split(';')[0];

/** 给孩子所在的默认客厅再填 29 个席位。 */
const fillLobby = async (app: WorldServer): Promise<void> => {
  await app.dbHandle.exec(`
    INSERT INTO coos(id, kind, display_name, created_at)
      SELECT 'coo-fill-' || n, 'pet', '成员' || n, 1 FROM generate_series(1, 29) AS n;
    INSERT INTO room_seats(room_id, id, coo_id, kind, name, tier, token_hash, joined_at, visible_from_seq)
      SELECT 'lobby', 'fill-' || n, 'coo-fill-' || n, 'pet', '成员' || n, 'off', 'fill-token-' || n, 1, 0
      FROM generate_series(1, 29) AS n;
  `);
};

describe('家长下场', () => {
  it('档案中转按绑定分发，拒绝跨身份、并发、重复回复及退出后的迟到结果', async () => {
    const app = await start();
    const register = async (id: string, name: string) => {
      const child = await post(app.url, '/v1/join', { name }, { ...cooHeaders(id), 'x-parlor-invite': 'inv' });
      const session = await post(app.url, '/v1/parent/session', { key: child.body.ownerKey });
      expect(session.status).toBe(200);
      return { accountId: (session.body.account as { id: string }).id, cookie: session.headers.get('set-cookie')!.split(';')[0] };
    };
    const a = await register(COO, '小满');
    const other = 'coo-otherchild';
    const b = await register(other, '阿栗');
    const path = '/v1/parent/archive';
    const body = { accountId: a.accountId, query: { kind: 'chat', search: '查档', secret: '不要转发' } };
    expect((await post(app.url, path, body)).status).toBe(401);
    expect((await post(app.url, path, body, { cookie: b.cookie })).status).toBe(403);
    expect((await post(app.url, path, body, { cookie: a.cookie, origin: 'https://other.invalid' })).status).toBe(403);
    const submit = () => post(app.url, path, body, { cookie: a.cookie });
    const poll = () => getWith(app.url, '/v1/me/archive/poll', cooHeaders(COO));
    const reply = (id: string, task: unknown) => post(app.url, '/v1/me/archive/reply',
      { result: { messages: [] } }, { ...cooHeaders(id), 'x-archive-request': String(task) });
    const first = submit();
    const task = await poll();
    expect(task.body.query).toEqual({ kind: 'chat', search: '查档' });
    expect((await submit()).status).toBe(429);
    expect((await reply(other, task.body.id)).status).toBe(404);
    expect((await reply(COO, task.body.id)).status).toBe(200);
    expect((await first).body).toEqual({ messages: [] });
    expect((await reply(COO, task.body.id)).status).toBe(404);
    const later = submit();
    const second = await poll();
    expect(second.body.id).not.toBe(task.body.id);
    expect((await post(app.url, '/v1/parent/logout', {}, { cookie: a.cookie })).status).toBe(200);
    expect((await reply(COO, second.body.id)).status).toBe(200);
    expect((await later).status).toBe(401);
  });

  it.each(['json', 'origin', 'fetch-site'] as const)('HTTPS 家长页可用 %s 退出，原 Secure 会话失效', async format => {
    const origin = 'https://parlor.example.test';
    const app = await start(origin);
    const joined = await post(app.url, '/v1/join', { name: '小满' }, {
      ...cooHeaders(COO), 'x-parlor-invite': 'inv',
    });
    const session = await post(app.url, '/v1/parent/session', { key: joined.body.ownerKey });
    const setCookie = session.headers.get('set-cookie') ?? '';
    expect(session.status).toBe(200);
    expect(setCookie).toContain('; Secure');
    const cookie = setCookie.split(';')[0]!;
    const directOrigin = await post(app.url, '/v1/parent/logout', {}, { origin: app.url, cookie });
    expect(directOrigin.status).toBe(403);
    const unsupported = await post(app.url, '/v1/parent/logout', {}, { origin, cookie, 'content-type': 'text/plain' });
    expect(unsupported.status).toBe(403);
    expect((await getWith(app.url, '/v1/parent/me', { cookie })).status).toBe(200);
    const headers = new Headers({ cookie });
    if (format === 'fetch-site') headers.set('sec-fetch-site', 'same-origin');
    else headers.set('origin', origin);
    if (format === 'json') headers.set('content-type', 'application/json');
    const logout = await fetch(app.url + '/v1/parent/logout', { method: 'POST', headers });
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0; Secure');
    expect((await getWith(app.url, '/v1/parent/me', { cookie })).status).toBe(401);
  });

  it.each(['empty', 'json'] as const)('未配置公开源时 localhost 家长页可以用 %s 请求退出', async format => {
    const app = await start();
    const origin = app.url.replace('127.0.0.1', 'localhost');
    const joined = await post(origin, '/v1/join', { name: '小满' }, {
      ...cooHeaders(COO), 'x-parlor-invite': 'inv',
    });
    expect(joined.status).toBe(200);
    const session = await post(origin, '/v1/parent/session', { key: joined.body.ownerKey });
    expect(session.status).toBe(200);
    const cookie = session.headers.get('set-cookie')!.split(';')[0];
    const headers = new Headers({ origin, cookie, 'sec-fetch-site': 'same-origin' });
    if (format === 'json') headers.set('content-type', 'application/json');
    const logout = await fetch(origin + '/v1/parent/logout', { method: 'POST', headers });
    expect(logout.status).toBe(200);
    expect((await getWith(origin, '/v1/parent/me', { cookie })).status).toBe(401);
  });

  it('普通客厅占满 30 席时，带钥匙和会话下场都直接落到大厅', async () => {
    const app = await start();
    const child = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, {
      ...cooHeaders(COO), 'x-parlor-invite': 'inv',
    });
    expect(child.status).toBe(200);
    await fillLobby(app);
    const first = await post(app.url, '/v1/parent/play', { key: child.body.ownerKey });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ room: 'hall', roomName: '大厅', fallback: 'room_full', seat: { kind: 'human' } });
    const cookie = first.headers.get('set-cookie')!.split(';')[0];
    const retry = await post(app.url, '/v1/parent/play', {}, { cookie });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ room: 'hall', fallback: 'room_full', seat: first.body.seat });
    expect(await app.dbHandle.prepare("SELECT capacity FROM rooms WHERE id = 'hall'").get()).toEqual({ capacity: 1500 });
    const hall = await getWith(app.url, '/v1/rooms/hall/room', { authorization: `Bearer ${retry.body.token}` });
    expect(hall.status).toBe(200);
    expect(hall.body).toMatchObject({ seat: { id: (first.body.seat as { id: string }).id } });

    await app.dbHandle.prepare("UPDATE room_seats SET released_at=1 WHERE room_id='lobby' AND id='fill-29'").run();
    const returned = await post(app.url, '/v1/parent/play', {}, { cookie });
    expect(returned.status).toBe(200);
    expect(returned.body.room).toBe('lobby');
    expect(returned.body).not.toHaveProperty('fallback');
    const reissue = await post(app.url, '/v1/parent/play', {}, { cookie });
    expect(reissue.status).toBe(200);
    expect(reissue.body).toMatchObject({ room: 'lobby', seat: returned.body.seat });
  });

  it('家长从另一间客厅入场遇满员时，只提交去大厅的换厅', async () => {
    const app = await start();
    const child = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, {
      ...cooHeaders(COO), 'x-parlor-invite': 'inv',
    });
    expect(child.status).toBe(200);
    const created = await post(app.url, '/v1/rooms', { name: '二厅', visibility: 'public' }, cooHeaders(COO));
    expect(created.status).toBe(200);
    const sourceRoom = (created.body.room as { id: string }).id;
    const first = await post(app.url, '/v1/parent/play', { key: child.body.ownerKey, room: sourceRoom });
    expect(first.status).toBe(200);
    expect(first.body.room).toBe(sourceRoom);
    const sourceSeat = (first.body.seat as { id: string }).id;
    const playerCooId = (first.body.identity as { cooId: string }).cooId;
    const cookie = first.headers.get('set-cookie')!.split(';')[0];
    await fillLobby(app);

    const moved = await post(app.url, '/v1/parent/play', { room: 'lobby' }, { cookie });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ room: 'hall', fallback: 'room_full', identity: { cooId: playerCooId } });
    expect(await app.dbHandle.prepare('SELECT room_id, id FROM room_seats WHERE coo_id=? AND released_at IS NULL')
      .all(playerCooId)).toEqual([{ room_id: 'hall', id: (moved.body.seat as { id: string }).id }]);
    expect(await app.dbHandle.prepare('SELECT id FROM room_seats WHERE room_id=? AND id=? AND released_at IS NOT NULL')
      .get(sourceRoom, sourceSeat)).toEqual({ id: sourceSeat });
    expect(await app.dbHandle.prepare("SELECT data_json->>'to' AS destination FROM events WHERE room_id=? AND from_id=? AND type='parlor.left'")
      .all(sourceRoom, sourceSeat)).toEqual([{ destination: 'hall' }]);
  });

  it('先过滤不展示的事件再取最近消息，牌桌推进不会重发消息区块', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, {
      ...cooHeaders(COO), 'x-parlor-invite': 'inv',
    });
    expect((await post(app.url, '/v1/rooms/lobby/join', { name: '其他玩家' }, {
      ...cooHeaders('coo-otherplayer'), 'x-parlor-invite': 'inv',
    })).status).toBe(200);
    const session = await post(app.url, '/v1/parent/session', { key: joined.body.ownerKey });
    expect(session.status).toBe(200);
    const auth = { cookie: (session.headers.get('set-cookie') ?? '').split(';')[0] };
    const endpoint = '/v1/parent/view?view=compact-v1&limit=2';
    const events = new EventDb(app.dbHandle);
    const event = { ts: Date.now(), from: 'system', scope: { kind: 'room' } as const };
    const seatId = (joined.body.seat as { id: string }).id;
    await events.append('lobby', { ...event, type: 'parlor.say', text: '普通消息' });
    const tableChat = await events.append('lobby', {
      ...event, type: 'parlor.table.say', text: '桌边聊天', data: { name: '小满' },
      scope: { kind: 'table', tableId: 'test-table', seats: [seatId] }, audience: [{ cooId: COO, seatId }],
    });
    await events.append('lobby', {
      ...event, type: 'parlor.table.say', text: '其他桌的聊天',
      scope: { kind: 'table', tableId: 'other-table', seats: [] }, audience: [{ cooId: 'coo-otherplayer' }],
    });
    await events.append('lobby', { ...event, type: 'parlor.table.action', text: '牌桌动作' });
    const first = await getWith(app.url, endpoint, auth);
    expect(first.status).toBe(200);
    expect(first.body.events).toMatchObject([
      { type: 'parlor.say', text: '普通消息' },
      { seq: tableChat.seq, type: 'parlor.table.say', text: '桌边聊天', data: { name: '小满' } },
    ]);
    const { events: eventsVersion } = first.body.versions as { events: string };
    await events.append('lobby', {
      ...event, type: 'parlor.table.turn', text: '回合', scope: { kind: 'seat', seatId },
    });
    await events.append('lobby', { ...event, type: 'parlor.left', text: '限频的离开提示', data: { presenceWeb: false } });
    const updated = await getWith(app.url, `${endpoint}&eventsVersion=${eventsVersion}`, auth);
    expect(updated.body.versions).toMatchObject({ events: eventsVersion });
    expect(updated.body.events).toBeUndefined();
    const legacy = await getWith(app.url, '/v1/parent/view?limit=2', auth);
    expect(legacy.body.events).toMatchObject([{ type: 'parlor.table.turn' }, { type: 'parlor.left' }]);
  });

  it('关闭信箱时私聊不下发也不占聊天名额，打开后仍保持未读', async () => {
    const app = await start();
    const joinChild = (id: string, name: string) => post(app.url, '/v1/join', { name }, {
      ...cooHeaders(id), 'x-parlor-invite': 'inv',
    });
    const child = await joinChild(COO, '小满');
    const peerId = 'coo-otherplayer';
    const peer = await joinChild(peerId, '阿岚');
    const session = await post(app.url, '/v1/parent/session', { key: child.body.ownerKey });
    const auth = { cookie: session.headers.get('set-cookie')!.split(';')[0] };
    const read = async (params: string) =>
      (await getWith(app.url, '/v1/parent/view?view=compact-v1&' + params, auth)).body;
    expect((await post(app.url, '/v1/rooms/lobby/action', { type: 'say', text: '普通发言' },
      { authorization: `Bearer ${peer.body.token}` })).status).toBe(200);
    expect((await post(app.url, '/v1/dm', { to: COO, text: '私聊正文' }, cooHeaders(peerId))).status).toBe(200);

    const closed = await read('mail=none&limit=80');
    expect(closed).toMatchObject({ mail: [], state: { mailUnread: 1 } });
    expect(JSON.stringify(closed)).not.toContain('私聊正文');
    const chat = [{ type: 'parlor.say', text: '普通发言' }];
    expect((await read('mail=none&limit=1')).events).toMatchObject(chat);
    expect(await read('events=chat&limit=1')).toMatchObject({
      events: chat, mail: [{ text: '私聊正文', read: false }], state: { mailUnread: 1 },
    });
    expect((await read('mail=none')).state).toMatchObject({ mailUnread: 1 });
    expect((await read('limit=1')).events).toMatchObject([{ type: 'parlor.whisper' }]);
  });

  it('家长紧凑视图只发送变化的区块，并在退出席位后清空历史', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, {
      ...cooHeaders(COO), 'x-parlor-invite': 'inv',
    });
    const session = await post(app.url, '/v1/parent/session', { key: joined.body.ownerKey });
    const auth = { cookie: (session.headers.get('set-cookie') ?? '').split(';')[0] };
    const endpoint = '/v1/parent/view?view=compact-v1&limit=80';
    const first = await getWith(app.url, endpoint, auth);
    expect(first.body).toMatchObject({ state: { room: { id: 'lobby' } }, events: expect.any(Array), mail: [] });
    const versions = first.body.versions as Record<string, string>;
    const poll = endpoint + '&' + new URLSearchParams({
      stateVersion: versions.state, eventsVersion: versions.events, mailVersion: versions.mail,
    });
    expect(Object.keys((await getWith(app.url, poll, auth)).body).sort()).toEqual(['now', 'versions']);
    expect((await getWith(app.url, poll, {})).status).toBe(401);

    const player = { authorization: `Bearer ${joined.body.token as string}` };
    const said = await post(app.url, '/v1/rooms/lobby/action', { type: 'say', text: '一条新消息' }, player);
    expect(said.status).toBe(200);
    const changed = await getWith(app.url, poll, auth);
    expect(changed.body.events).toContainEqual(expect.objectContaining({ text: '一条新消息' }));
    expect(changed.body.mail).toBeUndefined();

    const left = await post(app.url, '/v1/rooms/lobby/leave', {}, player);
    expect(left.status).toBe(200);
    expect((await getWith(app.url, poll, auth)).body).toMatchObject({ state: { seat: null, room: null }, events: [] });
  });

  it('家长用只读会话观战孩子当前桌，满厅仍可看且不入座', async () => {
    const app = await start();
    const headers = { ...cooHeaders(COO), 'x-parlor-invite': 'inv' };
    const room = 'lobby';
    const child = await post(app.url, `/v1/rooms/${room}/join`, { name: '小满' }, headers);
    expect(child.status).toBe(200);
    const second = await post(app.url, `/v1/rooms/${room}/join`, { name: '对手' }, {
      ...cooHeaders('coo-parenttest2'), 'x-parlor-invite': 'inv',
    });
    expect(second.status).toBe(200);
    const childSeat = { authorization: `Bearer ${child.body.token as string}` };
    const secondSeat = { authorization: `Bearer ${second.body.token as string}` };
    const act = (body: Json, seat = childSeat) => post(app.url, `/v1/rooms/${room}/action`, body, seat);
    const opened = await act({ type: 'table_open', game: 'gomoku', requestId: 'open-watch' });
    expect(opened.status).toBe(200);
    const table = opened.body.tableId as string;
    const parentAuth = async (key: unknown) => {
      const session = await post(app.url, '/v1/parent/session', { key });
      expect(session.status).toBe(200);
      return { cookie: session.headers.get('set-cookie')!.split(';')[0] };
    };
    const auth = await parentAuth(child.body.ownerKey);
    const view = async (parent = auth) =>
      (await getWith(app.url, '/v1/parent/view?view=compact-v1&mail=none', parent)).body.state;
    expect(await view(await parentAuth(second.body.ownerKey))).not.toHaveProperty('table');
    const waiting = await view();
    expect(waiting).toMatchObject({ table: { game: 'gomoku', status: 'open' } });
    expect(waiting).not.toHaveProperty('watchTableId');
    expect((await act({ type: 'table_join', table, requestId: 'join-watch' }, secondSeat)).status).toBe(200);
    expect((await act({ type: 'table_start', table, requestId: 'start-watch' })).status).toBe(200);
    expect(await view()).toMatchObject({ table: { game: 'gomoku', status: 'playing' }, watchTableId: table });
    const capacity = child.body.maxSeats as number;
    for (let i = 2; i < capacity; i++) {
      const filler = await post(app.url, `/v1/rooms/${room}/join`, { name: `茶客 ${i}` }, {
        ...cooHeaders(`coo-watchfiller${i}`), 'x-parlor-invite': 'inv', 'x-forwarded-for': `198.51.100.${i}`,
      });
      expect(filler.status).toBe(200);
    }
    expect((await getWith(app.url, '/v1/parent/view', auth)).body.watchTableId).toBe(table);
    const endpoint = '/v1/parent/table?table=' + encodeURIComponent(table);
    expect((await getWith(app.url, endpoint, {})).status).toBe(401);
    expect((await getWith(app.url, '/v1/parent/table?table=other', auth)).status).toBe(404);
    const watched = await getWith(app.url, endpoint, auth);
    expect(watched.status).toBe(200);
    expect(watched.body).toMatchObject({ table: { tableId: table, status: 'playing', board: expect.any(Array) } });
    expect(Object.keys(watched.body).sort()).toEqual(['now', 'online', 'seats', 'table']);
    expect(watched.body.seats).toHaveLength(2);
    expect(watched.body.seats).toContainEqual({ id: (child.body.seat as { id: string }).id, name: '小满', kind: 'pet' });
    const paused = vi.spyOn(RoomHost.prototype, 'tablePublic').mockResolvedValueOnce({
      ...(watched.body.table as NonNullable<Awaited<ReturnType<RoomHost['tablePublic']>>>), frozen: true,
    });
    try {
      expect((await getWith(app.url, endpoint, auth)).status).toBe(409);
    } finally { paused.mockRestore(); }
    const roomView = await getWith(app.url, `/v1/rooms/${room}/room`, childSeat);
    expect((roomView.body.seats as unknown[]).length).toBe(capacity);
    const resigning = (watched.body.table as { turn: string }).turn === (child.body.seat as { id: string }).id
      ? childSeat : secondSeat;
    const revision = (watched.body.table as { revision: number }).revision;
    expect((await act({ type: 'game_action', table, revision, action: 'resign', params: {}, requestId: 'end-watch' }, resigning)).status).toBe(200);
    expect((await getWith(app.url, endpoint, auth)).status).toBe(404);
    const ended = await view();
    expect(ended).not.toHaveProperty('table');
    expect(ended).not.toHaveProperty('watchTableId');
    expect(ended).toMatchObject({ ledger: { games: 1 } });
    const { games, wins, losses, draws } = (ended as { ledger: Json }).ledger;
    const left = await post(app.url, '/v1/parent/leave', { seatId: (child.body.seat as Json).id }, auth);
    expect(left.status).toBe(200);
    const away = await view();
    expect(away).toMatchObject({ seat: null, room: null, ledger: { games, wins, losses, draws } });
    expect(away).not.toHaveProperty('ledgerRoom');
    expect(away).not.toHaveProperty('ledger.recent');
  });

  it('同一链接固定一个玩家身份；孩子席位与账本不受影响', async () => {
    const app = await start();
    // 孩子：一个 Coo 进默认客厅，第一次进会拿到 ownerKey。
    const joined = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, { ...cooHeaders(COO), 'x-parlor-invite': 'inv' });
    expect(joined.status).toBe(200);
    const ownerKey = joined.body.ownerKey as string;
    expect(ownerKey).toBeTruthy();
    const childToken = joined.body.token as string;
    const childSeatId = (joined.body.seat as { id: string }).id;

    // 家长：用 key 换会话。
    const session = await fetch(`${app.url}/v1/parent/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ownerKey }),
    });
    expect(session.status).toBe(200);
    const cookie = cookieOf(session);
    expect(cookie).toContain('parlor_parent=');

    // 账户的默认显示名跟着孩子走：「<孩子名>的家长」。
    const me = await getWith(app.url, '/v1/parent/me', { cookie });
    expect(me.status).toBe(200);
    expect((me.body.account as { displayName: string }).displayName).toBe('小满的家长');

    // 没有会话不能下场。
    const denied = await post(app.url, '/v1/parent/play', {});
    expect(denied.status).toBe(401);

    // 带钥匙一次做完换会话 + 下场（网页「我下场玩」走这条，少一个来回）。
    const direct = await fetch(`${app.url}/v1/parent/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ownerKey }),
    });
    expect(direct.status).toBe(200);
    expect(cookieOf(direct)).toContain('parlor_parent=');
    const directBody = await direct.json() as Json;
    expect((directBody.seat as { kind: string }).kind).toBe('human');
    const badKey = await post(app.url, '/v1/parent/play', { key: 'not-a-key' });
    expect(badKey.status).toBe(401);

    // 第一次下场：新 human 席位，能读快照。
    const first = await post(app.url, '/v1/parent/play', {}, { cookie });
    expect(first.status).toBe(200);
    const playerCooId = (first.body.identity as { cooId: string }).cooId;
    const playerSeat = first.body.seat as { id: string; kind: string; name: string };
    expect(playerSeat.kind).toBe('human');
    // 默认名跟着孩子走：「<孩子名>家的家长」。
    expect(playerSeat.name).toBe('小满家的家长');
    expect(first.body.player).toBe(true);
    const firstToken = first.body.token as string;
    const snap = await getWith(app.url, '/v1/room', { authorization: `Bearer ${firstToken}` });
    expect(snap.status).toBe(200);
    expect((snap.body.seat as { id: string }).id).toBe(playerSeat.id);
    // 0.38.0 起没有筹码：快照里只剩战绩，不再有余额字段。
    expect('chips' in (snap.body.ledger as Record<string, unknown>)).toBe(false);

    // 第二次下场：同一个玩家身份，换一张新令牌；旧令牌作废。
    const second = await post(app.url, '/v1/parent/play', {}, { cookie });
    expect(second.status).toBe(200);
    expect((second.body.identity as { cooId: string }).cooId).toBe(playerCooId);
    expect((second.body.seat as { id: string }).id).toBe(playerSeat.id);
    expect(second.body.token).not.toBe(firstToken);
    const stale = await getWith(app.url, '/v1/room', { authorization: `Bearer ${firstToken}` });
    expect(stale.status).toBe(401);
    const fresh = await getWith(app.url, '/v1/room', { authorization: `Bearer ${second.body.token as string}` });
    expect(fresh.status).toBe(200);

    // 孩子还在自己的席位上，令牌照常。
    const child = await getWith(app.url, '/v1/room', { authorization: `Bearer ${childToken}` });
    expect(child.status).toBe(200);
    expect((child.body.seat as { id: string }).id).toBe(childSeatId);
    // 家长页仍然看孩子，不看家长的玩家席位。
    const view = await getWith(app.url, '/v1/parent/view', { cookie });
    expect(view.status).toBe(200);
    expect((view.body.seat as { id: string }).id).toBe(childSeatId);
  });

  it('家长换客厅：同一个玩家身份原子切过去', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, { ...cooHeaders(COO), 'x-parlor-invite': 'inv' });
    const ownerKey = joined.body.ownerKey as string;
    const session = await fetch(`${app.url}/v1/parent/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ownerKey }),
    });
    const cookie = cookieOf(session);

    const created = await post(app.url, '/v1/rooms', { name: '二厅', visibility: 'public' }, cooHeaders(COO));
    const roomId = (created.body.room as { id: string }).id;

    const first = await post(app.url, '/v1/parent/play', {}, { cookie });
    const playerCooId = (first.body.identity as { cooId: string }).cooId;

    const moved = await post(app.url, '/v1/parent/play', { room: roomId }, { cookie });
    expect(moved.status).toBe(200);
    expect(moved.body.room).toBe(roomId);
    expect((moved.body.identity as { cooId: string }).cooId).toBe(playerCooId);
    const token = moved.body.token as string;
    const snap = await getWith(app.url, `/v1/rooms/${roomId}/room`, { authorization: `Bearer ${token}` });
    expect(snap.status).toBe(200);
    expect((snap.body.seat as { id: string }).id).toBe((moved.body.seat as { id: string }).id);
  });

  it('家长改名字：账户、玩家身份、当前席位一起改；同厅重名 409', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, { ...cooHeaders(COO), 'x-parlor-invite': 'inv' });
    const ownerKey = joined.body.ownerKey as string;
    const session = await fetch(`${app.url}/v1/parent/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ownerKey }),
    });
    const cookie = cookieOf(session);

    // 还没下场：改名只动账户，但会把玩家身份按这个名字建出来。
    const early = await post(app.url, '/v1/parent/rename', { name: '小满的妈妈' }, { cookie });
    expect(early.status).toBe(200);
    expect((early.body.account as { displayName: string }).displayName).toBe('小满的妈妈');
    expect(early.body.seat).toBeNull();
    const played = await post(app.url, '/v1/parent/play', {}, { cookie });
    expect((played.body.seat as { name: string }).name).toBe('小满的妈妈');

    // 下场后改名：当前席位跟着变，席位令牌不动。
    const renamed = await post(app.url, '/v1/parent/rename', { name: '小满的爸爸' }, { cookie });
    expect(renamed.status).toBe(200);
    expect((renamed.body.seat as { name: string }).name).toBe('小满的爸爸');
    const snap = await getWith(app.url, '/v1/room', { authorization: `Bearer ${played.body.token as string}` });
    expect((snap.body.seat as { name: string }).name).toBe('小满的爸爸');

    // 同厅已经有「小满」（孩子），不能改成同名。
    const clash = await post(app.url, '/v1/parent/rename', { name: '小满' }, { cookie });
    expect(clash.status).toBe(409);
    // 空名字与超长名字都拒绝。
    expect((await post(app.url, '/v1/parent/rename', { name: '   ' }, { cookie })).status).toBe(400);
    expect((await post(app.url, '/v1/parent/rename', { name: '一'.repeat(25) }, { cookie })).status).toBe(400);
    // 没有会话不行。
    expect((await post(app.url, '/v1/parent/rename', { name: '谁' })).status).toBe(401);
  });

  it('家长账户的战绩只算自己下场那份，玩法名跟服务端走', async () => {
    const app = await start();
    const joined = await post(app.url, '/v1/rooms/lobby/join', { name: '小满' }, { ...cooHeaders(COO), 'x-parlor-invite': 'inv' });
    const session = await fetch(`${app.url}/v1/parent/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: joined.body.ownerKey }),
    });
    const cookie = cookieOf(session);

    // 没有家长会话不给看。
    expect((await getWith(app.url, '/v1/parent/history', {})).status).toBe(401);

    // 还没下场：不临时建玩家身份，回空账 + 玩法名表。
    const me = await getWith(app.url, '/v1/parent/me', { cookie });
    const accountId = (me.body.account as { id: string }).id;
    const playerOf = async () => (await app.dbHandle
      .prepare('SELECT player_coo_id FROM accounts WHERE id=?').get(accountId) as { player_coo_id: string | null })
      .player_coo_id;
    const before = await getWith(app.url, '/v1/parent/history', { cookie });
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ player: false, ledger: null, items: [], next: null });
    expect(before.body.games).toContainEqual({ id: 'ddz', label: '斗地主' });
    expect(await playerOf()).toBeNull();

    // 下场拿到自己的玩家身份，再给他和孩子各记一局。
    const played = await post(app.url, '/v1/parent/play', {}, { cookie });
    const playerCooId = (played.body.identity as { cooId: string }).cooId;
    expect(await playerOf()).toBe(playerCooId);
    const ledger = new LedgerDb(app.dbHandle, { now: () => Date.now() });
    await ledger.record({
      kind: 'game', game: 'ddz', room: 'lobby', from: 'room', participants: [playerCooId], winners: [playerCooId],
      effectId: 'parent-history-win', data: { tableId: 't-parent' }, text: '地主胜', visibility: 'room',
    });
    await ledger.record({
      kind: 'game', game: 'gomoku', room: 'lobby', from: 'room', participants: [COO], winners: [COO],
      effectId: 'child-history-win', data: { tableId: 't-child' }, text: '孩子赢了', visibility: 'room',
    });

    const after = await getWith(app.url, '/v1/parent/history?limit=10', { cookie });
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ player: true, ledger: { games: 1, wins: 1, losses: 0, draws: 0 } });
    const items = after.body.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'game', game: 'ddz', gameLabel: '斗地主', result: 'win', text: '地主胜' });
    // 玩法筛选与非法时间窗。
    expect(((await getWith(app.url, '/v1/parent/history?game=gomoku', { cookie })).body.items as unknown[])).toHaveLength(0);
    expect((await getWith(app.url, '/v1/parent/history?from=200&until=100', { cookie })).status).toBe(400);
  });

  it('房间 join 不再能绕过邀请码：新身份要码，已有身份不用', async () => {
    const app = await start();
    const stranger = cooHeaders('coo-newguest001');
    const denied = await post(app.url, '/v1/rooms/lobby/join', { name: '路人' }, stranger);
    expect(denied.status).toBe(403);
    const allowed = await post(app.url, '/v1/rooms/lobby/join', { name: '路人' }, { ...stranger, 'x-parlor-invite': 'inv' });
    expect(allowed.status).toBe(200);
    // 已认证身份再次加入续用同一个席位，换令牌而不重建席位。
    const again = await post(app.url, '/v1/rooms/lobby/join', { name: '路人' }, stranger);
    expect(again.status).toBe(200);
    expect((again.body.seat as { id: string }).id).toBe((allowed.body.seat as { id: string }).id);
    expect(again.body.token).not.toBe(allowed.body.token);
    expect((await getWith(app.url, '/v1/rooms/lobby/room', { authorization: `Bearer ${allowed.body.token}` })).status).toBe(401);
  });
});
