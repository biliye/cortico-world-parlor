import { toolForOperation } from '../helpers/tool-operations.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { PARLOR } from '../../src/definition.ts';
import { LocalHistory } from '../../src/local-history.ts';
import { ParlorClient, ParlorHttpError } from '../../src/client/client.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { pgServerStorage } from '../helpers/pg.ts';
import { FakeHost } from '../helpers/fake-host.ts';

let scratchDir: string;
let server: WorldServer;
let world: ReturnType<typeof PARLOR.create> | undefined;
let secrets: Record<string, string>;

async function openGateway(identityAuthority?: 'self') {
  scratchDir = mkdtempSync(join(tmpdir(), 'parlor-startup-fix-'));
  server = await WorldServer.create({
    ...(await pgServerStorage(':memory:')), port: 0, inviteCode: 'inv', allowGuestJoin: true, identityAuthority,
  });
  await server.listen();
  secrets = { PARLOR_INVITE_CODE: 'inv' };
}

afterEach(async () => {
  await world?.stop();
  world = undefined;
  await server?.close();
  vi.restoreAllMocks();
  rmSync(scratchDir, { recursive: true, force: true });
});

const context = () => {
  const base = fakeWorldContext(PARLOR, { scratchDir });
  base.cfg.serverUrl = server.url;
  base.cfg.identityUrl = server.url;
  base.cfg.inviteCode = 'inv';
  base.cfg.seatName = '小满';
  base.cfg.room = 'hall';
  return { ...base, secret: (name: string) => secrets[name] ?? '',
    storeSecret: (name: string, value: string) => { secrets[name] = value; } };
};

const start = async (ctx = context(), { legacyName = false } = {}) => {
  world = PARLOR.create(ctx);
  if (legacyName) {
    // 模拟已安装的旧 World 对原始配置应用的 UTF-16 截断。
    vi.spyOn(world as unknown as { baseSeatName(): string }, 'baseSeatName')
      .mockImplementation(() => ctx.cfg.seatName.slice(0, 24));
  }
  const host = new FakeHost();
  await world.start(host);
  return host;
};
const currentRoom = async () => (await world!.envPromptVars() as Record<string,string> | null)?.['parlor.room'];
const snapshot = async () => new ParlorClient(server.url).snapshot(secrets.PARLOR_SEAT_TOKEN, 0, 1, await currentRoom());

describe('非统一身份网关首次入座（#199）', () => {
  beforeEach(() => openGateway());

  it.each(['未送达', '已入座但回包丢失', '未送达且邀请码错误'])('%s', async scenario => {
    const ctx = context();
    const wrongInvite = scenario === '未送达且邀请码错误';
    if (wrongInvite) ctx.cfg.inviteCode = 'wrong';
    const actual = globalThis.fetch;
    const trace: string[] = [];
    const joins = vi.spyOn(ParlorClient.prototype, 'join');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/join') && trace.length === 0) {
        if (scenario === '已入座但回包丢失') {
          const response = await actual(url, init);
          expect(response.status).toBe(200);
          await response.body?.cancel();
        }
        trace.push('reset');
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      }
      const response = await actual(url, init);
      if (path.endsWith('/join') || path.endsWith('/location')) trace.push(`${path.split('/').at(-1)} ${response.status}`);
      return response;
    });
    const host = await start(ctx);
    const lamp = () => world!.webUi!().lamps![0];
    await vi.waitFor(() => expect(lamp().state).not.toBe('loading'), { timeout: 6000 });
    expect(joins).toHaveBeenCalledTimes(2);
    expect(joins.mock.calls[1][0]).toBe(ctx.cfg.inviteCode);
    expect(host.events.filter(event => event.type === 'parlor.started')).toHaveLength(wrongInvite ? 0 : 1);
    expect(await server.dbHandle.prepare('SELECT COUNT(*)::int AS n FROM room_seats').get()).toMatchObject({ n: wrongInvite ? 0 : 1 });
    if (wrongInvite) {
      expect(lamp()).toMatchObject({ state: 'error', hint: expect.stringContaining('邀请码不对') });
      expect(trace).toEqual(['reset', 'location 401', 'join 403']);
      return;
    }
    expect(lamp().state).toBe('online');
    if (scenario === '已入座但回包丢失') {
      expect(trace).toEqual(['reset', 'location 200', 'join 200']);
      expect(joins.mock.calls[1][1].resumeSeatId).toBe((await snapshot()).seat.id);
    } else {
      expect(trace).toEqual(['reset', 'location 401', 'join 200']);
      expect(joins.mock.calls[1][1]).toEqual(joins.mock.calls[0][1]);
    }
  }, 12_000);
});

describe('换服务器与启动时改名', () => {
  beforeEach(() => openGateway('self'));

  it('定位接口 404 不代表原厅不存在，保留原厅且不请求大厅入座', async () => {
    const owner = new ParlorClient(server.url, { cooId: 'coo-ffffffff', cooSecret: 'friend-secret-0123456789' });
    const { token } = await owner.join('inv', { name: '房主' }, 'hall');
    const { room } = await owner.createRoom({ name: '原厅', visibility: 'public' }, token);
    const file = join(context().dataDir, 'parlor-cursor.json');
    const cursor = JSON.stringify({ version: 3, server: server.url, current: room.id, rooms: { [room.id]: 42 } });
    writeFileSync(file, cursor);
    const actual = globalThis.fetch;
    const joins: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/join') && joins.push(path) === 1) {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      }
      if (path === '/v1/me/location') return Response.json({ error: '没有这个接口' }, { status: 404 });
      return actual(url, init);
    });
    const host = await start();
    await vi.waitFor(() => expect(world!.webUi!().lamps![0]).toMatchObject({
      state: 'error', hint: expect.stringContaining('定位失败'),
    }), { timeout: 6000 });
    expect(joins).toEqual([`/v1/rooms/${room.id}/join`]);
    expect(await currentRoom()).toBe(room.id);
    expect(host.events.some(e => e.type === 'parlor.started' || e.text.includes('原客厅不存在'))).toBe(false);
    await world!.stop();
    expect(readFileSync(file, 'utf8')).toBe(cursor);
  }, 15_000);

  it('旧席在改名退避期间到期，凭原身份重新入座且只启动一次', async () => {
    await start();
    const previous = await snapshot();
    await world!.stop();
    const ctx = context();
    ctx.cfg.seatName = '新显示名';
    const actual = globalThis.fetch;
    let released = -1;
    const statuses: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const rename = new URL(String(url)).pathname === '/v1/me/rename';
      if (rename && released === -1) {
        released = await server.releaseOfflineSeats(Date.now() + 7 * 3600_000);
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      }
      const response = await actual(url, init);
      if (rename) statuses.push(response.status);
      return response;
    });
    const enter = vi.spyOn(ParlorClient.prototype, 'join');
    const host = await start(ctx);
    await vi.waitFor(() => expect(world!.webUi!().lamps![0].state).toBe('online'), { timeout: 7000 });
    expect(released).toBe(1);
    expect(statuses).toEqual([401]);
    expect(enter).toHaveBeenCalledOnce();
    expect(enter.mock.calls[0][0]).toBe(ctx.cfg.inviteCode);
    const current = await snapshot();
    expect(current.seat.id).not.toBe(previous.seat.id);
    expect(current.seat.name).toBe(ctx.cfg.seatName);
    expect(host.events.filter(e => e.type === 'parlor.started')).toHaveLength(1);
    expect(await server.dbHandle.prepare('SELECT COUNT(*)::int AS n FROM room_seats WHERE released_at IS NULL').get()).toMatchObject({ n: 1 });
  }, 20_000);

  it('首个入座回包丢失时先查位置，再续用已落库的席位（#199）', async () => {
    const original = ParlorClient.prototype.join;
    let seatId = '';
    const joins = vi.spyOn(ParlorClient.prototype, 'join').mockImplementationOnce(async function (this: ParlorClient, ...args) {
      const result = await original.apply(this, args);
      seatId = result.seat.id;
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    });
    const host = await start();
    expect(host.events.some(e => e.type === 'parlor.started')).toBe(false);
    await vi.waitFor(() => expect(host.events.filter(e => e.type === 'parlor.started')).toHaveLength(1), { timeout: 6000 });
    expect(joins).toHaveBeenCalledTimes(2);
    expect(joins.mock.calls[1][1].resumeSeatId).toBe(seatId);
    expect((await snapshot()).seat.id).toBe(seatId);
    expect(await server.dbHandle.prepare('SELECT COUNT(*)::int AS n FROM room_seats').get()).toMatchObject({ n: 1 });
  }, 12_000);

  it.each([false, true])('失效的当前厅回配置默认厅并写回，残留令牌=%s', async staleToken => {
    secrets.PARLOR_CURRENT_ROOM = 'r-missing';
    if (staleToken) secrets.PARLOR_SEAT_TOKEN = 'stale-seat-token';
    const host = await start();
    expect(await currentRoom()).toBe('hall');
    expect((await snapshot()).seat.name).toBe('小满');
    expect(host.events.some(e => e.type === 'parlor.link' && e.text.includes('原客厅不存在，已回到大厅'))).toBe(true);
  });

  it('配置默认厅也无效时诚实失败，不悄悄换到别处', async () => {
    const ctx = context();
    ctx.cfg.room = 'r-also-missing';
    secrets.PARLOR_CURRENT_ROOM = 'r-missing';
    await expect(start(ctx)).rejects.toThrow('目标客厅不存在');
    expect(secrets.PARLOR_CURRENT_ROOM).toBe('r-missing');
  });

  it.each([
    [400, '客厅已经归档，不能再进'],
    [403, '客厅已经归档，不能再进'],
    [409, '这个客厅已经归档'],
  ])('归档的当前厅回大厅（HTTP %s）', async (status, message) => {
    secrets.PARLOR_CURRENT_ROOM = 'r-archived';
    const joinRequest = vi.spyOn(ParlorClient.prototype, 'join').mockRejectedValueOnce(new ParlorHttpError(status, message));
    const host = await start();
    expect(await currentRoom()).toBe('hall');
    expect(joinRequest.mock.calls.map(([, , room]) => room)).toEqual(['r-archived', 'hall']);
    expect(host.events.some(event => event.type === 'parlor.link' && event.text.includes('原客厅已归档，已回到大厅'))).toBe(true);
  });

  it('404 回配置中的普通客厅，权限拒绝与错误邀请码不触发兜底', async () => {
    await start();
    const client = new ParlorClient(server.url);
    const { room } = await client.createRoom({ name: '配置厅', visibility: 'public' }, secrets.PARLOR_SEAT_TOKEN);
    await world!.stop();
    secrets.PARLOR_CURRENT_ROOM = 'r-missing';
    delete secrets.PARLOR_SEAT_TOKEN;
    // 让同一身份回目标厅，不遗留大厅席位。
    const identity = JSON.parse(readFileSync(join(context().dataDir, 'parlor-identity.json'), 'utf8'));
    const active = await server.dbHandle.prepare('SELECT id FROM room_seats WHERE coo_id = ? AND released_at IS NULL').get(identity.cooId) as { id: string };
    await server.dbHandle.prepare('UPDATE room_seats SET released_at = ? WHERE id = ?').run(Date.now(), active.id);
    const joinRequest = vi.spyOn(ParlorClient.prototype, 'join').mockRejectedValueOnce(new ParlorHttpError(404, '目标客厅不存在'));
    const ctx = context(); ctx.cfg.room = room.id;
    await start(ctx);
    expect(await currentRoom()).toBe(room.id);
    expect(joinRequest).toHaveBeenCalledTimes(2);
    await world!.stop();
    secrets.PARLOR_CURRENT_ROOM = 'r-missing'; delete secrets.PARLOR_SEAT_TOKEN;
    joinRequest.mockClear().mockRejectedValueOnce(new ParlorHttpError(403, '邀请码不对'));
    await expect(start(ctx)).rejects.toThrow('邀请码不对');
    expect(joinRequest).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('离线期间原厅转私密，按准入恢复原席或回大厅（保留访客=%s）', async keep => {
    const ctx = context();
    await start(ctx);
    const owner = new ParlorClient(server.url, { cooId: 'coo-ffffffff', cooSecret: 'friend-secret-0123456789' });
    const { token } = await owner.join('inv', { name: '房主' }, 'hall');
    const { room } = await owner.createRoom({ name: '串门厅', visibility: 'public' }, token);
    const visit = () => toolForOperation(world!, 'parlor_room_visit').handler({ room: room.id }, {} as ToolCallContext);
    await visit();
    expect(await currentRoom()).toBe(room.id);
    await toolForOperation(world!, 'parlor_say').handler({ text: '转私密前的消息' }, {} as ToolCallContext);
    const before = await snapshot();
    const identityFile = join(ctx.dataDir, 'parlor-identity.json');
    const identity = JSON.parse(readFileSync(identityFile, 'utf8'));
    await world!.stop();
    await owner.setRoomVisibility(room.id, 'private', keep ? [identity.cooId] : [], token);

    const savedRoom = () => JSON.parse(readFileSync(join(ctx.dataDir, 'parlor-cursor.json'), 'utf8')).current;
    expect(savedRoom()).toBe(room.id);
    const joins = vi.spyOn(ParlorClient.prototype, 'join');
    const host = await start(ctx);
    // stop() 也会写游标，启动返回时就要确认回退位置已经落盘。
    expect(savedRoom()).toBe(keep ? room.id : 'hall');
    if (keep) {
      expect(await currentRoom()).toBe(room.id);
      expect((await snapshot()).seat.id).toBe(before.seat.id);
      return;
    }
    expect(joins.mock.calls.map(call => call[2])).toEqual([room.id, 'hall']);
    expect(await currentRoom()).toBe('hall');
    expect(host.events.some(e => e.type === 'parlor.link' && e.text.includes('私密') && e.text.includes('已回到大厅'))).toBe(true);
    expect(JSON.parse(readFileSync(identityFile, 'utf8'))).toMatchObject(identity);
    const history = new LocalHistory(ctx.dataDir, server.url, identity.cooId);
    try {
      expect(history.query({ room: room.id }).messages.some(m => m.text === '转私密前的消息')).toBe(true);
    } finally { history.close(); }
    await world!.stop();
    // 令牌无法掩盖错误的落盘位置。
    delete secrets.PARLOR_SEAT_TOKEN;
    joins.mockClear();
    await start(ctx);
    expect(joins.mock.calls.map(call => call[2])).toEqual(['hall']);
    expect(await visit()).toMatchObject({ failed: true, text: expect.stringContaining('私密客厅') });
    expect(await currentRoom()).toBe('hall');
  });

  it('显式指定私密厅时保留拒绝原因，不改去大厅', async () => {
    const ctx = context();
    ctx.cfg.room = 'r-private';
    const joins = vi.spyOn(ParlorClient.prototype, 'join')
      .mockRejectedValueOnce(new ParlorHttpError(403, '这是私密客厅：要房主邀请并接受之后才能进'));
    await expect(start(ctx)).rejects.toThrow('这是私密客厅');
    expect(joins.mock.calls.map(call => call[2])).toEqual([ctx.cfg.room]);
  });

  it('自动恢复时其他 403 不回大厅', async () => {
    secrets.PARLOR_CURRENT_ROOM = 'r-old';
    const error = new ParlorHttpError(403, '这是私密客厅：只有房主能邀请人');
    const joins = vi.spyOn(ParlorClient.prototype, 'join').mockRejectedValueOnce(error);
    await expect(start()).rejects.toBe(error);
    expect(joins).toHaveBeenCalledTimes(1);
  });

  it('正常串门后重启仍回原厅并保留席位', async () => {
    await start();
    const client = new ParlorClient(server.url);
    const { room } = await client.createRoom({ name: '串门厅', visibility: 'public' }, secrets.PARLOR_SEAT_TOKEN);
    const tool = toolForOperation(world!, 'parlor_room_visit')!;
    await tool.handler({ room: room.id }, {} as ToolCallContext);
    const before = await snapshot();
    await world!.stop();
    const ctx = context();
    ctx.cfg.identityUrl = server.url;
    await start(ctx);
    expect(await currentRoom()).toBe(room.id);
    expect((await snapshot()).seat.id).toBe(before.seat.id);
  });

  it.each(['new-gateway', 'old-400', 'old-concurrent-409', 'mistaken-archive-id'])('凭身份找回原厅和席位（%s）', async (scenario) => {
    const ctx = context();
    await start(ctx);
    const client = new ParlorClient(server.url);
    const { room } = await client.createRoom({ name: '原来的厅', visibility: 'public' }, secrets.PARLOR_SEAT_TOKEN);
    const tool = toolForOperation(world!, 'parlor_room_visit')!;
    await tool.handler({ room: room.id }, {} as ToolCallContext);
    const before = await snapshot();
    const beforeToken = secrets.PARLOR_SEAT_TOKEN;
    await world!.stop();
    // 来自另一台网关的游标与旧厅不能决定本次的落点。
    writeFileSync(join(ctx.dataDir, 'parlor-cursor.json'), JSON.stringify({ server: 'http://127.0.0.1:8790', current: 'foreign' }));
    secrets.PARLOR_CURRENT_ROOM = 'foreign';
    if (scenario === 'new-gateway') delete secrets.PARLOR_SEAT_TOKEN;
    else secrets.PARLOR_SEAT_TOKEN = 'invalid-seat-token';
    if (scenario === 'mistaken-archive-id') ctx.cfg.room = '08302eb2d95de0f989b59243';
    if (scenario === 'old-400' || scenario === 'old-concurrent-409') {
      const status = scenario === 'old-400' ? 400 : 409;
      const error = scenario === 'old-400' ? '你已经在另一个客厅里；先离开或换房'
        : `这个 Coo 已经在 ${room.id}/${before.seat.id} 坐着，先释放席位`;
      const fetchActual = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => String(input).endsWith('/v1/rooms/hall/join')
        ? Promise.resolve(Response.json({ error }, { status }))
        : fetchActual(input, init));
    }
    const joined = vi.spyOn(ParlorClient.prototype, 'join');
    const location = vi.spyOn(ParlorClient.prototype, 'location');
    const host = await start(ctx);
    expect(await currentRoom()).toBe(room.id);
    expect(await snapshot()).toMatchObject({ seat: { id: before.seat.id, name: before.seat.name } });
    expect(secrets.PARLOR_SEAT_TOKEN).not.toBe(beforeToken);
    // 必须凭身份定位，不能带上失效的席位令牌。请求与本轮入座一起取消。
    expect(location.mock.calls.at(-1)).toEqual([undefined, expect.any(AbortSignal)]);
    expect(location.mock.calls.at(-1)?.[1]).toBe(joined.mock.calls.at(-1)?.[3]);
    expect(joined.mock.calls.map(([, request, target]) => [target, request.resumeSeatId]))
      .toEqual([[ctx.cfg.room, undefined], [room.id, before.seat.id]]);
    expect(host.events.some(event => event.type === 'parlor.link' && event.text.includes(room.id))).toBe(true);
  });

  it('恢复专用请求不会为已离席的身份创建新席位', async () => {
    await start();
    const current = await snapshot();
    await world!.stop();
    const identity = JSON.parse(readFileSync(join(context().dataDir, 'parlor-identity.json'), 'utf8'));
    const client = new ParlorClient(server.url, identity);
    await client.initializeIdentity(server.url, 'inv', current.seat.name);
    await expect(client.join('inv', { name: current.seat.name, resumeSeatId: 'another-seat' }, 'hall'))
      .rejects.toMatchObject({ status: 409 });
    const leave = await fetch(server.url + '/v1/me/leave', {
      method: 'POST', headers: { authorization: 'Bearer ' + secrets.PARLOR_SEAT_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ seatId: current.seat.id }),
    });
    expect(await leave.json()).toEqual({ ok: true, left: true });
    await expect(client.join('inv', { name: current.seat.name, resumeSeatId: current.seat.id }, 'hall'))
      .rejects.toMatchObject({ status: 404 });
    expect(await client.location()).toEqual({ room: null, seat: null });
  });

  it.each([false, true])('改席名后启动原席位立即改名，不换席位，令牌丢失=%s', async lostToken => {
    await start();
    const before = await snapshot();
    await world!.stop();
    if (lostToken) delete secrets.PARLOR_SEAT_TOKEN;
    const rename = vi.spyOn(ParlorClient.prototype, 'rename');
    const ctx = context();
    ctx.cfg.seatName = '  换名后   的小满  ';
    await start(ctx);
    const after = await snapshot();
    expect(after.seat.id).toBe(before.seat.id);
    expect(after.seat.name).toBe('换名后 的小满');
    expect(rename).toHaveBeenCalledTimes(1);
    await world!.stop();
    await start(ctx);
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['👩‍💻', '👩‍💻'],
    ['a'.repeat(23) + '👩‍💻', 'a'.repeat(23)],
    // 英格兰旗的地区标签是完整 emoji 的一部分。
    ['旗帜🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', '旗帜🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'],
  ])('昵称 %s 在丢失令牌后仍找回原席位', async (name, expected) => {
    const ctx = context();
    ctx.cfg.seatName = name;
    await start(ctx);
    const { seat } = await snapshot();
    expect(seat.name).toBe(expected);
    await world!.stop();
    delete secrets.PARLOR_SEAT_TOKEN;
    await start(ctx);
    expect((await snapshot()).seat).toMatchObject({ id: seat.id, name: expected });
  });

  it.each([21, 23])('旧 World 截断 emoji 后，重连仍可找回原席位（前缀 %s 字）', async length => {
    const ctx = context();
    const prefix = 'a'.repeat(length);
    ctx.cfg.seatName = prefix + '👩‍💻';
    await start(ctx);
    const { seat } = await snapshot();
    await world!.stop();
    delete secrets.PARLOR_SEAT_TOKEN;
    await start(ctx, { legacyName: true });
    expect((await snapshot()).seat).toMatchObject({ id: seat.id, name: prefix });
  });

  it.each([false, true])('规范化后超长的昵称可以入座并续用原席位（旧 World=%s）', async legacyName => {
    const ctx = context();
    const prefix = 'abcdefghijklmnopqrstuvw';
    ctx.cfg.seatName = prefix + 'Ⅷ';
    const rename = vi.spyOn(ParlorClient.prototype, 'rename');
    await start(ctx, { legacyName });
    const { seat } = await snapshot();
    expect(seat.name).toBe(prefix + 'V');
    await world!.stop();

    await start(ctx, { legacyName });
    expect((await snapshot()).seat).toMatchObject({ id: seat.id, name: seat.name });
    if (legacyName) {
      expect(rename.mock.calls.map(([, name]) => name)).toEqual([ctx.cfg.seatName, ctx.cfg.seatName]);
    } else {
      expect(rename).not.toHaveBeenCalled();
    }
  });

  it('组合旗帜之外的单独标签字符仍不接受', async () => {
    const ctx = context();
    ctx.cfg.seatName = '小满\u{E0067}';
    await expect(start(ctx)).rejects.toThrow('身份服务 HTTP 400');
  });

  it('旧服务器缺少改名入口时继续连接并给出处置说明', async () => {
    await start();
    await world!.stop();
    vi.spyOn(ParlorClient.prototype, 'rename').mockRejectedValue(new ParlorHttpError(404, '没有这个接口'));
    const ctx = context(); ctx.cfg.seatName = '新名字';
    const host = await start(ctx);
    expect(host.events.some(e => e.type === 'parlor.link' && e.text.includes('请升级服务器'))).toBe(true);
    expect((await snapshot()).seat.name).toBe('小满');
  });

  it('续用有效令牌时改名不重新向身份服务取通行证', async () => {
    await start();
    await world!.stop();
    // 补档本来就需要身份通行证；这里隔离它，只检验续席与改名本身。
    vi.spyOn(ParlorClient.prototype, 'historySync').mockResolvedValue({ events: [], more: false });
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input).includes('/v1/identity/')) throw new Error('身份服务已离线');
      return originalFetch(input, init);
    });
    const ctx = context(); ctx.cfg.seatName = '离线时改名';
    await start(ctx);
    expect((await snapshot()).seat.name).toBe('离线时改名');
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes('/v1/identity/'))).toBe(false);
  });

  it('身份服务不一致时说明绝对路径、删除步骤与原身份无法自动恢复', async () => {
    const ctx = context();
    const file = join(ctx.dataDir, 'parlor-identity.json');
    const identity = { cooId: 'coo-mismatch01', cooSecret: 'identity-secret-012345678901', authority: 'https://old.example' };
    writeFileSync(file, JSON.stringify(identity));
    await expect(start(ctx)).rejects.toThrow(file);
    await expect(start(ctx)).rejects.toThrow('删除本机身份文件');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(identity);
  });

  it('改名接口只接受有效席位令牌，拒绝空名与超长名字', async () => {
    await start();
    const before = await snapshot();
    const post = (token: string, name: string) => fetch(`${server.url}/v1/me/rename`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, cooId: 'someone-else', seatId: 'someone-else' }),
    });
    expect((await post('forged', '冒名')).status).toBe(401);
    expect((await post(secrets.PARLOR_SEAT_TOKEN, ' ')).status).toBe(400);
    expect((await post(secrets.PARLOR_SEAT_TOKEN, '长'.repeat(25))).status).toBe(400);
    expect((await post(secrets.PARLOR_SEAT_TOKEN, '自己改名')).status).toBe(200);
    expect((await snapshot()).seat).toMatchObject({ id: before.seat.id, name: '自己改名' });
  });

  it.each(['ddz', 'werewolf'])('%s 家长局中改名后，HTTP 快照和增量牌桌即时跟随，允许与别人同名', async game => {
    await start();
    const play = await fetch(`${server.url}/v1/parent/play`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: secrets.PARLOR_OWNER_TOKEN, room: 'lobby' }),
    });
    expect(play.status).toBe(200);
    const cookie = play.headers.get('set-cookie')!.split(';')[0];
    const parent = await play.json() as { token: string; seat: { id: string; name: string } };
    const client = new ParlorClient(server.url);
    await client.action(parent.token, { type: 'table_open', game, requestId: 'open' }, 'lobby');
    for (let i = 0; i < (game === 'ddz' ? 2 : 8); i++) {
      const friend = new ParlorClient(server.url, { cooId: `coo-renamer${i}`, cooSecret: `rename-secret-${i}-0123456789` });
      await friend.initializeIdentity(server.url, '', `同行${i}`);
      const joined = await friend.join('inv', { name: `同行${i}` }, 'lobby');
      await friend.action(joined.token, { type: 'table_join', requestId: `join-${i}` }, 'lobby');
    }
    await client.action(parent.token, { type: 'table_start', requestId: 'start' }, 'lobby');
    const before = await client.snapshot(parent.token, 0, 1, 'lobby');
    const renamed = await fetch(`${server.url}/v1/parent/rename`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: '同行0' }),
    });
    expect(renamed.status).toBe(200);
    const after = await client.snapshot(parent.token, 0, 1, 'lobby');
    const named = (view: unknown) => (view as { seats: Array<{ id: string; name: string }> }).seats.find(s => s.id === parent.seat.id)?.name;
    expect(named(after.table)).toBe('同行0');
    expect(named(after.tables![0])).toBe('同行0');
    const slice = await fetch(`${server.url}/v1/rooms/lobby/table`, { headers: { authorization: `Bearer ${parent.token}` } });
    const sliced = await slice.json() as { table: unknown; tables: unknown[] };
    expect(named(sliced.table)).toBe('同行0');
    expect(named(sliced.tables[0])).toBe('同行0');
    expect(after.table?.revision).toBe(before.table?.revision);
    expect(after.tablePrivate?.hand).toEqual(before.tablePrivate?.hand);
  });
});
