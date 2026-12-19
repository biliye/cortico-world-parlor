import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonValue } from '../src/room/storage/json.ts';
import { pgServerStorage, pgTestEnabled } from './helpers/pg.ts';
import { ParlorClient } from '../src/room/client.ts';
import { WorldServer } from '../src/room/world-server.ts';

let server: WorldServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

const childId = 'coo-room-owner-0001';
const childHeaders = {
  'x-parlor-coo': childId,
  'x-parlor-coo-secret': 'owner-secret-01234567890123456789',
};
const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
const request = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(server!.url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
};

const setup = async (global: boolean, now?: () => number) => {
  server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), port: 0, inviteCode: 'inv',
    trustLoopbackProxy: true,
    now,
    ...(global ? { identityAuthority: 'self' } : {}) });
  await server.listen();
  const child = await request('/v1/rooms/hall/join', { name: '房主Coo', kind: 'pet' },
    { ...childHeaders, 'x-parlor-invite': 'inv' });
  expect(child.status).toBe(200);
  const player = await request('/v1/parent/play', { key: child.body.ownerKey, room: 'hall' });
  expect(player.status).toBe(200);
  if (global) expect(player.body.identity.cooSecret).toBe('seat-only');
  const created = await request('/v1/rooms', { name: '家长建的测试厅', visibility: 'public' }, bearer(player.body.token));
  expect(created.status).toBe(200);
  const owner = await server.dbHandle.prepare('SELECT owner_coo_id FROM rooms WHERE id=?')
    .get(created.body.room.id) as { owner_coo_id: string };
  expect(owner.owner_coo_id).toBe(player.body.identity.cooId);
  return { room: created.body.room.id as string, player: player.body, child: child.body };
};

describe('房主管理识别有效席位令牌', () => {
  it('家长只管理孩子自建厅，转私密清场撤招募，有桌拒关，无桌可归档恢复', async () => {
    const { room: other, child } = await setup(false);
    const session = await fetch(server!.url + '/v1/parent/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: child.ownerKey }),
    });
    const parent = { cookie: session.headers.get('set-cookie')!.split(';')[0]! };
    const list = async () => (await request('/v1/parent/rooms', undefined, parent)).body.rooms;
    expect((await request('/v1/parent/rooms')).status).toBe(401);
    expect(await list()).toEqual([]);
    const created = await request('/v1/rooms', { name: '小院', visibility: 'public' }, childHeaders);
    const id = created.body.room.id;
    const path = '/v1/rooms/' + id;
    for (const forbidden of [other, 'hall', 'lobby']) {
      expect((await request('/v1/rooms/' + forbidden + '/delete', {}, parent)).status).toBe(403);
    }
    expect((await request(path + '/delete', {}, { ...parent, origin: 'https://other.invalid' })).status).toBe(403);
    const client = new ParlorClient(server!.url);
    const home = await client.switchTo(child.token, 'hall', id);
    const guest = new ParlorClient(server!.url, { cooId: 'coo-guest-00001', cooSecret: 'visitor-secret-01234567890123' });
    await guest.join('inv', { name: '访客' }, id);
    expect(await guest.ownedRooms()).toEqual([]);
    await client.action(home.token, { type: 'table_open', game: 'ddz', matchOpen: true, requestId: 'open' }, id);
    const discovery = () => server!.dbHandle.prepare(
      'SELECT match_open FROM table_discovery d JOIN tables t ON t.id=d.table_id WHERE t.room_id=?',
    ).get(id);
    expect(await discovery()).toMatchObject({ match_open: 1 });
    expect(await list()).toEqual([expect.objectContaining({ id, visibility: 'public', archivedAt: null, seats: 2, tableCount: 1 })]);
    expect((await request(path + '/delete', {}, parent)).status).toBe(409);
    const clock = vi.spyOn(server!, 'pokeClock');
    expect((await request(path + '/visibility', { visibility: 'private' }, parent)).status).toBe(200);
    expect(clock).toHaveBeenCalled();
    clock.mockRestore();
    expect(await discovery()).toMatchObject({ match_open: 0 });
    expect(await list()).toEqual([expect.objectContaining({ id, visibility: 'private', seats: 1 })]);
    expect((await request('/v1/rooms')).body.rooms).not.toContainEqual(expect.objectContaining({ id }));
    await client.action(home.token, { type: 'table_leave', requestId: 'leave' }, id);
    expect((await request(path + '/delete', {}, parent)).status).toBe(200);
    expect(await list()).toEqual([expect.objectContaining({ id, archivedAt: expect.any(Number), seats: 0, tableCount: 0 })]);
    expect((await request(path + '/restore', {}, parent)).status).toBe(200);
    expect(await list()).toEqual([expect.objectContaining({ id, visibility: 'private', archivedAt: null })]);
  });

  it.each([false, true])('global=%s：家长创建的客厅可只凭席位令牌管理，不需要旧凭证或家长 cookie', async (global) => {
    const { room, player } = await setup(global);
    const access = await request(`/v1/rooms/${room}/access`, undefined, bearer(player.token));
    expect(access.status).toBe(200);
    expect(access.body.owner.cooId).toBe(player.identity.cooId);
    const changed = await request(`/v1/rooms/${room}/visibility`, { visibility: 'unlisted' }, bearer(player.token));
    expect(changed.status).toBe(200);
    const again = await request(`/v1/rooms/${room}/access`, undefined, bearer(player.token));
    expect(again.body.room.visibility).toBe('unlisted');
  });

  it('真人房主在自家客厅保席，主动换厅后按真人离线阈值回收', async () => {
    const { room, player } = await setup(false);
    const app = server!;
    const client = new ParlorClient(app.url);
    const home = await client.switchTo(player.token, 'hall', room);
    expect(home.seat.kind).toBe('human');

    const now = Date.now();
    const markOffline = app.dbHandle.prepare('UPDATE room_seats SET last_seen_at=? WHERE room_id=? AND id=?');
    await markOffline.run(now - 7 * 3_600_000, room, home.seat.id);
    expect(await app.releaseOfflineSeats(now)).toBe(0);
    expect((await request(`/v1/rooms/${room}/room`, undefined, bearer(home.token))).status).toBe(200);

    const away = await client.switchTo(home.token, room, 'lobby');
    await markOffline.run(now - 7 * 3_600_000, 'lobby', away.seat.id);
    expect(await app.releaseOfflineSeats(now)).toBe(1);
    expect((await request('/v1/rooms/lobby/room', undefined, bearer(away.token))).status).toBe(401);
  });

  it('陌生成员、伪造身份及无效/已释放令牌不能管理；房主换厅的新令牌仍可管理', async () => {
    const { room, player } = await setup(true);
    const visitor = await request('/v1/rooms/hall/join', { name: '来客' }, {
      'x-parlor-invite': 'inv', 'x-parlor-coo': 'coo-room-visitor-0002',
      'x-parlor-coo-secret': 'visitor-secret-01234567890123456789',
    });
    expect(visitor.status).toBe(200);
    expect((await request(`/v1/rooms/${room}/access`, undefined, bearer(visitor.body.token))).status).toBe(403);
    expect((await request(`/v1/rooms/${room}/visibility`, { visibility: 'private' }, bearer(visitor.body.token))).status).toBe(403);
    expect((await request(`/v1/rooms/${room}/access`, undefined, {
      ...bearer(visitor.body.token), 'x-parlor-coo': player.identity.cooId,
    })).status).toBe(403);
    expect((await request(`/v1/rooms/${room}/access`, undefined, bearer('forged-token'))).status).toBe(401);

    const moved = await new ParlorClient(server!.url).switchTo(player.token, 'hall', 'lobby');
    expect((await request(`/v1/rooms/${room}/access`, undefined, bearer(player.token))).status).toBe(401);
    expect((await request(`/v1/rooms/${room}/access`, undefined, bearer(moved.token))).status).toBe(200);
  });
});

describe('删除客厅', () => {
  it.each([false, true])('global=%s：只有房主能删除；释放席位、隐藏目录，历史与账户保留，重复操作幂等', async (global) => {
    const { room, player } = await setup(global);
    const client = new ParlorClient(server!.url);
    const childSeat = await server!.dbHandle.prepare("SELECT token_hash FROM room_seats WHERE coo_id=? AND released_at IS NULL").get(childId);
    const visitor = await request('/v1/rooms/' + room + '/join', { name: '来客' }, {
      'x-parlor-invite': 'inv', 'x-parlor-coo': 'coo-delete-visitor',
      'x-parlor-coo-secret': 'visitor-secret-01234567890123456789',
    });
    expect(visitor.status).toBe(200);
    const token = visitor.body.token;
    expect((await request('/v1/rooms/' + room + '/delete', {}, bearer(token))).status).toBe(403);
    expect((await request('/v1/rooms/' + room + '/delete', {}, bearer('forged'))).status).toBe(401);
    expect((await request('/v1/rooms/hall/delete', {}, bearer(player.token))).status).toBe(403);
    await client.action(token, { type: 'say', text: '保留的历史' }, room);
    const beforeCoos = (await server!.dbHandle.prepare('SELECT COUNT(*) AS n FROM coos').get())?.n;
    const beforeAccounts = (await server!.dbHandle.prepare('SELECT COUNT(*) AS n FROM accounts').get())?.n;
    const ledger = await server!.dbHandle.prepare('SELECT * FROM ledger_entries ORDER BY id').all();
    const deleted = await request('/v1/rooms/' + room + '/delete', {}, bearer(player.token));
    expect(deleted.status).toBe(200);
    expect(deleted.body.room).toMatchObject({ archived: true, seats: 0, capacity: 30 });
    const archived = (await server!.dbHandle.prepare('SELECT archived_at FROM rooms WHERE id=?').get(room))?.archived_at;
    const again = await request('/v1/rooms/' + room + '/delete', {}, bearer(player.token));
    expect(again.status).toBe(200);
    expect((await server!.dbHandle.prepare('SELECT archived_at FROM rooms WHERE id=?').get(room))?.archived_at).toBe(archived);
    expect((await request('/v1/rooms?all=1', undefined, bearer(player.token))).body.rooms.some((x: any) => x.id === room)).toBe(false);
    expect((await request('/v1/hall', undefined, bearer(player.token))).body.rooms.some((x: any) => x.id === room)).toBe(false);
    expect((await request('/v1/rooms/' + room + '/room', undefined, bearer(token))).status).toBe(401);
    expect((await request('/v1/rooms/' + room + '/access', undefined, bearer(player.token))).status).toBe(409);
    expect((await request('/v1/rooms/' + room + '/join', { name: '再来' }, {
      'x-parlor-invite': 'inv', 'x-parlor-coo': 'coo-delete-visitor',
      'x-parlor-coo-secret': 'visitor-secret-01234567890123456789',
    })).status).toBe(403);
    expect((await server!.dbHandle.prepare("SELECT COUNT(*) AS n FROM events WHERE room_id=? AND text='保留的历史'").get(room))?.n).toBe(1);
    const eventRows = await server!.dbHandle.prepare('SELECT data_json FROM events WHERE room_id = ?').all(room) as { data_json: unknown }[];
    const deletedNotices = eventRows.filter((row) => jsonValue<Record<string, unknown>>(row.data_json, {}).reason === 'room_deleted');
    expect(deletedNotices).toHaveLength(1);
    expect((await server!.dbHandle.prepare('SELECT COUNT(*) AS n FROM coos').get())?.n).toBe(beforeCoos);
    expect((await server!.dbHandle.prepare('SELECT COUNT(*) AS n FROM accounts').get())?.n).toBe(beforeAccounts);
    expect(await server!.dbHandle.prepare('SELECT * FROM ledger_entries ORDER BY id').all()).toEqual(ledger);
    expect(await server!.dbHandle.prepare("SELECT token_hash FROM room_seats WHERE coo_id=? AND released_at IS NULL").get(childId)).toEqual(childSeat);
    // PRAGMA 只有 SQLite 有；PG 的外键由约束本身保证。
    if (!pgTestEnabled()) {
      expect(await server!.dbHandle.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    }
  });

  it('未结束的等待、叫地主、打牌桌均阻止删除，拒绝时不改变席位和历史', async () => {
    const { room, player } = await setup(false);
    const client = new ParlorClient(server!.url);
    const moved = await client.switchTo(player.token, 'hall', room);
    await client.action(moved.token, { type: 'table_open', game: 'ddz', requestId: 'delete-guard-open' }, room);
    const before = (await server!.dbHandle.prepare('SELECT seq FROM rooms WHERE id=?').get(room))?.seq;
    for (const status of ['open', 'bidding', 'playing']) {
      await server!.dbHandle.prepare('UPDATE tables SET status=? WHERE room_id=?').run(status, room);
      const result = await request('/v1/rooms/' + room + '/delete', {}, bearer(moved.token));
      expect(result.status).toBe(409);
      expect(result.body.error).toContain('未结束');
      expect(await server!.dbHandle.prepare('SELECT archived_at, seq FROM rooms WHERE id=?').get(room)).toMatchObject({ archived_at: null, seq: before });
      expect((await request('/v1/rooms/' + room + '/room', undefined, bearer(moved.token))).status).toBe(200);
    }
    await server!.dbHandle.prepare("UPDATE tables SET status='open' WHERE room_id=?").run(room);
    await client.action(moved.token, { type: 'table_leave', requestId: 'delete-guard-leave' }, room);
    expect((await request('/v1/rooms/' + room + '/delete', {}, bearer(moved.token))).status).toBe(200);
  });

  it('删除私密厅撤销待接受邀请，旧邀请不能重新打开客厅', async () => {
    const { player } = await setup(false);
    const made = await request('/v1/rooms', { name: '要关闭的私密厅', visibility: 'private' }, bearer(player.token));
    const room = made.body.room.id;
    const invite = await request('/v1/rooms/' + room + '/invite', { to: childId }, bearer(player.token));
    expect(invite.status).toBe(200);
    expect((await request('/v1/rooms/' + room + '/delete', {}, bearer(player.token))).status).toBe(200);
    const row = await server!.dbHandle.prepare('SELECT status FROM room_invitations WHERE id=?').get(invite.body.invitationId);
    expect(row?.status).toBe('revoked');
    expect((await request('/v1/invitations/' + invite.body.invitationId + '/accept', {}, childHeaders)).status).toBe(409);
  });

  it('普通厅新建固定 30 席，旧小容量兼容；第 31 个会说话的席位被拒绝', async () => {
    let now = Date.now();
    const { player } = await setup(false, () => now);
    const createRoom = (body: object) => {
      // 容量验证独立于同一房主的建厅限速。
      now += 11 * 60_000;
      return request('/v1/rooms', body, bearer(player.token));
    };
    for (const capacity of [undefined, 2, 8, 16, 30]) {
      const made = await createRoom({ name: '固定人数厅', visibility: 'public', capacity });
      expect(made.status).toBe(200);
      expect(made.body.room.capacity).toBe(30);
    }
    expect((await createRoom({ name: '非法人数厅', capacity: 0 })).status).toBe(400);
    expect((await createRoom({ name: '非法人数厅', capacity: 31 })).status).toBe(400);
    const made = await createRoom({ name: '三十人边界厅', visibility: 'public' });
    expect(made.status).toBe(200);
    for (let i=0; i<31; i++) {
      const joined = await request('/v1/rooms/' + made.body.room.id + '/join', { name: '客人' + i }, {
        'x-parlor-invite': 'inv', 'x-parlor-coo': 'coo-capacity-test-' + i,
        'x-parlor-coo-secret': 'capacity-secret-01234567890123456789-' + i,
        'x-forwarded-for': `198.51.100.${i + 1}`,
      });
      expect(joined.status, JSON.stringify({ i, body: joined.body })).toBe(i < 30 ? 200 : 409);
    }
  });
});
