import { createHash } from 'node:crypto';
import { touchActivity } from '../db/activity.ts';
import { withTransaction, type Db } from '../db/db.ts';
import type { DivinationDb } from '../db/divination-db.ts';
import { registeredHandle } from '../http/global-identity.ts';
import { likePrefix, parseHandleQuery } from '../../protocol/handles.ts';
import { HttpError, json, readJson } from '../http/http.ts';
import { isCooId } from '../../protocol/ledger.ts';
import { MailDb } from '../db/mail-db.ts';
import { hasRoomAccess } from '../db/room-access-db.ts';
import type { RoomHost } from '../hosts/room-host.ts';
import { activeSeatForCoo, getRoom } from '../db/room-seat-db.ts';
import { withRoomWrites } from '../hosts/room-write-queue.ts';
import { lockRoomRow } from '../storage/locks.ts';
import type { WebPlayerDb } from '../db/web-player-db.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WorldServerContext } from '../world-server.ts';

const PEOPLE_LIMIT = 20;

export interface GatewayDmContext {
  db: Db;
  now: () => number;
  webPlayers: WebPlayerDb;
  divination: DivinationDb;
  identityAuthority?: string;
  isOnline(cooId: string): boolean;
  onlineCooIds(): Set<string>;
  existingHost(roomId: string): RoomHost | Promise<RoomHost> | undefined;
  host(roomId: string): Promise<RoomHost>;
  checkDmRate(cooId: string): void;
}

export class GatewayDm {
  constructor(private readonly ctx: GatewayDmContext) {}

  /**
   * 一个人的展示信息：当前席位名优先，其次 coo 显示名。
   * online 只认正在连着的客户端（SSE），不认库里有没有旧席位。
   */
  async personInfo(
    cooId: string,
    fallbackName = '',
    viewer = '',
  ): Promise<{ cooId: string; name: string; online: boolean; room: string | null; handle: string; kind?: string }> {
    const seat = await activeSeatForCoo(this.ctx.db, cooId);
    const row = await this.ctx.db.prepare('SELECT display_name, kind FROM coos WHERE id = ?').get(cooId) as { display_name?: string; kind?: string } | undefined;
    const name = seat?.name || (row?.display_name ?? '').trim() || fallbackName || '某人';
    // 私密厅的实时位置不给没有权限的人看。
    let room = seat?.roomId ?? null;
    if (room) {
      const info = await getRoom(this.ctx.db, room);
      if (info && info.visibility === 'private' && (!viewer || !await hasRoomAccess(this.ctx.db, room, viewer))) room = null;
    }
    return { cooId, name, kind: row?.kind, online: this.ctx.isOnline(cooId), room, handle: await registeredHandle(this.ctx.db, cooId) };
  }

  /**
   * 按短号找 cooId：# 后面可以是前 8 位，也可以是完整 id。
   * 前缀撞了不猜，列出完整 id 让调用方选（不建唯一约束）。
   */
  async cooByHandle(handle: string): Promise<string> {
    const assigned = await this.ctx.db.prepare("SELECT h.coo_id FROM global_handles h JOIN coos c ON c.id=h.coo_id WHERE h.handle=? AND c.status='active'").get(handle) as { coo_id: string } | undefined;
    if (assigned) return assigned.coo_id;
    const exact = await this.ctx.db.prepare("SELECT id FROM coos WHERE status = 'active' AND id = ?").get(handle) as
      { id: string } | undefined;
    if (exact) return exact.id;
    // 全局短号是登记值；不能把别人的已分配短号当作本地某个 ID 的前缀。
    if (this.ctx.identityAuthority) throw new HttpError(404, `这台服务器尚不认识短号「#${handle}」`);
    const rows = await this.ctx.db.prepare(
      "SELECT id FROM coos WHERE status = 'active' AND id LIKE ? ESCAPE '\\' ORDER BY created_at, id LIMIT 6",
    ).all(`${likePrefix(handle)}%`) as { id: string }[];
    if (rows.length === 0) throw new HttpError(404, `没有找到号「#${handle}」`);
    if (rows.length > 1) {
      throw new HttpError(409, `这个号对上了 ${rows.length} 个人，用完整 id 再发一次：${rows.map((row) => row.id).join('、')}`);
    }
    return rows[0].id;
  }

  /** 找人：优先 cooId（搜索结果带的就是它），退一步按当前唯一同名席位。 */
  async dmPeer(value: string, fromCooId: string): Promise<{ cooId: string; name: string; online: boolean; room: string | null }> {
    const needle = value.trim();
    if (!needle) throw new HttpError(400, '要写给谁？');
    const handle = parseHandleQuery(needle);
    if (handle !== null) {
      return this.personInfo(await this.cooByHandle(handle), '', fromCooId);
    }
    if (isCooId(needle)) {
      const row = await this.ctx.db.prepare("SELECT id FROM coos WHERE id = ? AND status = 'active'").get(needle);
      if (!row) throw new HttpError(404, '没有这个人');
      return this.personInfo(needle, '', fromCooId);
    }
    const bySeatId = await this.ctx.db.prepare(
      'SELECT coo_id FROM room_seats WHERE released_at IS NULL AND id = ?',
    ).get(needle) as { coo_id: string } | undefined;
    if (bySeatId) return this.personInfo(bySeatId.coo_id, '', fromCooId);
    const seats = await this.ctx.db.prepare(
      'SELECT coo_id FROM room_seats WHERE released_at IS NULL AND lower(name) = lower(?)',
    ).all(needle) as { coo_id: string }[];
    const ids = [...new Set(seats.map((row) => row.coo_id))].filter((id) => id !== fromCooId);
    if (this.ctx.identityAuthority && seats.length > 1) throw new HttpError(409, '有多个同名的人，请用 #短号');
    if (ids.length === 1) return this.personInfo(ids[0], '', fromCooId);
    if (ids.length > 1) throw new HttpError(409, '有多个同名的人，用搜索结果选一个');
    const coos = await this.ctx.db.prepare(
      "SELECT id FROM coos WHERE status = 'active' AND lower(display_name) = lower(?)",
    ).all(needle) as { id: string }[];
    const names = [...new Set(coos.map((row) => row.id))].filter((id) => id !== fromCooId);
    if (this.ctx.identityAuthority && coos.length > 1) throw new HttpError(409, '有多个同名的人，请用 #短号');
    if (names.length === 1) return this.personInfo(names[0], '', fromCooId);
    if (names.length > 1) throw new HttpError(409, '有多个同名的人，用搜索结果选一个');
    throw new HttpError(404, `没有找到「${needle}」（离线的人要用搜索结果选）`);
  }

  /** 私聊：对方离线也照常投信箱；在线时顺手往他所在的客厅推一条事件。 */
  async sendDm(cooId: string, body: Record<string, unknown>) {
    if (await this.ctx.webPlayers.isGuest(cooId)) throw new HttpError(403, '试玩期间暂不能发送私聊');
    const { db } = this.ctx;
    const to = typeof body.to === 'string' ? body.to.trim() : '';
    const requestId = body.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId))) {
      throw new HttpError(400, '私信编号无效');
    }
    const raw = typeof body.text === 'string' ? body.text.trim() : '';
    const interpretation = /^【解[签卦][ \t]+([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})】([\s\S]*)/im.exec(raw);
    const text = interpretation ? interpretation[2].trim() : raw;
    if (!text) throw new HttpError(400, '消息不能是空的');
    if (text.length > 2000) throw new HttpError(400, '一条最多 2000 字');
    const key = requestId ? `dm:${cooId}:${requestId}` : null;
    const fingerprint = key ? createHash('sha256').update(JSON.stringify([to, raw])).digest('hex') : undefined;
    const informalNotice = !interpretation && /【解[签卦]|解[签卦][ \t]*【/.test(raw)
      ? '已作为普通私信寄出。要在问卦阁记为解读，请把来信里的「【解签 编号】」或「【解卦 编号】」原样放在解读开头。'
      : undefined;
    let senderRoom = (await activeSeatForCoo(db, cooId))?.roomId;
    const send = () => withRoomWrites(db, senderRoom ? [senderRoom] : [], () => withTransaction(db, async () => {
      if (key) {
        // 同一请求可能在收件昵称变更后重试，必须在解析收件身份前串行。
        await db.prepare('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))').get('parlor.dm-request:' + key);
      }
      const mail = new MailDb(db, { now: this.ctx.now });
      const prior = key ? await mail.dmReceipt(key) : undefined;
      if (prior) {
        // 用原请求判断是否重试，不能让离席、改名或停用身份改变投递结果。
        const matches = prior.dmRequest
          ? prior.dmRequest.fingerprint === fingerprint
          : prior.text === text && (prior.to === to || prior.to === (await this.dmPeer(to, cooId)).cooId);
        if (!matches) throw new HttpError(409, '该私信编号已经用于其他消息');
        const peer = await this.personInfo(prior.to, '', cooId);
        return { letter: prior, peer, notice: prior.dmRequest ? prior.dmRequest.notice : informalNotice, repeated: true };
      }
      const peer = await this.dmPeer(to, cooId);
      if (peer.cooId === cooId) throw new HttpError(400, '不能给自己发私聊');
      // 与送礼用相同的数据库排序，提前拿到投信外键需要的收件人锁。发送者仍和换厅串行。
      const identities = await db.prepare('SELECT id FROM coos WHERE id IN (?, ?) ORDER BY id')
        .all<{ id: string }>(cooId, peer.cooId);
      for (const { id } of identities) {
        const mode = id === cooId ? 'NO KEY UPDATE' : 'KEY SHARE';
        await db.prepare(`SELECT id FROM coos WHERE id = ? FOR ${mode}`).get(id);
      }
      const seat = await activeSeatForCoo(db, cooId);
      if (!seat) throw new HttpError(403, '你不在任何客厅里；先进一个客厅再发私聊');
      if (seat.roomId !== senderRoom) return { retryRoom: seat.roomId };
      await lockRoomRow(db, seat.roomId);
      // 狼人杀进行中，同桌不能绕过正式发言和狼聊的限制。
      const roomHost = this.ctx.existingHost(seat.roomId);
      // 恢复 RoomHost 会另取数据库连接，也可能锁住房间行。释放本次事务再等。
      if (roomHost instanceof Promise) return { retryRoom: seat.roomId, waitForHost: roomHost };
      if (roomHost && await roomHost.chatLockedFor(cooId) && (await roomHost.lockedTablePeerCooIds(cooId)).has(peer.cooId)) {
        throw new HttpError(409, '狼人杀进行中，同桌的人之间不能私聊；想说的留到发言机会或局后再说');
      }
      this.ctx.checkDmRate(cooId);
      const expired = !!interpretation && await this.ctx.divination.interpret(cooId, peer.cooId, interpretation[1].toLowerCase(), text) === 'expired';
      const notice = expired ? '这次问卦已过 24 小时解读期，正文已作为普通私信寄给家长。' : informalNotice;
      await touchActivity(db, seat.roomId, cooId, this.ctx.now());
      const letter = await mail.append({
        to: peer.cooId, fromCooId: cooId, room: seat.roomId, kind: 'whisper', fromName: seat.name, text,
        ...(key ? { key } : {}),
        ...(fingerprint ? { dmRequest: { fingerprint, notice } } : {}),
      });
      return { letter, peer, notice, repeated: false };
    }));
    let result = await send();
    for (let attempt = 0; result.retryRoom !== undefined; attempt += 1) {
      if (attempt >= 3) throw new HttpError(409, '席位正在变化，请同步当前位置后重试');
      senderRoom = result.retryRoom;
      await result.waitForHost;
      result = await send();
    }
    const { letter, peer, notice, repeated } = result;
    if (!repeated) {
      // 这里已经提交信箱。目标席位变化或实时推送失败不影响送达回执。
      void this.notify(cooId, peer.cooId, letter).catch(() => {});
    }
    return {
      message: { seq: letter.seq, ts: letter.ts, text: letter.text, fromName: letter.fromName, fromMe: true },
      peer,
      ...(notice ? { notice } : {}),
    };
  }

  private async notify(from: string, to: string, letter: { seq: number; ts: number; room: string; fromName: string; text: string }) {
    const target = await activeSeatForCoo(this.ctx.db, to);
    if (!target) return;
    await (await this.ctx.host(target.roomId)).whisperNotice(from, letter.fromName, target, letter.text, {
      seq: letter.seq, ts: letter.ts, room: letter.room,
    });
  }

  private async boundCoo(cooId: string): Promise<string | undefined> {
    const row = await this.ctx.db.prepare(`
      SELECT a.coo_id FROM accounts a JOIN coos c ON c.id = a.coo_id
       WHERE a.player_coo_id = ? AND a.status = 'active' AND c.status = 'active' AND c.kind = 'pet'
       ORDER BY a.id LIMIT 1
    `).get<{ coo_id: string }>(cooId);
    return row?.coo_id;
  }

  async dmThreads(cooId: string, query = new URLSearchParams()): Promise<Record<string, unknown>> {
    const mail = new MailDb(this.ctx.db, { now: this.ctx.now });
    const pinned = await this.boundCoo(cooId);
    const archived = query.get('archived') === '1';
    const limit = Number(query.get('limit'));
    const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(100, limit) : undefined;
    const cursor = query.get('before')?.split(':');
    const rank = Number(cursor?.[0]);
    const seq = Number(cursor?.[1]);
    const peer = cursor?.[2] ?? '';
    const before = Number.isSafeInteger(seq) && seq >= 0 && [0, 1, 2].includes(rank) && isCooId(peer)
      ? { rank, seq, peer } : undefined;
    const results = await mail.threads(cooId, { pinned, archived, limit: size ? size + 1 : undefined, before });
    const page = size ? results.slice(0, size) : results;
    const people = new Map((await this.peopleById(page.map(thread => thread.peer), cooId, this.ctx.onlineCooIds(), false))
      .map(person => [person.cooId, person]));
    const threads = page.map(thread => ({ ...people.get(thread.peer), ...thread }));
    const last = page.at(-1);
    const next = results.length > page.length && last
      ? `${last.pinned ? 2 : last.unread ? 1 : 0}:${last.lastSeq}:${last.peer}` : null;
    return { threads, unread: await mail.dmUnread(cooId), mailUnread: await mail.unreadCount(cooId), next };
  }

  async setConversation(cooId: string, peer: string, archived: boolean): Promise<void> {
    if (await this.ctx.webPlayers.isGuest(cooId)) throw new HttpError(403, '试玩期间暂不能使用私聊');
    if (!isCooId(peer) || peer === cooId) throw new HttpError(400, '对方身份不对');
    const row = await this.ctx.db.prepare('SELECT id FROM coos WHERE id = ?').get(peer);
    if (!row) throw new HttpError(404, '没有这个人');
    await new MailDb(this.ctx.db, { now: this.ctx.now }).setConversation(cooId, peer, archived);
  }

  async dmThreadPage(cooId: string, peer: string, before: number, limit: number, after = 0): Promise<Record<string, unknown>> {
    if (!isCooId(peer)) throw new HttpError(400, '对方身份不对');
    const page = await new MailDb(this.ctx.db, { now: this.ctx.now }).thread(cooId, peer, before, limit, after);
    return { peer: await this.personInfo(peer, '', cooId), ...page };
  }

  /** 搜人：在线的人 + 我聊过的人；空查询就是全部候选；带 # 就是按号找。 */
  async searchPeople(cooId: string, query: string): Promise<Record<string, unknown>> {
    const handle = parseHandleQuery(query);
    if (handle !== null) {
      const assigned = await this.ctx.db.prepare("SELECT h.coo_id FROM global_handles h JOIN coos c ON c.id=h.coo_id WHERE h.handle=? AND c.status='active'").get(handle) as { coo_id: string } | undefined;
      if (assigned) return { people: assigned.coo_id === cooId ? [] : [await this.personInfo(assigned.coo_id, '', cooId)] };
      if (this.ctx.identityAuthority) {
        const exact = await this.ctx.db.prepare("SELECT id FROM coos WHERE id=? AND status='active'").get(handle) as { id: string } | undefined;
        return { people: exact && exact.id !== cooId ? [await this.personInfo(exact.id, '', cooId)] : [] };
      }
      const rows = await this.ctx.db.prepare(
        `SELECT id FROM coos
          WHERE status = 'active' AND id <> ? AND id LIKE ? ESCAPE '\\'
          ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, created_at, id
          LIMIT ?`,
      ).all<{ id: string }>(cooId, `${likePrefix(handle)}%`, handle, PEOPLE_LIMIT);
      return { people: await this.peopleById(rows.map(row => row.id), cooId, this.ctx.onlineCooIds()) };
    }
    const needle = query.trim().toLowerCase();
    const recent = await this.ctx.db.prepare(`
      SELECT from_coo_id AS id FROM mail WHERE coo_id = ? AND from_coo_id IS NOT NULL
      UNION SELECT coo_id FROM mail WHERE from_coo_id = ?
      UNION SELECT peer FROM dm_conversations WHERE coo_id = ?
    `).all<{ id: string }>(cooId, cooId, cooId);
    const online = this.ctx.onlineCooIds();
    const candidates = new Set([...online, ...recent.map(row => row.id)]);
    const pinned = await this.boundCoo(cooId);
    if (pinned) candidates.add(pinned);
    candidates.delete(cooId);
    const people = (await this.peopleById(candidates, cooId, online))
      .filter(person => !needle || person.name.toLowerCase().includes(needle))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'zh'))
      .slice(0, PEOPLE_LIMIT);
    return { people };
  }

  private async peopleById(ids: Iterable<string>, viewer: string, online: ReadonlySet<string>, activeOnly = true) {
    const candidates = [...ids];
    if (candidates.length === 0) return [];
    const rows = await this.ctx.db.prepare(`
      SELECT c.id, c.display_name, c.kind, s.name AS seat_name, h.handle,
             CASE WHEN r.visibility = 'private' AND r.owner_coo_id IS DISTINCT FROM ?
                    AND family.id IS NULL AND access.coo_id IS NULL
                  THEN NULL ELSE s.room_id END AS room_id
        FROM jsonb_array_elements_text(CAST(? AS jsonb)) WITH ORDINALITY AS p(id, position)
        JOIN coos c ON c.id = p.id
        LEFT JOIN room_seats s ON s.coo_id = c.id AND s.released_at IS NULL
        LEFT JOIN global_handles h ON h.coo_id = c.id
        LEFT JOIN rooms r ON r.id = s.room_id
        LEFT JOIN accounts family ON family.coo_id = r.owner_coo_id AND family.player_coo_id = ? AND family.status = 'active'
        LEFT JOIN room_access access ON access.room_id = r.id AND access.coo_id = ? AND access.status = 'active'
       WHERE NOT ? OR c.status = 'active'
       ORDER BY p.position
    `).all<{ id: string; display_name: string; kind: string; seat_name: string | null; handle: string | null; room_id: string | null }>(
      viewer, JSON.stringify(candidates), viewer, viewer, activeOnly,
    );
    return rows.map(row => ({
      cooId: row.id,
      kind: row.kind,
      name: row.seat_name || row.display_name.trim() || row.display_name || '某人',
      online: online.has(row.id),
      room: row.room_id,
      handle: row.handle ?? row.id.slice(0, 8).toLowerCase(),
    }));
  }
}

export function checkDmRate(this: WorldServerContext, cooId: string): void {
  if (!this.dmTimes.take(cooId, this.now())) {
    throw new HttpError(429, '私聊发得太快了，过一会儿再发（每分钟最多 20 条，每小时最多 200 条）');
  }
}

export async function peopleLookupActor(this: WorldServerContext, req: IncomingMessage): Promise<string> {
  const cooId = await this.cooOrSeat(req);
  if (!this.peopleRates.take(cooId, this.now())) throw new HttpError(429, '搜人太频繁，请稍后再试');
  return cooId;
}

export async function serveDmRoute(
  req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: WorldServerContext,
): Promise<boolean> {
  if (method === 'POST' && url.pathname === '/v1/dm') {
    const cooId = await ctx.cooOrSeat(req);
    const body = await readJson(req);
    json(res, 200, await ctx.dm.sendDm(cooId, body));
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/dm/threads') {
    const cooId = await ctx.peopleLookupActor(req);
    json(res, 200, await ctx.dm.dmThreads(cooId, url.searchParams), req);
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/dm') {
    const cooId = await ctx.peopleLookupActor(req);
    const peer = (url.searchParams.get('peer') ?? '').trim();
    if (!peer) throw new HttpError(400, '要看和谁的会话？');
    const before = Number(url.searchParams.get('before') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
    const after = Number(url.searchParams.get('after') ?? 0);
    if (!Number.isSafeInteger(before) || before < 0 || !Number.isSafeInteger(after) || after < 0) {
      throw new HttpError(400, '私信游标无效');
    }
    json(res, 200, await ctx.dm.dmThreadPage(cooId, peer, before, limit, after), req);
    return true;
  }

  if (method === 'POST' && url.pathname === '/v1/dm/conversation') {
    const cooId = await ctx.cooOrSeat(req);
    const body = await readJson(req);
    if (typeof body.peer !== 'string' || typeof body.archived !== 'boolean') {
      throw new HttpError(400, '要选择会话和归档状态');
    }
    await ctx.dm.setConversation(cooId, body.peer, body.archived);
    json(res, 200, { ok: true });
    return true;
  }

  if (method === 'POST' && url.pathname === '/v1/dm/read') {
    const cooId = await ctx.cooOrSeat(req);
    const body = await readJson(req);
    const peer = typeof body.peer === 'string' ? body.peer.trim() : '';
    if (!peer) throw new HttpError(400, '要看和谁的会话？');
    const seqs = body.seqs;
    if (seqs !== undefined && (!Array.isArray(seqs) || seqs.length > 100 ||
        seqs.some(seq => !Number.isSafeInteger(seq) || seq <= 0))) {
      throw new HttpError(400, '已读消息编号无效');
    }
    const mail = new MailDb(ctx.db, { now: ctx.now });
    const changed = await mail.markThreadRead(cooId, peer, seqs);
    json(res, 200, { ok: true, changed, unread: await mail.dmUnread(cooId), mailUnread: await mail.unreadCount(cooId) });
    return true;
  }

  if (method === 'GET' && url.pathname === '/v1/people') {
    const cooId = await ctx.peopleLookupActor(req);
    const q = (url.searchParams.get('q') ?? '').trim();
    json(res, 200, await ctx.dm.searchPeople(cooId, q));
    return true;
  }
  return false;
}
