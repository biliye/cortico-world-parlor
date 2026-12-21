import type { IncomingMessage, ServerResponse } from 'node:http';
import { withTransaction } from '../db/db.ts';
import { MailDb } from '../db/mail-db.ts';
import { HttpError, json, readJson } from '../http/http.ts';
import { activeSeatForCoo, activeSeats, archive, unarchive, createRoom, getRoom, memberOf } from '../db/room-seat-db.ts';
import {
  acceptInvitationTx, createRoomInvitationTx, declineInvitationTx, expireInvitations,
  grantRoomAccessTx, hasRoomAccess, isRoomOwner, listRoomAccess, pendingInvitationsForRoom,
  revokeInvitationsFor, revokeRoomAccessTx,
} from '../db/room-access-db.ts';
import { roomSummary, roomDirectory } from '../server-support.ts';
import type { WorldServerContext } from '../world-server.ts';

export async function serveRoomsRoute(
  req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: WorldServerContext,
): Promise<boolean> {
  if (method === 'GET' && url.pathname === '/v1/rooms') {
    const all = url.searchParams.get('all') === '1';
    const cooId = all ? await ctx.cooOrSeat(req) : null;
    if (all) res.setHeader('cache-control', 'private, no-store');
    json(res, 200, { rooms: await roomDirectory(ctx.db, cooId, true) }, req);
    return true;
  }

  if (method === 'POST' && url.pathname === '/v1/rooms') {
    const cooId = await ctx.cooAuth(req);
    const body = await readJson(req);
    if (!ctx.roomCreationRates.take(cooId, ctx.now())) throw new HttpError(429, '创建客厅太频繁，请稍后再试');
    const name = typeof body.name === 'string' ? body.name : '';
    const visibility = typeof body.visibility === 'string' ? body.visibility as 'public' | 'unlisted' | 'private' : undefined;
    const capacity = typeof body.capacity === 'number' ? body.capacity : undefined;
    const topic = typeof body.topic === 'string' ? body.topic : undefined;
    const room = await createRoom(ctx.db, {
      name,
      ownerCooId: cooId,
      ...(visibility ? { visibility } : {}),
      ...(capacity !== undefined ? { capacity } : {}),
      ...(topic ? { topic } : {}),
    }, ctx.now());
    json(res, 200, { room: await roomSummary(ctx.db, room) });
    return true;
  }

  const detail = url.pathname.match(/^\/v1\/rooms\/([^/]+)$/);
  if (method === 'GET' && detail) {
    const room = await getRoom(ctx.db, detail[1]);
    if (!room) throw new HttpError(404, '客厅不存在');
    if (room.visibility !== 'public') {
      const cooId = await ctx.identify(req);
      if (!cooId || (!await isRoomOwner(ctx.db, room.id, cooId) && await memberOf(ctx.db, room.id, cooId) === null)) {
        throw new HttpError(404, '客厅不存在');
      }
    }
    json(res, 200, { room: await roomSummary(ctx.db, room) });
    return true;
  }

  // —— 房主：成员管理 / 可见性 / 房主邀请 / 删除客厅 ——
  const managed = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/(access|visibility|invite|delete|restore)$/);
  if (managed) {
    const roomId = managed[1];
    const what = managed[2];
    const room = await getRoom(ctx.db, roomId);
    if (!room) throw new HttpError(404, '客厅不存在');
    const manager = await ctx.roomManager(req, roomId);
    const now = ctx.now();
    if (method === 'POST' && ['delete', 'restore', 'visibility'].includes(what)
        && (room.kind !== 'room' || room.id === ctx.defaultRoomId || room.ownerCooId === 'system-owner')) {
      throw new HttpError(403, '大厅和系统默认客厅不能删除、恢复或更改可见性');
    }
    if (what === 'delete' && method === 'POST') {
      const host = await ctx.host(roomId);
      await withTransaction(ctx.db, async () => {
        const live = await ctx.db.prepare(
          "SELECT 1 FROM tables WHERE room_id = ? AND status IN ('open','bidding','playing') LIMIT 1",
        ).get(roomId);
        if (live) throw new HttpError(409, '客厅里还有未结束的牌桌，请先结束牌局或收起等待中的桌子');
        for (const seat of await activeSeats(ctx.db, roomId)) await host.remove(seat.cooId, now, 'room_deleted');
        await revokeInvitationsFor(ctx.db, roomId, null, now);
        await archive(ctx.db, roomId, now);
      });
      json(res, 200, { ok: true, room: await roomSummary(ctx.db, (await getRoom(ctx.db, roomId))!) });
      return true;
    }
    if (what === 'restore' && method === 'POST') {
      await unarchive(ctx.db, roomId, now);
      json(res, 200, { ok:true, room: await roomSummary(ctx.db, (await getRoom(ctx.db,roomId))!) });
      return true;
    }
    if (room.archivedAt !== null) throw new HttpError(409, '这个客厅已经删除');
    if (what === 'access' && method === 'GET') {
      await expireInvitations(ctx.db, now);
      const ownerRow = room.ownerCooId
        ? await ctx.db.prepare('SELECT id, display_name FROM coos WHERE id = ?').get(room.ownerCooId) as
          { id: string; display_name: string } | undefined
        : undefined;
      // 房主的家长会话：manager 是孩子的 cooId，本人在场时坐的是 player_coo_id 那个 human 身份。
      // 两个身份都不给「请出去」按钮，免得房主把自己踢下线。
      const managerAccount = await ctx.coo.byCooId(manager);
      const managerPlayer = managerAccount ? await ctx.coo.playerCooOf(managerAccount.id) : null;
      json(res, 200, {
        room: await roomSummary(ctx.db, room),
        owner: ownerRow ? { cooId: ownerRow.id, name: ownerRow.display_name } : null,
        members: await listRoomAccess(ctx.db, roomId),
        invitations: await pendingInvitationsForRoom(ctx.db, roomId, now),
        // 现在在厅里的人：公开厅没有 room_access 记录，成员列表是空的；
        // 这一份按活跃席位来，房主能看见来客并直接请出去。
        seats: (await activeSeats(ctx.db, roomId)).map((seat) => ({
          cooId: seat.cooId,
          seatId: seat.id,
          name: seat.name,
          kind: seat.kind,
          tier: seat.tier,
          joinedAt: seat.joinedAt,
          owner: seat.cooId === room.ownerCooId,
          self: seat.cooId === manager || seat.cooId === managerPlayer,
        })),
      });
      return true;
    }
    if (what === 'access' && method === 'POST') {
      const body = await readJson(req);
      const action = typeof body.action === 'string' ? body.action : '';
      const target = typeof body.cooId === 'string' && body.cooId.trim()
        ? { cooId: body.cooId.trim(), name: await ctx.coo.cooDisplayName(body.cooId.trim()) || body.cooId.trim() }
        : await ctx.resolveInviteTarget(typeof body.to === 'string' ? body.to.trim() : '');
      if (action === 'grant') {
        if (await isRoomOwner(ctx.db, roomId, target.cooId)) throw new HttpError(400, '房主本来就能进');
        if (room.visibility !== 'private') {
          throw new HttpError(409, '只有私密客厅需要单独授权；公开/不列目录的厅有身份就能进');
        }
        await withTransaction(ctx.db, async () => {
          await grantRoomAccessTx(ctx.db, { roomId, cooId: target.cooId, source: 'owner', grantedBy: manager, now });
          await revokeInvitationsFor(ctx.db, roomId, target.cooId, now);
        });
        json(res, 200, { ok: true, cooId: target.cooId, name: target.name });
        return true;
      }
      if (action === 'revoke') {
        if (await isRoomOwner(ctx.db, roomId, target.cooId)) throw new HttpError(400, '不能移除房主');
        const host = await ctx.host(roomId);
        let removedSeat = false;
        let tables: string[] = [];
        await withTransaction(ctx.db, async () => {
          await revokeRoomAccessTx(ctx.db, roomId, target.cooId, now, manager);
          await revokeInvitationsFor(ctx.db, roomId, target.cooId, now);
          // 开局前移除 = 退桌（开桌者收桌）；开局后交给脚本托管（结算仍归他）。
          try {
            if ((await host.tablePublic(undefined, target.cooId))?.status === 'open') {
              await host.leaveTable(target.cooId);
            }
          } catch { /* 牌局已开始/已结束：走托管 */ }
          tables = await host.markTableAuto(target.cooId);
          removedSeat = await host.remove(target.cooId, now) !== null;
        });
        // 席位一变、托管一开，下一拍就该重算（托管要按拍代打）。
        ctx.pokeClock();
        json(res, 200, { ok: true, cooId: target.cooId, name: target.name, removedSeat, tables });
        return true;
      }
      throw new HttpError(400, 'action 只能是 grant 或 revoke');
    }
    if (what === 'visibility' && method === 'POST') {
      const body = await readJson(req);
      const visibility = body.visibility;
      if (visibility !== 'public' && visibility !== 'unlisted' && visibility !== 'private') {
        throw new HttpError(400, 'visibility 只能是 public / unlisted / private');
      }
      const keep = Array.isArray(body.keep)
        ? body.keep.filter((id): id is string => typeof id === 'string').map(id => id.trim()).filter(Boolean)
        : [];
      const host = await ctx.host(roomId);
      let kicked: string[] = [];
      await withTransaction(ctx.db, async () => {
        await ctx.db.prepare('UPDATE rooms SET visibility = ? WHERE id = ?').run(visibility, roomId);
        if (visibility !== 'public') await ctx.db.prepare(
          "UPDATE table_discovery SET match_open=0, recruit_text='' WHERE table_id IN (SELECT id FROM tables WHERE room_id=?)",
        ).run(roomId);
        if (visibility === 'private') {
          // 改成私密时不自动授权「来过的人」；只认房主确认保留的名单。
          const keepSet = new Set(keep);
          for (const cooId of keep) {
            const exists = await ctx.db.prepare('SELECT 1 FROM coos WHERE id = ?').get(cooId);
            if (!exists) continue;
            await grantRoomAccessTx(ctx.db, { roomId, cooId, source: 'owner', grantedBy: manager, now });
          }
          await revokeInvitationsFor(ctx.db, roomId, null, now);
          // 不在保留名单里的在场者当场请出去（牌局交给托管，结算仍归本人）。
          for (const seat of await activeSeats(ctx.db, roomId)) {
            if (seat.cooId === room.ownerCooId || keepSet.has(seat.cooId)) continue;
            try {
              if ((await host.tablePublic(undefined, seat.cooId))?.status === 'open') {
                await host.leaveTable(seat.cooId);
              }
            } catch { /* 牌局已开始：走托管 */ }
            await host.markTableAuto(seat.cooId);
            if (await host.remove(seat.cooId, now)) kicked.push(seat.cooId);
          }
        }
      });
      if (kicked.length) ctx.pokeClock();
      json(res, 200, {
        ok: true,
        room: await roomSummary(ctx.db, (await getRoom(ctx.db, roomId))!),
        ...(kicked.length > 0 ? { removed: kicked } : {}),
      });
      return true;
    }
    if (what === 'invite' && method === 'POST') {
      const body = await readJson(req);
      const target = await ctx.resolveInviteTarget(typeof body.to === 'string' ? body.to.trim() : '');
      if (target.cooId === manager) throw new HttpError(400, '不能邀请自己');
      if (room.visibility !== 'private') {
        throw new HttpError(409, '公开/不列目录的厅有平台身份就能进；不需要房主邀请');
      }
      if (await hasRoomAccess(ctx.db, roomId, target.cooId)) throw new HttpError(409, `「${target.name}」本来就能进`);
      const inviterName = await ctx.coo.cooDisplayName(manager) || '房主';
      let invitationId = '';
      await withTransaction(ctx.db, async () => {
        const invitation = await createRoomInvitationTx(ctx.db, {
          roomId, invitedBy: manager, targetCooId: target.cooId, now,
        });
        invitationId = invitation.id;
        const line = target.kind === 'human'
          ? `${inviterName} 邀请你加入私密客厅「${room.name}」。打开网页的「信箱」，点「接受并进去」。`
          : `${inviterName} 邀请你加入私密客厅「${room.name}」。用 parlor_room {op:"accept",params:{id:"${invitation.id}"}} 接受。`;
        await new MailDb(ctx.db, { now: ctx.now }).append({
          to: target.cooId,
          room: roomId,
          kind: 'invite',
          action: 'room_invite',
          fromName: inviterName,
          text: line,
          invitationId: invitation.id,
        });
        const seat = await activeSeatForCoo(ctx.db, target.cooId);
        if (seat) {
          await (await ctx.host(seat.roomId)).pingSeat(target.cooId, line, {
            room: roomId, roomName: room.name, invitationId: invitation.id, private: true,
          });
        }
      });
      json(res, 200, { ok: true, cooId: target.cooId, name: target.name, invitationId });
      return true;
    }
    throw new HttpError(404, '没有这个地址');
  }

  // —— 邀请接受/拒绝（Coo 和网页玩家都能用） ——
  const invitation = url.pathname.match(/^\/v1\/invitations\/([^/]+)\/(accept|decline)$/);
  if (invitation && method === 'POST') {
    const cooId = await ctx.cooOrSeat(req);
    const id = invitation[1];
    const now = ctx.now();
    if (invitation[2] === 'accept') {
      let decision: 'ok' | 'not_found' | 'not_yours' | 'not_pending' | 'expired' = 'not_found';
      let roomId = '';
      await withTransaction(ctx.db, async () => {
        const accepted = await acceptInvitationTx(ctx.db, id, cooId, now);
        decision = accepted.decision;
        roomId = accepted.room?.id ?? '';
      });
      if (decision === 'not_found') throw new HttpError(404, '邀请不存在或已失效');
      if (decision === 'not_yours') throw new HttpError(403, '这个邀请不是给你的');
      if (decision === 'expired') throw new HttpError(409, '这个邀请已经过期（7 天）');
      if (decision === 'not_pending') throw new HttpError(409, '这个邀请已经处理过了');
      json(res, 200, { ok: true, room: roomId });
      return true;
    }
    const decision = await withTransaction(ctx.db, () => declineInvitationTx(ctx.db, id, cooId, now));
    if (decision === 'not_found') throw new HttpError(404, '邀请不存在或已失效');
    if (decision === 'not_yours') throw new HttpError(403, '这个邀请不是给你的');
    if (decision === 'not_pending') throw new HttpError(409, '这个邀请已经处理过了');
    json(res, 200, { ok: true });
    return true;
  }
  return false;
}
