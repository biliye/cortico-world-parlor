/** 网关问卦阁路由：问卦、红榜与解读已读回执（/v1/divination/*）。 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CooAccountDb, ParentAccount } from '../db/coo-account-db.ts';
import type { Db } from '../db/db.ts';
import type { DivinationDb } from '../db/divination-db.ts';
import { DIVINATION_NAME, DIVINATION_ROOM } from '../../protocol/divination-protocol.ts';
import { HttpError, json, readJson } from '../http/http.ts';
import type { RoomHost } from '../hosts/room-host.ts';
import { activeSeatForCoo } from '../db/room-seat-db.ts';
import type { WebPlayerDb } from '../db/web-player-db.ts';

export interface DivinationRouteContext {
  db: Db;
  coo: CooAccountDb;
  webPlayers: WebPlayerDb;
  divination: DivinationDb;
  hallId: string;
  cookieOf(req: IncomingMessage, name: string): string;
  host(roomId: string): Promise<RoomHost>;
  ensurePlayerCoo(account: ParentAccount, requested?: string): Promise<{ cooId: string; secret: string; name: string }>;
}

async function resolveAccount(req: IncomingMessage, ctx: DivinationRouteContext): Promise<ParentAccount | undefined> {
  const web = ctx.cookieOf(req, 'parlor_web');
  const session = web ? await ctx.webPlayers.session(web) : undefined;
  if (session) return session.account_id ? ctx.coo.byId(session.account_id) : undefined;
  const parent = ctx.cookieOf(req, 'parlor_parent');
  return parent ? (await ctx.coo.verifySession(parent))?.account : undefined;
}

export async function serveDivinationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  ctx: DivinationRouteContext,
  includeCoins: boolean,
): Promise<void> {
  res.setHeader('cache-control', 'no-store');
  const account = await resolveAccount(req, ctx);
  const identity = includeCoins ? { accountId: account?.id ?? null } : {};
  if (req.method === 'GET' && path === 'unread') {
    json(res, 200, { ...identity, canReceive: !!account, draw: account ? await ctx.divination.unread(account.id, includeCoins) : null });
    return;
  }
  if (req.method === 'GET' && path === 'room') {
    const { cast, draw, ...day } = await ctx.divination.today(account?.id, includeCoins);
    const coinDay = !!cast || !!(draw && 'coins' in draw);
    json(res, 200, { ...identity, ...day, canDraw: !!account && (includeCoins || !coinDay),
      // 已缓存的旧网页仍会读取 chat.length。
      chat: [], canChat: false,
      draw: !includeCoins && coinDay ? null : draw,
      ...(includeCoins ? { coinsAvailable: true, ...(cast ? { cast } : {}) } : {}),
    });
    return;
  }
  if (req.method === 'POST' && (path === 'draw' || path === 'seen')) {
    if (!account) throw new HttpError(401, '请先用家长身份进入茶馆');
    const body = await readJson(req);
    if (body.accountId !== undefined && body.accountId !== account.id) {
      throw new HttpError(409, '家长账号已切换，请重试');
    }
    if (path === 'seen') {
      await ctx.divination.seen(account.id, body.id);
      json(res, 200, { ok: true });
      return;
    }
    const { view, letter } = await ctx.divination.draw(account, body, ctx.hallId, async () => {
      const existing = await ctx.coo.playerCooOf(account.id);
      const name = account.displayName || '家长';
      if (existing) return { id: existing, name: await ctx.coo.cooDisplayName(existing) || name };
      const player = await ctx.ensurePlayerCoo(account, name);
      return { id: player.cooId, name: player.name };
    });
    if (body.method === undefined && (view.cast || (view.draw && 'coins' in view.draw))) {
      throw new HttpError(409, '今天已经选择摇铜钱，请刷新页面查看');
    }
    if (letter) {
      try {
        const target = await activeSeatForCoo(ctx.db, account.cooId);
        if (target) {
          await (await ctx.host(target.roomId)).whisperNotice('system-owner', DIVINATION_NAME, target,
            letter.text, { seq: letter.seq, ts: letter.ts, room: DIVINATION_ROOM, action: letter.action });
        }
      } catch { /* 在线提醒失败时，卦签和来信已在同一事务提交。 */ }
    }
    json(res, 200, view);
    return;
  }
  throw new HttpError(404, '没有这个问卦阁接口');
}
