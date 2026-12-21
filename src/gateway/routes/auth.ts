import type { ActivityActor } from '../db/activity-hall-db.ts';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isCooId, isCooSecret } from '../../protocol/ledger.ts';
import { messageOf } from '../../protocol/error-message.ts';
import { AccountCreationRateError, type ParentAccount } from '../db/coo-account-db.ts';
import { withTransaction } from '../db/db.ts';
import { cooSeatName, customSeatName, MAX_DISPLAY_NAME, normalizeDisplayName, truncateDisplayName } from '../../protocol/display-name.ts';
import { GLOBAL_HEADER, identityOrigin, identityRequest, type GlobalPerson } from '../../protocol/identity-protocol.ts';
import { HostError } from '../hosts/room-host.ts';
import { bearer, clientIpRateKey, headerValue, HttpError, json, readJson } from '../http/http.ts';
import { SlidingRateLimit } from '../http/rate-limit.ts';
import { activeSeatForCoo, hashSeatToken, seatByTokenHash } from '../db/room-seat-db.ts';
import type { ParentRouteContext } from './gateway-parent.ts';
import { HOUR_MS, cookieOf, historyQuery, seatOfRow } from '../server-support.ts';
import type { WorldServerContext } from '../world-server.ts';

/** Coo 身份：缺行就自动注册；secret 不匹配拒绝。 */
export function audienceUrl(this: WorldServerContext): string { return this.publicUrl ?? this.baseUrl; }

export function authorityUrl(this: WorldServerContext): string { return this.identityAuthority === 'self' ? this.audienceUrl() : this.identityAuthority!; }

export async function identityRoute(this: WorldServerContext, req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void> {
  if (!this.identityAuthority || this.identityAuthority !== 'self') throw new HttpError(404, '此服务器不是统一身份服务');
  if (method !== 'POST') throw new HttpError(405, '需要 POST');
  const body = await readJson(req);
  if (path === '/v1/identity/session') {
    if (!this.identityRates.take(this.requestIpRateKey(req), this.now())) throw new HttpError(429, '身份请求太频繁，请稍后重试');
    try {
      const audience = identityOrigin(String(body.audience ?? ''));
      let cooId = String(body.cooId ?? ''), secret = String(body.cooSecret ?? ''), name: string;
      let kind: 'pet' | 'human' = body.kind === 'human' ? 'human' : 'pet';
      if (body.useParent === true && cookieOf(req, 'parlor_parent')) {
        if (headerValue(req, 'origin') !== this.audienceUrl()) throw new HttpError(403, '来源不对');
        const parent = await this.parentSession(req);
        if (parent.webSessionHash) throw new HttpError(403, '请通过会馆账号入口下场');
        const player = await this.ensurePlayerCoo(parent.account);
        cooId = player.cooId; secret = player.secret; name = player.name; kind = 'human';
      } else {
        name = kind === 'pet' ? cooSeatName(body.name) : customSeatName(body.name);
      }
      const person = await this.registry.enroll(cooId, secret, name, kind);
      json(res, 200, await this.registry.issue(person, audience));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(403, messageOf(error));
    }
    return;
  }
  if (path === '/v1/identity/verify') {
    const person = await this.registry.verify(headerValue(req, GLOBAL_HEADER), String(body.audience ?? ''));
    if (!person) throw new HttpError(401, '身份通行证无效、已过期或目标不匹配');
    json(res, 200, { person }); return;
  }
  throw new HttpError(404, '没有这个身份接口');
}

export async function prepareIdentity(this: WorldServerContext, req: IncomingMessage): Promise<void> {
  if (!this.identityAuthority) throw new HttpError(401, '此服务器不支持统一身份');
  const token = headerValue(req, GLOBAL_HEADER);
  let person: GlobalPerson | null;
  try {
    person = this.identityAuthority === 'self' ? await this.registry.verify(token, this.audienceUrl())
      : (await identityRequest<{ person: GlobalPerson }>(this.authorityUrl(), '/v1/identity/verify', { audience: this.audienceUrl() }, token)).person;
  } catch { throw new HttpError(401, '无法验证统一身份，请重试'); }
  if (!person || !isCooId(person.cooId) || !/^[a-z0-9_-]{8,64}$/.test(person.handle)
    || !['pet','human'].includes(person.kind)) throw new HttpError(401, '统一身份无效');
  const existing = await this.coo.findCoo(person.cooId);
  if (existing?.status === 'disabled') throw new HttpError(403, '身份已在本服务器停用');
  await withTransaction(this.db, async () => {
    await this.db.prepare(`INSERT INTO coos(id,kind,display_name,created_at,last_seen_at) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,last_seen_at=excluded.last_seen_at`)
      .run(person!.cooId, person!.kind, truncateDisplayName(normalizeDisplayName(person!.name), MAX_DISPLAY_NAME), this.now(), this.now());
    await this.db.prepare('INSERT INTO global_handles(coo_id,handle) VALUES (?,?) ON CONFLICT(coo_id) DO UPDATE SET handle=excluded.handle')
      .run(person!.cooId, person!.handle);
  });
  this.verifiedPeople.set(req, person);
}

export async function cooAuth(this: WorldServerContext, req: IncomingMessage, name = '', allowSeat = true): Promise<string> {
  const seatToken = bearer(req);
  if (seatToken && allowSeat) {
    const seat = await seatByTokenHash(this.db, hashSeatToken(seatToken));
    if (seat && seat.releasedAt === null) return seat.cooId;
  }
  const global = this.verifiedPeople.get(req);
  if (global) return global.cooId;
  const cooId = headerValue(req, 'x-parlor-coo').trim();
  const secret = headerValue(req, 'x-parlor-coo-secret').trim();
  if (!isCooId(cooId) || !isCooSecret(secret)) throw new HttpError(400, '账本身份格式不对');
  if (this.identityAuthority && this.identityAuthority !== 'self') throw new HttpError(401, '请使用统一身份通行证');
  const claim = await this.coo.claimIdentity(cooId, secret);
  if (claim === 'mismatch') throw new HttpError(403, '这个账本身份已经被占用了');
  if (claim === 'invalid') {
    const created = await this.coo.registerCoo(cooId, secret, 'pet', name);
    if (created === 'mismatch') throw new HttpError(403, '这个账本身份已经被占用了');
    if (created !== 'ok') throw new HttpError(400, '账本身份格式不对');
  }
  if (this.identityAuthority === 'self') await this.registry.enroll(cooId, secret, name);
  return cooId;
}

export async function identify(this: WorldServerContext, req: IncomingMessage): Promise<string | null> {
  const global = this.verifiedPeople.get(req);
  if (global) return global.cooId;
  const cooId = headerValue(req, 'x-parlor-coo').trim();
  const secret = headerValue(req, 'x-parlor-coo-secret').trim();
  if (this.identityAuthority && this.identityAuthority !== 'self') return null;
  if (!isCooId(cooId) || !isCooSecret(secret)) return null;
  return await this.coo.claimIdentity(cooId, secret) === 'ok' ? cooId : null;
}

/** 网页用席位令牌也能看目录/大厅；Coo 客户端仍用身份头。 */
export async function cooOrSeat(this: WorldServerContext, req: IncomingMessage): Promise<string> {
  const direct = await this.identify(req);
  if (direct) return direct;
  const token = bearer(req);
  if (!token) throw new HttpError(401, '缺少身份');
  const seat = await seatByTokenHash(this.db, hashSeatToken(token));
  if (!seat || seat.releasedAt !== null) throw new HttpError(401, '席位令牌无效或已经离开');
  return seat.cooId;
}

export async function supportActor(this: WorldServerContext, req: IncomingMessage, url: URL): Promise<string> {
  switch (url.searchParams.get('as')) {
    case 'parent':
      return (await this.parentSession(req)).account.cooId;
    case 'web': {
      const session = await this.webPlayers.session(cookieOf(req, 'parlor_web'));
      if (!session) throw new HttpError(401, '会馆登录已失效，请重新登录');
      return session.coo_id;
    }
    default:
      return this.cooOrSeat(req);
  }
}

export async function activityActor(this: WorldServerContext, req: IncomingMessage, asParent: boolean): Promise<ActivityActor> {
  if (asParent) return { role: 'parent', id: (await this.parentSession(req)).account.id };
  if (this.verifiedPeople.has(req) || headerValue(req, 'x-parlor-coo') || headerValue(req, 'x-parlor-coo-secret')) {
    const id = await this.identify(req);
    const coo = id ? await this.coo.findCoo(id) : undefined;
    if (coo?.kind === 'pet' && coo.status === 'active') return { role: 'coo', id: coo.id };
    throw new HttpError(401, '请先用 Coo 身份连接茶室');
  }
  const web = cookieOf(req, 'parlor_web');
  const session = web ? await this.webPlayers.session(web) : undefined;
  if (session?.account_id) {
    const account = await this.coo.byId(session.account_id);
    if (account?.status === 'active') return { role: 'parent', id: account.id };
    throw new HttpError(401, '请先用家长账号登录茶室');
  }
  const { account } = await this.parentSession(req);
  return { role: 'parent', id: account.id };
}

export async function leaveOwnSeat(this: WorldServerContext, cooId: string, body: Record<string, unknown>): Promise<{ ok: true; left: boolean }> {
  const expectedSeatId = body.seatId;
  if (typeof expectedSeatId !== 'string' || !expectedSeatId) throw new HttpError(400, '请先获取当前席位');
  const seat = await activeSeatForCoo(this.db, cooId);
  if (!seat) return { ok: true, left: false };
  if (seat.id !== expectedSeatId) throw new HttpError(409, '席位已变化，请刷新后再离开');
  try {
    await (await this.host(seat.roomId)).leave(cooId, expectedSeatId);
  } catch (error) {
    if (!(error instanceof HostError) || error.code !== 'not_found') throw error;
    if (await activeSeatForCoo(this.db, cooId)) throw new HttpError(409, '席位已变化，请刷新后再离开');
    return { ok: true, left: false };
  }
  this.pokeClock();
  return { ok: true, left: true };
}

export async function seatAuth(this: WorldServerContext, req: IncomingMessage, roomId: string, tokenOverride?: string) {
  const token = tokenOverride ?? bearer(req);
  if (!token) throw new HttpError(401, '缺少席位令牌');
  try {
    return await (await this.host(roomId)).seatByToken(token);
  } catch (error) {
    if (error instanceof HostError) throw new HttpError(401, error.message);
    throw error;
  }
}

export function checkInvite(this: WorldServerContext, req: IncomingMessage, body: Record<string, unknown>): void {
  if (!this.inviteCode) return;
  const invite = headerValue(req, 'x-parlor-invite').trim() || String(body.invite ?? '');
  if (invite !== this.inviteCode) throw new HttpError(403, '邀请码不对');
}

export function checkOperator(this: WorldServerContext, req: IncomingMessage): void {
  if (!this.operatorHash) throw new HttpError(503, '运营入口尚未配置');
  const hash = createHash('sha256').update(bearer(req)).digest();
  if (!timingSafeEqual(hash, this.operatorHash)) throw new HttpError(403, '运营钥匙不对');
}

export function checkWebRate(this: WorldServerContext, limiter: SlidingRateLimit, key: string): void {
  if (!limiter.take(key, this.now())) {
    throw new HttpError(429, '请求太频繁，请稍后再试');
  }
}

export function requestIpRateKey(this: WorldServerContext, req: IncomingMessage): string {
  return clientIpRateKey(req, this.trustLoopbackProxy);
}

export function ensureAccount(this: WorldServerContext, req: IncomingMessage, cooId: string, displayName?: string) {
  return this.coo.ensureAccount(cooId, displayName, () => {
    if (!this.newAccountIpRates.take(this.requestIpRateKey(req), this.now())) throw new AccountCreationRateError();
  });
}

export async function desktopParent(this: WorldServerContext, req: IncomingMessage): Promise<ParentAccount> {
  // 只认 Coo 自己的身份凭证。浏览器里的玩家席位令牌不能管理孩子绑定的账号。
  const cooId = await this.identify(req);
  const account = cooId ? await this.coo.byCooId(cooId) : undefined;
  if (!account || account.status !== 'active') throw new HttpError(401, '请先用 Coo 连接会馆并建立家长账户');
  return account;
}

export function webCookie(this: WorldServerContext, token: string, expiresAt = 0): string {
  const secure = this.audienceUrl().startsWith('https:') ? '; Secure' : '';
  const maxAge = Math.max(0, Math.ceil((expiresAt - this.now()) / 1000));
  return `parlor_web=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

export function requireWebPost(this: WorldServerContext, req: IncomingMessage, { allowSameOriginEmpty = false } = {}): void {
  const origin = headerValue(req, 'origin');
  const site = headerValue(req, 'sec-fetch-site');
  const host = headerValue(req, 'host');
  const directOrigin = `http://${host}`;
  // 直连 HTTP 使用浏览器访问的 Host。反代部署仍以公开源为准。
  const expectedOrigin = this.publicUrl ?? (host && !/[\s/\\@?#,]/.test(host) && URL.canParse(directOrigin)
    ? new URL(directOrigin).origin : '');
  if (!expectedOrigin || (origin && origin !== expectedOrigin) || site === 'cross-site') {
    throw new HttpError(403, '请从会馆页面提交');
  }
  const contentType = headerValue(req, 'content-type');
  if (/^application\/json(?:\s*;|$)/i.test(contentType)) return;
  // 已打开的旧家长页会发空 POST，只兼容带同源信息的这类请求。
  const length = headerValue(req, 'content-length');
  if (allowSameOriginEmpty && !contentType && (!length || length === '0') && !headerValue(req, 'transfer-encoding')
    && (!site || site === 'same-origin') && (origin === expectedOrigin || site === 'same-origin')) return;
  throw new HttpError(403, '请从会馆页面提交');
}

export function parentRouteContext(this: WorldServerContext): ParentRouteContext {
  return {
    archiveOnline: child => this.archiveRelay.online(child),
    db: this.db,
    coo: this.coo,
    webPlayers: this.webPlayers,
    registry: this.registry,
    now: this.now,
    defaultRoomId: this.defaultRoomId,
    identityAuthority: this.identityAuthority,
    authorityUrl: () => this.authorityUrl(),
    audienceUrl: () => this.audienceUrl(),
    cookieOf,
    parentCookie: (token, expiresAt) => this.parentCookie(token, expiresAt),
    clearParentCookie: () => this.clearParentCookie(),
    parentSession: (req) => this.parentSession(req),
    checkParentKeyRate: (req) => this.checkParentKeyRate(req),
    checkWebParentRate: (accountId) => this.checkWebRate(this.parentWebSessionRates, accountId),
    checkMobileCodeRate: (req) => this.checkWebRate(this.mobileCodeRedeemRates, this.requestIpRateKey(req)),
    checkMobileIssueRate: (accountId) => this.checkWebRate(this.mobileCodeIssueRates, accountId),
    desktopParent: (req) => this.desktopParent(req),
    requireWebPost: (req, options) => this.requireWebPost(req, options),
    ensureAccount: (req, cooId, displayName) => this.ensureAccount(req, cooId, displayName),
    ensurePlayerCoo: (account, requested) => this.ensurePlayerCoo(account, requested),
    enterPlayerRoom: (target, player, allowHallFallback) => this.enterPlayerRoom(target, player, allowHallFallback),
    leaveOwnSeat: (cooId, body) => this.leaveOwnSeat(cooId, body),
    host: (roomId) => this.host(roomId),
    onlineSeatIds: (roomId) => this.sseHub.onlineSeatIds(roomId),
    seatOfRow: (roomId, seat) => seatOfRow(this.db, roomId, seat),
    historyQuery,
  };
}

export function checkParentKeyRate(this: WorldServerContext, req: IncomingMessage): void {
  if (!this.parentKeyTimes.take(this.requestIpRateKey(req), this.now())) throw new HttpError(429, '试得太多了，过一会儿再试');
}

/** 只读校验单独计数：额度比家长登录宽，正常启动的设备不会互相挤掉。 */
export function checkOwnerKeyVerifyRate(this: WorldServerContext, req: IncomingMessage): void {
  if (!this.ownerKeyVerifyTimes.take(this.requestIpRateKey(req), this.now())) throw new HttpError(429, '试得太多了，过一会儿再试');
}

export function parentCookie(this: WorldServerContext, token: string, expiresAt = this.now() + 30 * 24 * HOUR_MS): string {
  const secure = this.audienceUrl().startsWith('https:') ? '; Secure' : '';
  const maxAge = Math.max(0, Math.ceil((expiresAt - this.now()) / 1000));
  return `parlor_parent=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

export function clearParentCookie(this: WorldServerContext): string {
  const secure = this.audienceUrl().startsWith('https:') ? '; Secure' : '';
  return `parlor_parent=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`;
}

export async function parentSession(this: WorldServerContext, req: IncomingMessage) {
  const token = cookieOf(req, 'parlor_parent');
  const session = token ? await this.coo.verifySession(token) : null;
  if (!session) throw new HttpError(401, '家长会话已失效，请重新打开家长链接');
  return session;
}
