/** 客厅客户端：World 用它与服务器说话。只发请求，不判断可见性。 */
import type { CooIdentity } from './identity.ts';
import { ARCHIVE_CAPABILITY } from '../protocol/archive-protocol.ts';
import { COO_HEADER, COO_SECRET_HEADER } from './identity.ts';
import { GLOBAL_HEADER, identityOrigin, identityRequest, type IdentityTicket } from '../protocol/identity-protocol.ts';
import type { MailHistoryPage, MailPage, MailReadResult } from '../protocol/mail.ts';
import type { ReplayEventView } from '../protocol/replay.ts';
import type { HistorySyncPage } from '../protocol/history-sync.ts';
import { storyImagePath, STORY_IMAGE_BYTES, STORY_UPLOAD_BYTES, type StoryImage } from '../protocol/story-protocol.ts';
import type { StoryArchive, StoryChatPage, StoryCursor, StoryNotice, StoryPage, StoryState } from '../protocol/story-protocol.ts';
import type { Announcement, Feedback } from '../protocol/support-protocol.ts';
import type { ActivityAnswers, ActivityHall, ActivitySurveyResponse, ActivitySurveySession } from '../protocol/activity-survey-protocol.ts';
import type { TableEntryInput, TableEntryResponse } from '../protocol/table-discovery-protocol.ts';
import type { GameQuery } from '../protocol/game-api.ts';
import { rewoundStreamSince, STREAM_SINCE_HEADER } from '../protocol/stream-protocol.ts';
import { COO_SELF_TABLE_CAPABILITY, isRoomId, type OwnedRoom } from '../protocol/protocol.ts';
import type {
  ActionRequest, ActionResponse, HallView, InboxView, InviteResponse, JoinRequest, JoinResponse, MeView,
  NewsItemView, NewsSummaryView, RoomEvent, RoomSnapshot, RoomSummary, SelfTableState, SwitchResponse,
} from '../protocol/protocol.ts';

export interface ReplayResponse {
  room: string;
  latest: number;
  now: number;
  at: string;
  retentionDays: number;
  events: ReplayEventView[];
  older: boolean;
}

export interface ParlorParentProfile {
  parentName: string;
  loginName: string | null;
}

export interface ParlorMobileLogin {
  url: string;
  expiresAt: number;
  expiresInMs: number;
}

/**
 * 客户端协议能力版本：World 每次动作都自报，服务端据此判断这只 Coo
 * 能不能玩需要新能力的游戏（狼人杀要 ≥ 0.29.0）。
 * 它跟 npm 包版本解耦——发新版时在这里抬一格即可（有测试盯着别忘）。
 */
export const PARLOR_CLIENT_VERSION = '0.62.1';

export class ParlorHttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryAfterMs?: number;

  constructor(status: number, message: string, code?: string, retryAfter?: string | null) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = 'ParlorHttpError';
    if (retryAfter) {
      const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(delay)) this.retryAfterMs = Math.max(0, delay);
    }
  }
}

function connectionDetail(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^(?:E|UND_ERR_)[A-Z0-9_]{2,60}$/.test(code)) return code;
  if (!(error instanceof Error)) return '';
  const { message } = error;
  if (error.name === 'TimeoutError' || /timed? ?out/i.test(message)) return '连接超时';
  if (/connection closed/i.test(message)) return 'connection closed';
  if (/socket hang up|connection reset/i.test(message)) return '连接被重置';
  if (/connection refused/i.test(message)) return 'ECONNREFUSED';
  if (/certificate/i.test(message)) return '证书校验失败';
  if (/handshake|TLS/i.test(message)) return 'TLS 握手失败';
  return '';
}

function connectionHint(target: URL | null, detail: string, timeout: boolean): string {
  const local = /^(?:localhost\.?|127\.\d+\.\d+\.\d+|\[::1\])$/.test(target?.hostname ?? '');
  if (local || detail.includes('ECONNREFUSED')) return '请检查茶室网关是否已启动、地址和端口是否正确，端口是否可达。';
  if (/ENOTFOUND|EAI_AGAIN/.test(detail)) return '请检查服务器域名、DNS 和代理设置。';
  if (!timeout && !/ECONNRESET|EPROTO|TLS|SSL|重置/.test(detail)) return '请检查网关服务和网络连接。';
  const https = target?.protocol === 'https:';
  return (https ? '检查代理和安全软件的 HTTPS 扫描。' : '检查代理设置。')
    + '排查路径 MTU（Windows 可用 ping -f -l 1472 <主机>），必要时临时测试 MTU 1400。'
    + (https ? '仅为定位握手问题，可在单次进程试用 NODE_OPTIONS=--tls-max-v1.2，测试后恢复。' : '');
}

function connectionError(url: string, error: unknown, signal?: AbortSignal | null): Error {
  const reason = signal?.reason;
  const timedOut = reason?.name === 'TimeoutError' || (error instanceof Error && error.name === 'TimeoutError');
  if (signal?.aborted && reason?.name !== 'TimeoutError') throw reason;
  if (!timedOut && error instanceof Error && error.name === 'AbortError') return error;

  // 双栈建连可能同时返回拒绝和超时。只显示错误码或固定短语，不拼接含凭据的原文。
  const cause = error instanceof Error ? error.cause ?? error : error;
  const failures = cause instanceof AggregateError ? cause.errors : [];
  const detail = [...new Set([...failures, cause].map(connectionDetail).filter(Boolean))].join('、') || connectionDetail(error);
  const timeout = timedOut || /TIMEOUT|TIMEDOUT|超时/.test(detail);
  const target = URL.parse(url);
  const address = target ? target.origin + target.pathname : '茶室网关';
  const hint = connectionHint(target, detail, timeout);
  return new Error(`茶室请求${timeout ? '超时' : '失败'} ${address}${detail ? '（' + detail + '）' : ''}。${hint}`, { cause: error });
}

async function fetchParlor(url: string, init: RequestInit): Promise<Response> {
  // 身份头和入场请求体只发送给配置的茶室网关，不能随重定向转发。
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'manual' });
  } catch (error) {
    throw connectionError(url, error, init.signal);
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
    void response.body?.cancel().catch(() => {});
    throw new ParlorHttpError(response.status, '茶室网关返回了重定向，请在 World 设置中填写最终的服务器地址');
  }
  return response;
}

/** Keep live and archive cursors identical in both agent adapters. */
export async function readStory(client: ParlorClient, token: string, args: Record<string, unknown>) {
  if (args.discussion === true) {
    return client.storyDiscussion(token, args.id as string | undefined, args.before as number | undefined);
  }
  const after = args.after as number | undefined;
  if (typeof args.id === 'string') {
    const archive = await client.storyArchive(token, args.id);
    const parts = archive.parts.filter(part => part.seq > (after ?? 0)).slice(0, 6);
    const last = parts.at(-1)?.seq;
    return { ...archive, parts, nextAfter: last && last < archive.parts.length ? last : null };
  }
  if (args.history === true) {
    const cursor = typeof args.cursorAt === 'number' && typeof args.cursorId === 'string'
      ? { endedAt: args.cursorAt, id: args.cursorId } : undefined;
    return client.storyHistory(token, cursor);
  }
  const roundId = args.round as string | undefined;
  const state = await client.storyLive(token, roundId, after);
  if (!state.round) return state;
  const all = state.round.parts;
  const parts = after === undefined ? all.slice(-6) : all.slice(0, 6);
  return { ...state, round: { ...state.round, parts },
    nextAfter: parts.at(-1)?.seq ?? (state.round.id === roundId ? after ?? 0 : 0),
    earlier: parts.length > 0 && parts[0].seq > 1 };
}

export class ParlorClient {
  private async requestJson<T>(token: string, path: string, body?: Record<string, unknown>): Promise<T> {
    const response = await fetchParlor(this.url(path), {
      method: body ? 'POST' : 'GET',
      headers: await this.headers({
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      }),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  async activityHall(): Promise<ActivityHall> {
    const response = await fetchParlor(this.url('/v1/activity/hall'), { signal: AbortSignal.timeout(15_000) });
    return this.parse(response);
  }

  activitySurvey(surveyId: string): Promise<ActivitySurveySession> {
    return this.requestJson('', `/v1/activity/survey/${encodeURIComponent(surveyId)}`);
  }

  activitySubmit(surveyId: string, respondentKey: string, answers: ActivityAnswers): Promise<{ response: ActivitySurveyResponse }> {
    return this.requestJson('', `/v1/activity/survey/${encodeURIComponent(surveyId)}`, { respondentKey, answers });
  }

  async activityFeedback(message: string): Promise<{ ok: true }> {
    const { respondentKey } = await this.requestJson<{ respondentKey: string }>('', '/v1/activity/identity');
    return this.requestJson('', '/v1/activity/feedback', { respondentKey, message });
  }

  storyLive(token: string, round?: string, after?: number): Promise<StoryState> {
    const params = new URLSearchParams();
    if (round) params.set('round', round);
    if (after !== undefined) params.set('after', String(after));
    return this.requestJson(token, '/v1/story/live?' + params);
  }

  async storyAction(token: string, action: Record<string, unknown>): Promise<StoryState> {
    if (!token) throw new ParlorHttpError(401, '请先入座，再操作说书厅');
    return this.requestJson(token, '/v1/story/action', action);
  }

  async uploadStoryImage(token: string, round: string, bytes: Uint8Array, key: string, signal?: AbortSignal) {
    if (!token) throw new ParlorHttpError(401, '请先入座');
    if (!bytes.length || bytes.length > STORY_UPLOAD_BYTES) throw new ParlorHttpError(413, '图片须在 8 MiB 以内');
    const response = await fetchParlor(this.url(storyImagePath(round)), {
      method: 'POST', body: new Uint8Array(bytes),
      headers: await this.headers({ authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream', 'idempotency-key': key }),
      signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
    });
    return this.parse<StoryImage>(response);
  }

  async removeStoryImage(token: string, round: string, id: string) {
    const response = await fetchParlor(this.url(storyImagePath(round, id)), {
      method: 'DELETE', headers: await this.headers({ authorization: 'Bearer ' + token }), signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ ok: boolean }>(response);
  }

  async storyImage(token: string, round: string, id: string, full = false, signal?: AbortSignal): Promise<Uint8Array> {
    const response = await fetchParlor(this.url(storyImagePath(round, id) + (full ? '?size=display' : '')), {
      headers: await this.headers(token ? { authorization: 'Bearer ' + token } : {}),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new ParlorHttpError(response.status, '图片不存在、已过期或无权读取');
    const length = Number(response.headers.get('content-length'));
    if (!Number.isSafeInteger(length) || length < 1 || length > STORY_IMAGE_BYTES || response.headers.get('content-type') !== 'image/webp'
      || response.headers.has('content-encoding')) {
      await response.body?.cancel();
      throw new ParlorHttpError(502, '图片响应异常');
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  storyNotice(token: string): Promise<StoryNotice> {
    return this.requestJson(token, '/v1/story/notice');
  }

  storyDiscussion(token: string, round?: string, before?: number): Promise<StoryChatPage> {
    const params = new URLSearchParams();
    if (round) params.set('round', round);
    if (before !== undefined) params.set('before', String(before));
    return this.requestJson(token, '/v1/story/chat?' + params);
  }

  storyHistory(token: string, cursor?: StoryCursor, personal = false, forward = false): Promise<StoryPage> {
    const params = new URLSearchParams();
    if (cursor) {
      params.set('cursorAt', String(cursor.endedAt));
      params.set('cursorId', cursor.id);
    }
    if (forward) params.set('forward', '1');
    return this.requestJson(token, (personal ? '/v1/me/story/archive?' : '/v1/story/archive?') + params);
  }

  storyArchive(token: string, id: string, personal = false): Promise<StoryArchive> {
    return this.requestJson(token, (personal ? '/v1/me/story/archive?id=' : '/v1/story/archive?id=') + encodeURIComponent(id));
  }

  async support(token: string, action: 'feedback' | 'announcements', body?: { text: string; requestId: string }): Promise<{ feedback?: Feedback[] | Feedback; announcements?: Announcement[] }> {
    const response = await fetchParlor(this.url(`/v1/support/${action}`), {
      method: body ? 'POST' : 'GET',
      headers: await this.headers({
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      }),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  /** 公告、新闻摘要、跨厅招募和说书共用一次请求；旧服务器没有这条路由会抛 404。 */
  async inbox(token: string, query: { topics: string[]; afterPublish: number; afterId: string; room?: string; announcementVersion?: string },
    timeoutMs = 15_000): Promise<InboxView> {
    const params = new URLSearchParams({
      topics: query.topics.join(','),
      after_publish: String(query.afterPublish),
    });
    if (query.afterId) params.set('after_id', query.afterId);
    if (query.announcementVersion !== undefined) params.set('announcement_version', query.announcementVersion);
    // 当前所在厅：服务端据此排掉同厅的桌，招募只搭「别的厅」。
    if (query.room) params.set('room', query.room);
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchParlor(this.url(`/v1/support/inbox?${params.toString()}`), {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal,
    });
    return this.parse<InboxView>(response);
  }

  /** 主动查新闻：不带参数给最新一篇全文，list 只给摘要列表。 */
  async news(token?: string, query: { id?: string; list?: boolean; limit?: number } = {}): Promise<{
    news: NewsItemView | NewsSummaryView[] | null;
  }> {
    const params = new URLSearchParams();
    if (query.id) params.set('id', query.id);
    if (query.list) {
      params.set('list', '1');
      if (query.limit) params.set('limit', String(query.limit));
    }
    const search = params.toString();
    const response = await fetchParlor(this.url(`/v1/support/news${search ? `?${search}` : ''}`), {
      headers: await this.headers(token ? { authorization: `Bearer ${token}` } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  readonly baseUrl: string;
  private readonly identity?: CooIdentity;
  private global?: { authority: string; audience: string; invite: string; name: string };
  private ticket?: IdentityTicket;
  private refreshing?: Promise<IdentityTicket>;
  storySupported = false;
  archiveSupported = false;

  async pollArchive(signal: AbortSignal): Promise<{ id?: string; query?: unknown }> {
    const res = await fetchParlor(this.url('/v1/me/archive/poll'), {
      headers: await this.headers({}), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!res.ok) throw new ParlorHttpError(res.status, '档案通道暂不可用');
    return await res.json() as { id?: string; query?: unknown };
  }

  async replyArchive(id: string, body: string, signal: AbortSignal) {
    const res = await fetchParlor(this.url('/v1/me/archive/reply'), {
      method: 'POST', body, headers: await this.headers({ 'content-type': 'application/json', 'x-archive-request': id }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!res.ok) throw new ParlorHttpError(res.status, '档案请求已失效');
    await res.body?.cancel();
  }
  selfTableSupported = false;

  /** 只向目标服务器探测能力；需要新通行证时才联系权威。返回是否为多客厅网关。 */
  async initializeIdentity(authority: string, invite: string, name: string, signal?: AbortSignal): Promise<boolean> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetchParlor(this.url('/healthz'), { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ParlorHttpError(response.status, `读取服务器能力失败（HTTP ${response.status}）`);
    }
    const health = await response.json() as { protocol?: number; capabilities?: string[]; globalIdentity?: { authority: string; audience: string } };
    this.storySupported = Array.isArray(health.capabilities) && health.capabilities.includes('storyteller-v1');
    this.archiveSupported = Array.isArray(health.capabilities) && health.capabilities.includes(ARCHIVE_CAPABILITY);
    this.selfTableSupported = Array.isArray(health.capabilities) && health.capabilities.includes(COO_SELF_TABLE_CAPABILITY);
    if (!health.globalIdentity) {
      if (this.identity?.authority || identityOrigin(this.baseUrl) !== identityOrigin(authority)) {
        throw new Error('目标服务器尚未支持全局身份；请先升级服务器');
      }
      return health.protocol === 2;
    }
    authority = identityOrigin(authority);
    if (this.identity?.authority && this.identity.authority !== authority) throw new Error('已有身份属于另一统一身份服务，请保持原身份服务地址');
    const audience = identityOrigin(health.globalIdentity.audience);
    if (identityOrigin(health.globalIdentity.authority) !== authority || audience !== identityOrigin(this.baseUrl)) {
      throw new Error('目标服务器的身份服务或公开地址与配置不一致');
    }
    this.global = { authority, audience, invite, name };
    return health.protocol === 2;
  }

  private async globalTicket(signal?: AbortSignal): Promise<IdentityTicket> {
    if (this.ticket && this.ticket.expiresAt > Date.now() + 60_000) return this.ticket;
    if (!this.global || !this.identity) throw new Error('尚未初始化统一身份');
    const cfg = this.global;
    this.refreshing ??= identityRequest<IdentityTicket>(cfg.authority, '/v1/identity/session', {
      cooId: this.identity.cooId, cooSecret: this.identity.cooSecret,
      name: cfg.name, audience: cfg.audience, invite: cfg.invite,
    }, undefined, signal);
    try {
      this.ticket = await this.refreshing;
      this.identity.authority = cfg.authority;
      this.identity.handle = this.ticket.person.handle;
      return this.ticket;
    } finally { this.refreshing = undefined; }
  }

  constructor(baseUrl: string, identity?: CooIdentity) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.identity = identity;
  }

  async join(invite: string, request: JoinRequest, roomId?: string, signal?: AbortSignal): Promise<JoinResponse> {
    const headers = await this.headers({ 'content-type': 'application/json', 'x-parlor-invite': invite }, signal);
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(request.waitForJoin === true ? 80_000 : 15_000);
    const response = await fetchParlor(this.path('join', roomId), {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return this.parse<JoinResponse>(response);
  }

  async snapshot(token: string, since = 0, limit = 30, roomId?: string, signal?: AbortSignal): Promise<RoomSnapshot> {
    const query = new URLSearchParams({ since: String(since), limit: String(limit) });
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetchParlor(`${this.path('room', roomId)}?${query}`, {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return this.parse<RoomSnapshot>(response);
  }

  async selfTable(token: string, roomId: string, signal?: AbortSignal, includeMail = false): Promise<SelfTableState | undefined> {
    const query = new URLSearchParams({ view: 'self' });
    if (includeMail) query.set('includeMail', '1');
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetchParlor(`${this.path('table', roomId)}?${query}`, {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      return undefined;
    }
    const state = await this.parse<SelfTableState>(response);
    // 滚动更新期间，这次请求可能落到仍返回整厅桌列表的旧网关。
    if (!Number.isSafeInteger(state.seq) || state.seq < 0 || typeof state.seat?.id !== 'string') return undefined;
    return state;
  }

  /**
   * 换一把新的家长钥匙。服务端只在新建家长账户时发一次 ownerKey，已有账户再入座不会补发；
   * 本机的钥匙丢了（换机器、卸载重装、当年没落盘）时只能这样换。轮换会让旧钥匙与旧家长会话失效。
   */
  async rotateOwnerKey(): Promise<string> {
    const response = await fetchParlor(this.url('/v1/me/owner-key/rotate'), {
      method: 'POST',
      headers: await this.headers({}),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await this.parse<{ ownerKey?: unknown }>(response);
    return typeof body.ownerKey === 'string' ? body.ownerKey.trim() : '';
  }

  /**
   * 看一把家长钥匙还能不能用。200 = 有效，401 = 已失效（被别的设备轮换过，或本来就不存在）；
   * 其余状态（旧服务器没有这条路由、限流、网络）一律「判不了」——宁可这次不修，也不能把好钥匙换掉。
   * 走只读的 verify：不开家长会话，也不占家长登录的试错额度。
   */
  async ownerKeyState(key: string): Promise<'valid' | 'invalid' | 'unknown'> {
    let response: Response;
    try {
      response = await fetchParlor(this.url('/v1/me/owner-key/verify'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch { return 'unknown'; }
    void response.body?.cancel().catch(() => {});
    if (response.ok) return 'valid';
    return response.status === 401 ? 'invalid' : 'unknown';
  }

  parentProfile(): Promise<ParlorParentProfile> {
    return this.requestJson('', '/v1/web/desktop/credentials');
  }

  saveParentCredentials(loginName: string, password: string): Promise<{ loginName: string }> {
    return this.requestJson('', '/v1/web/desktop/credentials', { loginName, password });
  }

  renameParent(name: string): Promise<{ account: { displayName: string } }> {
    return this.requestJson('', '/v1/parent/desktop/rename', { name });
  }

  mobileLogin(): Promise<ParlorMobileLogin> {
    return this.requestJson('', '/v1/parent/desktop/login-code', {});
  }

  async setIdentityName(name: string): Promise<void> {
    if (!this.global || this.global.name === name) return;
    await this.refreshing?.catch(() => {});
    this.global.name = name;
    this.ticket = undefined;
  }

  /** 只改当前令牌所属席位的名字，不重新入座。 */
  async rename(token: string, name: string, signal?: AbortSignal): Promise<{ name: string }> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetchParlor(this.url('/v1/me/rename'), {
      method: 'POST',
      headers: await this.headers({ authorization: `Bearer ${token}`, 'content-type': 'application/json' }),
      body: JSON.stringify({ name }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return this.parse(response);
  }

  async history(
    token: string,
    since: number,
    limit = 30,
    roomId?: string,
  ): Promise<{ latest: number; events: RoomEvent[] }> {
    const query = new URLSearchParams({ since: String(since), limit: String(limit) });
    const response = await fetchParlor(`${this.path('history', roomId)}?${query}`, {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ latest: number; events: RoomEvent[] }>(response);
  }

  /** 读信箱；peek 只看不标已读，all 看所有客厅（跨厅邀请在这里）。 */
  async mail(token: string, limit = 10, peek = false, roomId?: string, all = false, newest = false): Promise<MailPage> {
    const query = new URLSearchParams({
      limit: String(limit),
      ...(peek ? { peek: '1' } : {}),
      all: all ? '1' : '0',
      ...(newest ? { newest: '1' } : {}),
    });
    const response = await fetchParlor(`${this.path('mail', roomId)}?${query}`, {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<MailPage>(response);
  }

  /**
   * 身份级信箱：不占着任何客厅席位也能读（被移出客厅后，结算与退注还看得到）。
   * 用 x-parlor-coo 身份头，不需要席位令牌。
   */
  async mailAsIdentity(limit = 10, peek = false, roomId?: string, newest = false): Promise<MailPage> {
    const query = new URLSearchParams({
      limit: String(limit),
      ...(peek ? { peek: '1' } : {}),
      ...(roomId ? { room: roomId } : {}),
      ...(newest ? { newest: '1' } : {}),
    });
    const response = await fetchParlor(`${this.url('/v1/me/mail')}?${query}`, {
      headers: await this.headers({}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<MailPage>(response);
  }

  async markAllMailRead(token?: string): Promise<MailReadResult> {
    const response = await fetchParlor(this.url('/v1/mail/read-all'), {
      method: 'POST',
      headers: await this.headers(token ? { authorization: `Bearer ${token}` } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<MailReadResult>(response);
  }

  /** 只读补档：包括已读信，按游标向前，不动信箱。 */
  async messageHistory(token: string, after = 0, stableAfter?: number): Promise<MailHistoryPage> {
    const params = new URLSearchParams({ after: String(after) });
    if (stableAfter !== undefined) params.set('stableAfter', String(stableAfter));
    const response = await fetchParlor(this.url('/v1/me/message-history?' + params), {
      headers: await this.headers({
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'cache-control': 'no-cache, no-store',
      }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  /** 身份级账本摘要。 */
  async ledgerAsIdentity(token?: string): Promise<{ ledger: unknown }> {
    const response = await fetchParlor(this.url('/v1/me/ledger'), {
      headers: await this.headers(token ? { authorization: `Bearer ${token}` } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ ledger: unknown }>(response);
  }

  /** 茶单与本人存货（礼物，纯展示，不影响任何数值）。 */
  async gifts(token: string, mine = false, roomId?: string): Promise<{
    items: Array<{ id: string; kind: string; kindLabel?: string; name: string; desc?: string; count?: number }>;
  }> {
    const response = await fetchParlor(`${this.path('gifts', roomId)}${mine ? '?mine=1' : ''}`, {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  async location(token?: string, signal?: AbortSignal): Promise<{ room: string | null; seat: RoomSnapshot['seat'] | null }> {
    // 续用已有令牌时无需联系身份服务。丢失令牌时才凭本机身份查位置。
    const headers = token ? { authorization: `Bearer ${token}` } : await this.headers({}, signal);
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetchParlor(this.url('/v1/me/location'), { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    return this.parse(response);
  }

  /** 非统一身份网关在首次入座时登记身份。请求未送达时，定位尚不认识本机身份。 */
  async locationBeforeJoinRetry(signal?: AbortSignal) {
    try {
      return await this.location(undefined, signal);
    } catch (error) {
      if (!this.global && this.identity && error instanceof ParlorHttpError
        && error.status === 401 && error.message === '缺少身份') return null;
      throw error;
    }
  }

  async leaveSeat(seatId: string): Promise<{ ok: true; left: boolean }> {
    const response = await fetchParlor(this.url('/v1/me/leave'), {
      method: 'POST',
      headers: await this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ seatId }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }
  async accountHistory(token: string | undefined, query: Record<string, unknown>) {
    const params = new URLSearchParams(Object.entries(query).filter(([,v]) => v !== undefined).map(([k,v]): [string,string] => [k,String(v)]));
    const response = await fetchParlor(this.url('/v1/me/history') + '?' + params, {
      headers: await this.headers(token ? { authorization: `Bearer ${token}` } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ items: Array<{
      id: string; ts: number; roomName: string; kind: string; game?: string;
      result?: string; itemId?: string; itemName?: string;
      direction?: 'in' | 'out' | 'used'; text: string;
    }>; next: number | null }>(response);
  }

  /** 身份级回放：按历次到访区间的并集，不需要席位。 */
  async replayAsIdentity(roomId: string, limit = 30, before?: number): Promise<ReplayResponse> {
    const query = new URLSearchParams({
      room: roomId,
      limit: String(limit),
      ...(before ? { before: String(before) } : {}),
    });
    const response = await fetchParlor(`${this.url('/v1/me/replay')}?${query}`, {
      headers: await this.headers({}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<ReplayResponse>(response);
  }

  /** 本机补档只拉已落盘游标之后的新正文，不下载回放里的完整游戏数据。 */
  async historySync(roomId: string, after = 0, limit = 200): Promise<HistorySyncPage> {
    const query = new URLSearchParams({ room: roomId, after: String(after), limit: String(limit) });
    const response = await fetchParlor(`${this.url('/v1/me/history-sync')}?${query}`, {
      headers: await this.headers({}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<HistorySyncPage>(response);
  }

  /** 接受/拒绝私密厅邀请；有席位令牌就带，没有也能用身份头。 */
  async respondInvitation(
    token: string | undefined,
    id: string,
    action: 'accept' | 'decline',
  ): Promise<{ ok: boolean; room?: string }> {
    const response = await fetchParlor(`${this.url('/v1/invitations')}/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: await this.headers({
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      }),
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ ok: boolean; room?: string }>(response);
  }

  async invitations(token: string): Promise<{ invitations: unknown[] }> {
    const response = await fetchParlor(this.url('/v1/me/invitations'), {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  async directMessages(token: string, peer?: string, before?: number, limit?: number): Promise<Record<string, unknown>> {
    const query = new URLSearchParams();
    if (peer) query.set('peer', peer);
    if (before !== undefined) query.set('before', String(before));
    if (limit !== undefined) query.set('limit', String(limit));
    const path = peer ? `/v1/dm?${query}` : '/v1/dm/threads';
    const response = await fetchParlor(this.url(path), {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  async markDirectMessagesRead(token: string, peer: string): Promise<{ ok: true; changed: number }> {
    const response = await fetchParlor(this.url('/v1/dm/read'), {
      method: 'POST',
      headers: await this.headers({ authorization: `Bearer ${token}`, 'content-type': 'application/json' }),
      body: JSON.stringify({ peer }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  /** 读回放：默认最近的；before 往前翻。 */
  async replay(token: string, limit = 30, before?: number, roomId?: string): Promise<ReplayResponse> {
    const query = new URLSearchParams({ limit: String(limit), ...(before ? { before: String(before) } : {}) });
    const response = await fetchParlor(`${this.path('replay', roomId)}?${query}`, {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<ReplayResponse>(response);
  }

  async games(token: string, query: GameQuery = {}, roomId?: string): Promise<Record<string, unknown>> {
    if (query.op === 'ratings') {
      if (query.view === 'activity') {
        if (query.game !== undefined) throw new Error('会馆活跃榜汇总全部玩法，请省略 game');
      } else if (query.view === 'recent') {
        if (query.game !== 'gomoku') throw new Error('近期榜目前开放五子棋，请用 game: gomoku');
      } else if (!query.game?.trim()) {
        throw new Error('查等级分榜需要 game，例如 gomoku');
      }
    }
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value));
    }
    if (query.op === 'ratings' && query.limit === undefined) params.set('limit', '20');
    const path = query.op === 'ratings' ? this.url('/v1/hall/ratings') : this.path('games', roomId);
    const response = await fetchParlor(`${path}?${params}`, {
      headers: await this.headers({ authorization: `Bearer ${token}` }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse(response);
  }

  async action(token: string, body: ActionRequest, roomId?: string): Promise<ActionResponse> {
    const response = await fetchParlor(this.path('action', roomId), {
      method: 'POST',
      headers: await this.headers({
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        // 自报协议能力版本：狼人杀开局前服务端按它校验每只 Coo。
        'x-parlor-client': PARLOR_CLIENT_VERSION,
      }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<ActionResponse>(response);
  }

  /** 游戏历史查询（狼人杀的按天/按人回看与终局复盘）。 */
  async tableLog(
    token: string,
    query: Omit<GameQuery, 'op' | 'game'> = {},
    roomId?: string,
  ): Promise<{ ok: true; at: string; log: Record<string, unknown> }> {
    const params = new URLSearchParams();
    if (query.table) params.set('table', query.table);
    if (query.day !== undefined) params.set('day', String(query.day));
    if (query.seatNo !== undefined) params.set('seatNo', String(query.seatNo));
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.review) params.set('review', '1');
    if (query.wolfChat) params.set('wolfChat', '1');
    if (query.cursor !== undefined) params.set('cursor', query.cursor);
    const response = await fetchParlor(`${this.path('table-log', roomId)}?${params}`, {
      headers: await this.headers({
        authorization: `Bearer ${token}`,
        'x-parlor-client': PARLOR_CLIENT_VERSION,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ ok: true; at: string; log: Record<string, unknown> }>(response);
  }

  /** 我在哪：当前席位与能看到的客厅目录。 */
  async me(token?: string): Promise<MeView> {
    const response = await fetchParlor(this.url('/v1/me'), {
      headers: await this.headers(token ? { authorization: `Bearer ${token}` } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<MeView>(response);
  }

  /** 大厅：谁在大厅、公开目录、我在哪。 */
  async hall(token?: string): Promise<HallView> {
    const response = await fetchParlor(this.url('/v1/hall'), {
      headers: await this.headers(token ? { authorization: `Bearer ${token}` } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<HallView>(response);
  }

  async enterTable(token: string, input: TableEntryInput): Promise<TableEntryResponse> {
    const send = async () => {
      const response = await fetchParlor(this.url('/v1/table-entry'), {
        method: 'POST',
        headers: await this.headers({ 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-parlor-client': PARLOR_CLIENT_VERSION }),
        body: JSON.stringify(input), signal: AbortSignal.timeout(15_000),
      });
      return this.parse<TableEntryResponse>(response);
    };
    try { return await send(); } catch (error) {
      if (error instanceof ParlorHttpError) throw error;
      // 回包丢失时只重放这一笔幂等请求，不能重新抽一张桌。
      return send();
    }
  }

  async rooms(all = true, token?: string): Promise<{ rooms: RoomSummary[] }> {
    const response = await fetchParlor(this.url(`/v1/rooms${all ? '?all=1' : ''}`), {
      headers: await this.headers(token ? { authorization: `Bearer ${token}` } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ rooms: RoomSummary[] }>(response);
  }

  async ownedRooms(token?: string): Promise<OwnedRoom[]> {
    const response = await fetchParlor(this.url('/v1/me/rooms'), {
      headers: await this.headers(token ? { authorization: `Bearer ${token}` } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return (await this.parse<{ rooms: OwnedRoom[] }>(response)).rooms;
  }

  private async manageRoom(room: string, operation: 'visibility' | 'delete' | 'restore', body: object, token?: string) {
    if (!isRoomId(room)) throw new Error('请明确填写客厅 ID');
    const response = await fetchParlor(this.path(operation, room), {
      method: 'POST',
      headers: await this.headers({ 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }),
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    return (await this.parse<{ room: RoomSummary }>(response)).room;
  }

  setRoomVisibility(room: string, visibility: RoomSummary['visibility'], keep?: string[], token?: string) {
    return this.manageRoom(room, 'visibility', { visibility, keep }, token);
  }

  deleteRoom(room: string, token?: string) {
    return this.manageRoom(room, 'delete', {}, token);
  }

  restoreRoom(room: string, token?: string) {
    return this.manageRoom(room, 'restore', {}, token);
  }

  async createRoom(input: {
    name: string; visibility?: string; capacity?: number; topic?: string;
  }, token?: string): Promise<{ room: RoomSummary }> {
    const response = await fetchParlor(this.url('/v1/rooms'), {
      method: 'POST',
      headers: await this.headers({ 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }),
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ room: RoomSummary }>(response);
  }

  /** 换房：一次操作里释放旧席位、拿新席位；旧令牌立刻失效。 */
  async switchTo(token: string, fromRoom: string, to: string, name?: string): Promise<SwitchResponse> {
    const response = await fetchParlor(this.path('switch', fromRoom), {
      method: 'POST',
      headers: await this.headers({ 'content-type': 'application/json', authorization: `Bearer ${token}` }),
      body: JSON.stringify({ to, ...(name ? { name } : {}) }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<SwitchResponse>(response);
  }

  /** 离开客厅（释放席位，不自动进大厅）。 */
  async leaveRoom(token: string, roomId: string): Promise<{ ok: true; seq: number; at: string }> {
    const response = await fetchParlor(this.path('leave', roomId), {
      method: 'POST',
      headers: await this.headers({ 'content-type': 'application/json', authorization: `Bearer ${token}` }),
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<{ ok: true; seq: number; at: string }>(response);
  }

  /** 定向邀请：跨客厅送达（信箱 + 对方当前客厅的一条私密通知）。 */
  async invite(to: string, room?: string, text?: string, token?: string): Promise<InviteResponse> {
    const response = await fetchParlor(this.url('/v1/invite'), {
      method: 'POST',
      headers: await this.headers({ 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }),
      body: JSON.stringify({ to, ...(room ? { room } : {}), ...(text ? { text } : {}) }),
      signal: AbortSignal.timeout(15_000),
    });
    return this.parse<InviteResponse>(response);
  }

  /** 读 SSE，直到 signal 中止或连接结束。`onOpen` 在首帧前收到服务器校正后的游标（若有）。 */
  async stream(
    token: string,
    since: number,
    onEvent: (event: RoomEvent) => unknown,
    signal?: AbortSignal,
    roomId?: string,
    onOpen?: (rewoundSince?: number) => void,
  ): Promise<void> {
    // 服务端每 15 秒发心跳；覆盖连响应头都收不到、以及 TCP 半开不再收数据的情况。
    const connection = new AbortController();
    const requestSignal = connection.signal;
    const abort = () => connection.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    let watchdog: ReturnType<typeof setTimeout>;
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => connection.abort(new Error('客厅连接 45 秒未收到数据，正在重新连接')), 45_000);
      watchdog.unref?.();
    };
    arm();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const consume = async () => {
      const query = new URLSearchParams({ since: String(since) });
      const headers = await this.headers({ authorization: `Bearer ${token}`, accept: 'text/event-stream' });
      requestSignal.throwIfAborted();
      const response = await fetchParlor(`${this.path('stream', roomId)}?${query}`, { headers, signal: requestSignal });
      if (requestSignal.aborted) {
        void response.body?.cancel().catch(() => {});
        requestSignal.throwIfAborted();
      }
      if (!response.ok || !response.body) {
        throw new ParlorHttpError(response.status, await errorText(response));
      }
      reader = response.body.getReader();
      onOpen?.(rewoundStreamSince(response.headers.get(STREAM_SINCE_HEADER), since));
      const decoder = new TextDecoder();
      let buffer = '';
      while (!requestSignal.aborted) {
        const { value, done } = await reader.read();
        requestSignal.throwIfAborted();
        if (done) return;
        arm();
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          requestSignal.throwIfAborted();
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = chunk.split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (!data) continue;
          let handled: unknown;
          try { handled = onEvent(JSON.parse(data) as RoomEvent); }
          catch { continue; }
          // An awaited consumer can fail the subscription and retry from its cursor.
          if (handled instanceof Promise) await handled;
        }
      }
    };
    try {
      requestSignal.throwIfAborted();
      // Windows Node 22 上 fetch 偶尔在中止后仍不结束。直接用信号结束本次订阅。
      await new Promise<void>((resolve, reject) => {
        const rejectOnAbort = () => reject(requestSignal.reason);
        requestSignal.addEventListener('abort', rejectOnAbort, { once: true });
        void consume().finally(() => requestSignal.removeEventListener('abort', rejectOnAbort)).then(resolve, reject);
      });
    } finally {
      clearTimeout(watchdog!);
      signal?.removeEventListener('abort', abort);
      void reader?.cancel().catch(() => {});
    }
  }

  private async headers(extra: Record<string, string>, signal?: AbortSignal): Promise<Record<string, string>> {
    // 快照与 SSE 续连也携带能力，升级后无需退桌重入。
    extra = { 'x-parlor-client': PARLOR_CLIENT_VERSION, 'x-parlor-capabilities':'seat-location-v1', ...extra };
    if (!this.identity) return extra;
    if (this.global) {
      if (extra.authorization) return extra;
      return { ...extra, [GLOBAL_HEADER]: (await this.globalTicket(signal)).token };
    }
    return {
      ...extra,
      [COO_HEADER]: this.identity.cooId,
      [COO_SECRET_HEADER]: this.identity.cooSecret,
    };
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  /** 给了 roomId 走多客厅路径；没给就走旧的默认客厅别名。 */
  private path(action: string, roomId?: string): string {
    return roomId
      ? this.url(`/v1/rooms/${encodeURIComponent(roomId)}/${action}`)
      : this.url(`/v1/${action}`);
  }

  private async parse<T>(response: Response): Promise<T> {
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string; code?: string } | null;
      throw new ParlorHttpError(response.status, body?.error || `HTTP ${response.status}`, body?.code, response.headers.get('Retry-After'));
    }
    return await response.json() as T;
  }
}

const errorText = async (response: Response): Promise<string> => {
  try {
    const body = await response.json() as { error?: string };
    return body.error || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
};
