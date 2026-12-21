import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ParentAccount } from '../db/coo-account-db.ts';
import { withTransaction } from '../db/db.ts';
import { customSeatName, MAX_DISPLAY_NAME, normalizeDisplayName, truncateDisplayName } from '../../protocol/display-name.ts';
import { MailDb } from '../db/mail-db.ts';
import { GAME_LIST, gameById } from '../games/registry.ts';
import { parseHandleQuery } from '../../protocol/handles.ts';
import { registeredHandles } from '../http/global-identity.ts';
import { HostError } from '../hosts/room-host.ts';
import { bearer, headerValue, HttpError, json, readJson } from '../http/http.ts';
import { activeSeatForCoo, activeSeats, getRoom, resolveRoom, type RoomRow } from '../db/room-seat-db.ts';
import { createRoomInvitationTx, hasRoomAccess, isRoomOwner } from '../db/room-access-db.ts';
import { serveLegacyOwnerRoute } from './gateway-parent.ts';
import { seatOfRow, roomDirectory } from '../server-support.ts';
import type { WorldServerContext } from '../world-server.ts';

/**
 * 邀请/授权要送给谁：活跃席位（Coo id 或席位名）优先；找不到再按家长固定的
 * 下场身份找（人不在座也能邀请）。人类只认有家长账户的；没下过场的家长没有
 * 能收信的身份。
 */
export async function resolveInviteTarget(this: WorldServerContext, to: string): Promise<{ cooId: string; name: string; roomId: string | null; kind: string }> {
  const handle = parseHandleQuery(to);
  const key = handle !== null ? await this.dm.cooByHandle(handle) : to;
  const rows = await this.db.prepare(
    `SELECT room_id, id, coo_id, name, kind FROM room_seats
      WHERE released_at IS NULL AND (coo_id = ? OR lower(name) = lower(?))`,
  ).all(key, key) as { room_id: string; id: string; coo_id: string; name: string; kind: string }[];
  const row = rows.find((entry) => entry.coo_id === key)
    ?? rows.find((entry) => entry.name.toLowerCase() === key.toLowerCase());
  if (handle === null && !rows.some((entry) => entry.coo_id === key) && rows.length > 1) {
    throw new HttpError(409, '有多个同名的人，请用 #短号');
  }
  let target: { cooId: string; name: string; roomId: string | null; kind: string };
  if (row) {
    target = { cooId: row.coo_id, name: row.name, roomId: row.room_id, kind: row.kind };
  } else {
    // 没在座的 Coo：按身份 id 找（房主管理页里列出的就是 cooId）。
    const coo = await this.db.prepare('SELECT id, kind, display_name FROM coos WHERE id = ?').get(key) as
      { id: string; kind: string; display_name: string } | undefined;
    if (coo) {
      return {
        cooId: coo.id,
        name: coo.display_name || coo.id,
        roomId: null,
        kind: coo.kind === 'human' ? 'human' : 'pet',
      };
    }
    const parents = await this.coo.findParentsByName(key);
    const ready = parents.filter(
      (entry): entry is { accountId: string; cooId: string; name: string } => entry.cooId !== null,
    );
    if (ready.length > 1) {
      throw new HttpError(409, `有 ${ready.length} 位家长叫「${to}」；换一个能分清的名字`);
    }
    const parent = ready[0];
    if (!parent) {
      if (parents.length) {
        throw new HttpError(409, `「${to}」还没下场玩过，没有能收信的身份；先让他点「下场玩」进来一次`);
      }
      throw new HttpError(404, `没有找到「${to}」这个席位或家长`);
    }
    target = { cooId: parent.cooId, name: parent.name, roomId: null, kind: 'human' };
  }
  if (target.kind === 'human' && !await this.coo.isPlayerCoo(target.cooId)) {
    throw new HttpError(403, `「${target.name}」没有家长账户；这个邀请只对家长开放`);
  }
  return target;
}

export async function enterPlayerRoom(this: WorldServerContext, target: RoomRow, player: { cooId: string; name: string }, allowHallFallback: boolean) {
  const enter = async (room: RoomRow) => {
    const { cooId, name } = player;
    await this.assertRoomEntry(room.id, cooId);
    const current = await activeSeatForCoo(this.db, cooId);
    if (!current) {
      return { room, ...await (await this.host(room.id)).join(cooId, { name, kind: 'human', tier: 'off' }) };
    }
    if (current.roomId === room.id) {
      return { room, ...await (await this.host(room.id)).reissueSeatToken(cooId) };
    }
    return { room, ...await (await this.host(current.roomId)).switchTo(cooId, room.id, { name }) };
  };
  try {
    return await enter(target);
  } catch (error) {
    if (!allowHallFallback || target.kind !== 'room' || !(error instanceof HostError) || error.code !== 'full') throw error;
    return enter(await this.ensureHall());
  }
}

/** 家长玩家的固定 human 身份；每次下场换一枚新 secret（库里只存哈希）。 */
export async function ensurePlayerCoo(this: WorldServerContext, account: ParentAccount, trustedName = ''): Promise<{ cooId: string; secret: string; name: string }> {
  return withTransaction(this.db, async () => {
    await this.db.prepare('SELECT id FROM accounts WHERE id=? FOR UPDATE').get(account.id);
    const secret = randomBytes(32).toString('base64url');
    const existing = await this.coo.playerCooOf(account.id);
    if (existing) {
      const name = await this.coo.cooDisplayName(existing) || await this.defaultPlayerName(account);
      await this.coo.rotateSecret(existing, secret);
      return { cooId: existing, secret, name: truncateDisplayName(normalizeDisplayName(name), MAX_DISPLAY_NAME) };
    }
    const name = truncateDisplayName(normalizeDisplayName(trustedName) || await this.defaultPlayerName(account), MAX_DISPLAY_NAME);
    const cooId = randomUUID();
    const created = await this.coo.registerCoo(cooId, secret, 'human', name);
    if (created !== 'ok') throw new HttpError(500, '建不了家长的游戏身份');
    await this.coo.bindPlayerCoo(account.id, cooId);
    return { cooId, secret, name };
  });
}

/** 家长玩家的默认名「<孩子名>家的家长」；孩子不在座就退回孩子的显示名，最后退回「家长」。 */
export async function defaultPlayerName(this: WorldServerContext, account: ParentAccount): Promise<string> {
  const seat = await activeSeatForCoo(this.db, account.cooId);
  const suffix = '家的家长';
  const child = normalizeDisplayName(seat?.name || await this.coo.cooDisplayName(account.cooId));
  const short = truncateDisplayName(child, MAX_DISPLAY_NAME - suffix.length);
  return short ? short + suffix : '家长';
}

/** 定向邀请限频：一小时最多 20 次，防止拿邀请刷别人的提醒。 */
export function checkInviteRate(this: WorldServerContext, cooId: string): void {
  if (!this.inviteTimes.take(cooId, this.now())) throw new HttpError(429, '一小时内最多邀请 20 次，过一会儿再来');
}

export async function serveHallRoute(
  req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: WorldServerContext,
  webSeat: boolean, guestRoom?: string | null,
): Promise<boolean> {
  if (method === 'POST' && url.pathname === '/v1/table-entry') {
    const body = await readJson(req);
    const result = await ctx.tableDiscovery.enter(bearer(req), {
      requestId: typeof body.requestId === 'string' ? body.requestId : '',
      ...(typeof body.game === 'string' ? { game: body.game } : {}),
      ...(typeof body.room === 'string' ? { room: body.room } : {}),
      ...(typeof body.table === 'string' ? { table: body.table } : {}),
    }, headerValue(req, 'x-parlor-client').trim() || undefined, {
      preserveToken: webSeat,
      ...(guestRoom ? { room: guestRoom } : {}),
    });
    ctx.pokeClock();
    json(res, 200, result);
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/hall/ratings') {
    const cooId = await ctx.cooOrSeat(req);
    res.setHeader('Cache-Control', 'private, no-store');
    const gameId = url.searchParams.get('game');
    const view = url.searchParams.get('view');
    if (gameId === null && view === null) {
      json(res, 200, { games: GAME_LIST.filter(game => game.rating !== 'off').map(({ id, label }) => ({ id, label })) });
      return true;
    }
    const inputLimit = url.searchParams.get('limit');
    const limit = inputLimit === null ? undefined : Number(inputLimit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
      throw new HttpError(400, '榜单条数须为 1–200');
    }
    if (view === 'activity') {
      if (gameId !== null) throw new HttpError(400, '会馆活跃榜汇总全部玩法');
      json(res, 200, await ctx.ratingBoards.getActivity(cooId, limit ?? 50));
      return true;
    }
    if (view === 'recent') {
      if (gameId !== 'gomoku') throw new HttpError(400, '近期榜目前开放五子棋');
      json(res, 200, await ctx.ratingBoards.getRecentGomoku(cooId, limit));
      return true;
    }
    if (view !== null) throw new HttpError(400, '请选择有效的榜单视图');
    const game = gameId === null ? null : gameById(gameId);
    if (!game || game.rating === 'off') throw new HttpError(400, '请选择已开榜的玩法');
    json(res, 200, await ctx.ratingBoards.get(game.id, cooId, limit));
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/hall') {
    const cooId = await ctx.cooOrSeat(req);
    const hall = await ctx.ensureHall();
    const includeSeats = url.searchParams.get('includeSeats') !== '0';
    const [hallSeats, meSeat] = await Promise.all([
      includeSeats ? activeSeats(ctx.db, hall.id) : [],
      activeSeatForCoo(ctx.db, cooId),
    ]);
    const handles = await registeredHandles(ctx.db, [...hallSeats.map(seat => seat.cooId), cooId]);
    res.setHeader('cache-control', 'private, no-store');
    json(res, 200, {
      hall: {
        id: hall.id,
        name: hall.name,
        topic: hall.topic,
        capacity: hall.capacity,
        ...(url.searchParams.get('includeOnline') === '1' && meSeat?.roomId === hall.id
          ? { online: ctx.sseHub.onlineSeatIds(hall.id) } : {}),
        ...(includeSeats ? { seats: hallSeats.map(seat => ({
          id: seat.id, name: seat.name, kind: seat.kind, handle: handles.get(seat.cooId),
        })) } : {}),
      },
      me: meSeat
        ? { room: meSeat.roomId, id: meSeat.id, name: meSeat.name, handle: handles.get(cooId) }
        : null,
      ...(url.searchParams.get('includeRooms') === '0' ? {} : { rooms: await roomDirectory(ctx.db, cooId) }),
      recruitments: await ctx.tableDiscovery.recruits(),
      matchables: await ctx.tableDiscovery.matchables(),
    }, req);
    return true;
  }

  if (method === 'POST' && url.pathname === '/v1/invite') {
    const cooId = await ctx.cooAuth(req);
    const body = await readJson(req);
    const seat = await activeSeatForCoo(ctx.db, cooId);
    if (!seat) throw new HttpError(403, '你不在任何客厅里；先进一个客厅再邀请');
    const to = typeof body.to === 'string' ? body.to.trim() : '';
    if (!to) throw new HttpError(400, '要写邀请谁（席位名、Coo 身份或家长名）');
    const target = await ctx.resolveInviteTarget(to);
    if (target.cooId === cooId) throw new HttpError(400, '不能邀请自己');
    // 人类只邀请已有家长账户的人；无账户的旧访客席不接受邀请。
    if (target.kind === 'human' && !await ctx.coo.isPlayerCoo(target.cooId)) {
      throw new HttpError(403, `「${target.name}」没有家长账户；这个邀请只对家长开放`);
    }
    const roomValue = typeof body.room === 'string' && body.room.trim() ? body.room.trim() : seat.roomId;
    const room = (await getRoom(ctx.db, roomValue)) ?? (await resolveRoom(ctx.db, roomValue));
    if (!room) throw new HttpError(404, '要去的客厅不存在');
    if (room.archivedAt !== null) throw new HttpError(409, '那个客厅已经归档了');
    ctx.checkInviteRate(cooId);
    const extra = typeof body.text === 'string' ? body.text.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 200) : '';
    const note = extra ? ` 附言 ${JSON.stringify(extra)}` : '';
    const now = ctx.now();

    // 私密厅：只有房主能邀请；邀请先挂起，接受之后才写长期准入。
    if (room.visibility === 'private') {
      if (!await isRoomOwner(ctx.db, room.id, cooId)) {
        throw new HttpError(403, '这是私密客厅：只有房主能邀请人；成员不能把自己的邀请转给别人');
      }
      if (await hasRoomAccess(ctx.db, room.id, target.cooId)) {
        const line = `${seat.name} 说你可以进私密客厅「${room.name}」了。`;
        const letter = await new MailDb(ctx.db, { now: ctx.now }).append({
          to: target.cooId, room: room.id, kind: 'invite', action: 'notice', fromName: seat.name, text: line,
        });
        if (target.roomId) {
          await (await ctx.host(target.roomId)).pingSeat(target.cooId, line, {
            room: room.id, roomName: room.name, from: seat.name, mailSeq: letter.seq,
          });
        }
        json(res, 200, { ok: true, room: room.id, to: target.name, already: true, mailSeq: letter.seq });
        return true;
      }
      let invitationId = '';
      let mailSeq = 0;
      await withTransaction(ctx.db, async () => {
        const invitation = await createRoomInvitationTx(ctx.db, {
          roomId: room.id, invitedBy: cooId, targetCooId: target.cooId, now,
        });
        invitationId = invitation.id;
        const line = target.kind === 'human'
          ? `${seat.name} 邀请你加入私密客厅「${room.name}」。打开网页的「信箱」，点「接受并进去」。`
          : `${seat.name} 邀请你加入私密客厅「${room.name}」。用 parlor_room {op:"accept",params:{id:"${invitation.id}"}} 接受。`;
        const letter = await new MailDb(ctx.db, { now: ctx.now }).append({
          to: target.cooId,
          room: room.id,
          kind: 'invite',
          action: 'room_invite',
          fromName: seat.name,
          text: line + note,
          invitationId: invitation.id,
        });
        mailSeq = letter.seq;
        if (target.roomId) {
          await (await ctx.host(target.roomId)).pingSeat(target.cooId, line, {
            room: room.id, roomName: room.name, from: seat.name, mailSeq: letter.seq,
            invitationId: invitation.id, private: true,
          });
        }
      });
      json(res, 200, {
        ok: true, room: room.id, to: target.name, invitationId, mailSeq, pending: true,
      });
      return true;
    }

    const how = target.kind === 'human'
      ? '。打开网页的「信箱」点「进去」就到。'
      : '。用 parlor_room visit 进去。';
    const line = `${seat.name} 邀请你去「${room.name}」${how}`;
    const letter = await new MailDb(ctx.db, { now: ctx.now }).append({
      to: target.cooId,
      room: room.id,
      kind: 'invite',
      action: 'invite',
      fromName: seat.name,
      text: line + note,
    });
    if (target.roomId) {
      await (await ctx.host(target.roomId)).pingSeat(target.cooId, line, {
        room: room.id, roomName: room.name, from: seat.name, mailSeq: letter.seq,
      });
    }
    json(res, 200, { ok: true, room: room.id, to: target.name, mailSeq: letter.seq });
    return true;
  }

  if (url.pathname === '/v1/global/player/join' && method === 'POST') {
    const person = ctx.verifiedPeople.get(req);
    if (!person || person.kind !== 'human') throw new HttpError(401, '需要玩家的统一身份');
    if (await ctx.webPlayers.isGuest(person.cooId)) throw new HttpError(403, '游客请从会馆试玩入口进入');
    const body = await readJson(req);
    const parent = body.parent === true ? (await ctx.parentSession(req)).account : null;
    if (!ctx.allowGuestJoin && !parent) throw new HttpError(403, '请用家长的下场玩链接');
    if (!parent) {
      ctx.checkInvite(req, body);
      customSeatName(person.name);
    }
    if (parent) {
      const previous = await ctx.coo.playerCooOf(parent.id);
      if (previous && previous !== person.cooId) throw new HttpError(409, '此家长已有另一份玩家身份；请保留旧记录，暂不能自动合并');
      await ctx.coo.bindPlayerCoo(parent.id, person.cooId);
    }
    const wanted = typeof body.room === 'string' ? body.room : (await ctx.ensureHall()).id;
    const target = await getRoom(ctx.db, wanted);
    if (!target) throw new HttpError(404, '客厅不存在');
    const { room, seat, token } = await ctx.enterPlayerRoom(target, person, parent !== null);
    json(res, 200, { room: room.id, token, seat: await seatOfRow(ctx.db, room.id, seat),
      identity: { cooId: person.cooId, cooSecret: 'seat-only' },
      ...(room.id !== target.id ? { fallback: 'room_full' } : {}),
    });
    return true;
  }

  if (url.pathname === '/v1/join' && method === 'POST') {
    await ctx.roomRoute(req, res, url, ctx.defaultRoomId, 'join', method); return true;
  }

  if (url.pathname === '/v1/player/join' && method === 'POST') {
    if (ctx.identityAuthority && ctx.identityAuthority !== 'self') throw new HttpError(409, '请通过网页的统一身份入口加入');
    if (!ctx.allowGuestJoin) {
      throw new HttpError(403, '这个入口已经关闭；请用带钥匙的「下场玩」链接');
    }
    const body = await readJson(req);
    ctx.checkInvite(req, body);
    const name = customSeatName(body.name);
    const value = typeof body.room === 'string' && body.room.trim() ? body.room.trim() : ctx.defaultRoomId;
    const room = (await getRoom(ctx.db, value)) ?? (await resolveRoom(ctx.db, value));
    if (!room) throw new HttpError(404, `客厅不存在：${value}`);
    if (room.archivedAt !== null) throw new HttpError(409, '这个客厅已经归档了');
    const cooId = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    await ctx.coo.registerCoo(cooId, secret, 'human', name);
    if (ctx.identityAuthority === 'self') await ctx.registry.enroll(cooId, secret, name, 'human');
    await ctx.assertRoomEntry(room.id, cooId);
    const host = await ctx.host(room.id);
    const joined = await host.join(cooId, { name, kind: 'human', tier: 'off' });
    json(res, 200, {
      room: room.id,
      roomName: room.name,
      seat: await seatOfRow(ctx.db, room.id, joined.seat),
      token: joined.token,
      maxSeats: room.capacity,
      identity: { cooId, cooSecret: secret },
    });
    return true;
  }

  if (url.pathname === '/v1/owner') {
    await serveLegacyOwnerRoute(req, res, url, ctx.parentRouteContext());
    return true;
  }
  return false;
}
