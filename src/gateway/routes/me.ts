import { personalHistory } from '../db/personal-account.ts';
import { historySyncEvent } from '../../protocol/history-sync.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { serverClock } from '../../protocol/clock.ts';
import { messageOf } from '../../protocol/error-message.ts';
import { withTransaction } from '../db/db.ts';
import { cooSeatName, customSeatName, MAX_DISPLAY_NAME } from '../../protocol/display-name.ts';
import { LedgerDb } from '../db/ledger-db.ts';
import { MailDb } from '../db/mail-db.ts';
import { registeredHandle } from '../http/global-identity.ts';
import { bearer, HttpError, json, readJson } from '../http/http.ts';
import { activeSeatForCoo, getRoom, hashSeatToken, renameSeat, seatByTokenHash } from '../db/room-seat-db.ts';
import { lockCooRows } from '../storage/locks.ts';
import { ownedRooms, pendingInvitationsForCoo } from '../db/room-access-db.ts';
import { historyQuery, seatOfRow, roomDirectory } from '../server-support.ts';
import type { WorldServerContext } from '../world-server.ts';

export async function mailPage(this: WorldServerContext, cooId: string, query: URLSearchParams, room?: string) {
  const mail = new MailDb(this.db, { now: this.now });
  const limit = Number(query.get('limit') ?? 10) || 10;
  if (query.get('recent') === '1') {
    const unread = await mail.unreadCount(cooId, room);
    return {
      unread,
      remaining: unread,
      items: await mail.recent(cooId, room, Math.min(50, limit)),
      marked: false,
    };
  }
  return mail.list(cooId, room, limit, query.get('peek') !== '1', query.get('newest') === '1');
}

export async function serveMeRoute(
  req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: WorldServerContext,
): Promise<boolean> {
  if ((method === 'GET' && url.pathname === '/v1/me/archive/poll')
      || (method === 'POST' && url.pathname === '/v1/me/archive/reply')) {
    res.setHeader('cache-control', 'private, no-store');
    // Never accept a seat token as the archive device's identity.
    const child = await ctx.identify(req);
    if (!child || (await ctx.coo.byCooId(child))?.status !== 'active') throw new HttpError(403, '请用已绑定的 Coo 身份连接');
    if (ctx.closing) { json(res, 503, { error: '会馆正在关闭' }); return true; }
    if (method === 'GET') ctx.archiveRelay.poll(child, res);
    else {
      await ctx.archiveRelay.reply(child, req);
      json(res, 200, { ok: true });
    }
    return true;
  }

  if (method === 'POST' && url.pathname === '/v1/me/rename') {
    const token = bearer(req);
    const seat = token ? await seatByTokenHash(ctx.db, hashSeatToken(token)) : undefined;
    if (!seat || seat.releasedAt !== null) throw new HttpError(401, '席位令牌无效或已经离开');
    const body = await readJson(req);
    const name = seat.kind === 'pet' ? cooSeatName(body.name) : customSeatName(body.name);
    if (!name) throw new HttpError(400, '名字不能为空');
    if (name.length > MAX_DISPLAY_NAME) throw new HttpError(400, `名字最多 ${MAX_DISPLAY_NAME} 个字`);
    await withTransaction(ctx.db, async () => {
      await lockCooRows(ctx.db, [seat.cooId]);
      await renameSeat(ctx.db, seat.roomId, seat.id, name);
      await ctx.coo.renameCooDisplay(seat.cooId, name);
    });
    json(res, 200, { name });
    return true;
  }

  if (method === 'POST' && url.pathname === '/v1/me/owner-key/verify') {
    // 只回答「这把钥匙还能不能用」，不开家长会话、不写库；扩展启动自检走这里，
    // 免得每次启动都在家长会话表里留一行，也免得占用家长实际登录的试错额度。
    const body = await readJson(req);
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    ctx.checkOwnerKeyVerifyRate(req);
    if (!key || !(await ctx.coo.verifyOwnerKey(key))) {
      throw new HttpError(401, '这个家长链接不对，或已经失效了');
    }
    json(res, 200, { ok: true });
    return true;
  }

  if (method === 'POST' && url.pathname === '/v1/me/owner-key/rotate') {
    const cooId = await ctx.cooAuth(req, '', false);
    let account = await ctx.coo.byCooId(cooId);
    if (!account) {
      // 迁移过来的老 Coo 可能还没有 accounts 行：第一次要 key 时建一个。
      const ensured = await ctx.ensureAccount(req, cooId);
      account = ensured.account;
      if (ensured.ownerKey) {
        json(res, 200, { ownerKey: ensured.ownerKey });
        return true;
      }
    }
    const key = await ctx.coo.rotateOwnerKey(cooId);
    if (!key) throw new HttpError(409, '轮换失败；稍后再试');
    await ctx.coo.revokeAllSessions(account.id);
    await ctx.webPlayers.expireAccountSessions(account.id, true);
    ctx.pokeClock();
    json(res, 200, { ownerKey: key });
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/me') {
    const cooId = await ctx.cooAuth(req);
    const seat = await activeSeatForCoo(ctx.db, cooId);
    json(res, 200, {
      cooId,
      seat: seat ? {
        room: seat.roomId, id: seat.id, name: seat.name, kind: seat.kind, tier: seat.tier,
        handle: await registeredHandle(ctx.db, seat.cooId),
      } : null,
      rooms: await roomDirectory(ctx.db, cooId),
    });
    return true;
  }

  // 身份级读取：被移出客厅、大厅满员时，自己的信箱/账本/历史还看得到。
  if (method === 'GET' && url.pathname === '/v1/me/message-history') {
    res.setHeader('cache-control', 'private, no-store');
    const cooId = await ctx.cooOrSeat(req);
    const after = Number(url.searchParams.get('stableAfter') ?? url.searchParams.get('after') ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, '历史游标须为非负整数');
    // 包括已读来信与本人发出的私聊，补档不改变任意一方的已读状态。
    json(res, 200, {
      ...await ctx.mailHistory.historyAfter(cooId, after),
      seats: await ctx.db.prepare('SELECT id,room_id AS room FROM room_seats WHERE coo_id=?').all(cooId),
      stableCursor: true,
    });
    return true;
  }

  if (method === 'POST' && url.pathname === '/v1/mail/read-all') {
    const cooId = await ctx.cooOrSeat(req);
    json(res, 200, await new MailDb(ctx.db, { now: ctx.now }).markAllRead(cooId));
    return true;
  }

  if (method === 'GET' && (url.pathname === '/v1/me/mail'
    || (url.pathname === '/v1/mail' && url.searchParams.get('all') !== '0'))) {
    const cooId = await ctx.cooOrSeat(req);
    const room = url.pathname === '/v1/me/mail' ? url.searchParams.get('room') || undefined : undefined;
    json(res, 200, await ctx.mailPage(cooId, url.searchParams, room));
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/me/location') {
    const cooId = await ctx.cooOrSeat(req);
    const current = await activeSeatForCoo(ctx.db, cooId);
    res.setHeader('cache-control', 'private, no-store');
    json(res, 200, { room: current?.roomId ?? null, seat: current ? await seatOfRow(ctx.db, current.roomId, current) : null });
    return true;
  }
  if (method === 'POST' && url.pathname === '/v1/me/leave') {
    const cooId = await ctx.cooOrSeat(req);
    json(res, 200, await ctx.leaveOwnSeat(cooId, await readJson(req)));
    return true;
  }
  if (method === 'GET' && url.pathname === '/v1/me/history') {
    const cooId = await ctx.cooOrSeat(req);
    try {
      json(res, 200, await personalHistory(ctx.db, cooId, historyQuery(url.searchParams)));
    } catch (error) { throw new HttpError(400, messageOf(error)); }
    return true;
  }
  if (method === 'GET' && url.pathname === '/v1/me/ledger') {
    const cooId = await ctx.cooOrSeat(req);
    json(res, 200, { ledger: await new LedgerDb(ctx.db, { now: ctx.now }).summaryFor(cooId) });
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/me/history-sync') {
    const cooId = await ctx.cooOrSeat(req);
    const room = url.searchParams.get('room') ?? '';
    if (!room || !(await getRoom(ctx.db, room))) throw new HttpError(404, '客厅不存在');
    const after = Number(url.searchParams.get('after') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 200);
    if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, '历史游标须为非负整数');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, '补档每页须为 1–200 条');
    const page = await (await ctx.host(room)).archive(cooId, after, limit);
    json(res, 200, { events: page.events.map(historySyncEvent), more: page.more }, req);
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/me/replay') {
    const cooId = await ctx.cooOrSeat(req);
    const room = url.searchParams.get('room') ?? '';
    if (!room || !(await getRoom(ctx.db, room))) throw new HttpError(404, '客厅不存在');
    const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
    const before = Number(url.searchParams.get('before') ?? 0) || undefined;
    const host = await ctx.host(room);
    const page = await host.replay(cooId, { limit, ...(before ? { before } : {}) });
    json(res, 200, {
      room,
      latest: await host.latest(),
      now: ctx.now(),
      at: serverClock(ctx.now()),
      retentionDays: 7,
      events: page.events.map((event) => ({
        seq: event.seq,
        ts: event.ts,
        at: serverClock(event.ts),
        type: event.type,
        from: event.from,
        text: event.text,
        ...(event.data ? { data: event.data } : {}),
      })),
      older: page.older,
    }, req);
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/me/rooms') {
    res.setHeader('cache-control', 'private, no-store');
    const owner = await ctx.cooOrSeat(req);
    json(res, 200, { rooms: await ownedRooms(ctx.db, owner, ctx.defaultRoomId) });
    return true;
  }

  if (url.pathname === '/v1/me/invitations' && method === 'GET') {
    const cooId = await ctx.cooOrSeat(req);
    json(res, 200, { invitations: await pendingInvitationsForCoo(ctx.db, cooId, ctx.now()) });
    return true;
  }
  return false;
}
