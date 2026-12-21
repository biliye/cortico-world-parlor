/**
 * 房间内核：席位、令牌、事件日志、可见性与唤醒挡位。
 * 所有可见性判断都在这里；服务器与 World 只按它给的结果发或不发。
 */
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  DEFAULT_WAKE_TIER, WAKE_TIERS, WAKE_TIER_LABELS, scopeVisibleTo, tableFullNotice,
  type ActionRequest, type DeliveryReceipt, type JoinRequest, type JoinResponse,
  type RoomEvent, type RoomSnapshot, type Scope,
  type Seat, type SeatKind, type WakeTier,
} from './protocol.ts';
import { serverClock } from './clock.ts';
import { parseHandleQuery, shortHandle } from './handles.ts';
import { mentionsInText } from './mentions.ts';
import { DiceTable } from './table.ts';
import { DoudizhuTable } from './games/doudizhu-table.ts';
import {
  isCooId, LedgerStore, MAX_DUE_MS, MAX_OPEN_PROMISES, MAX_SOCIAL_PER_HOUR, MAX_SOCIAL_TEXT,
  type LedgerEntry,
} from './ledger.ts';
import { LUCK_WINDOW_MS, rollLuck, type LuckOutcome } from './gifts/luck.ts';
import { resolveGift } from './gifts/catalog.ts';
import { MailStore, type MailPage, type MailView } from './mail.ts';
import { ReplayStore } from './replay.ts';
import {
  TableError,
  type TableEngine, type TableEvent, type TableGame, type TablePrivateSummary, type TableStep, type TableSummary,
} from './table-engine.ts';

export interface StoredSeat extends Seat {
  token: string;
  ownerToken: string;
  /** 跨房账本身份；老房间没有时按 legacy:<room>:<seat> 算。 */
  cooId?: string;
}

export interface RoomState {
  version: 1;
  id: string;
  maxSeats: number;
  seq: number;
  seatSeq: number;
  seats: StoredSeat[];
  events: RoomEvent[];
}

export interface RoomKernelOptions {
  id: string;
  inviteCode: string;
  maxSeats?: number;
  historyLimit?: number;
  now?: () => number;
  /** 骰子桌每次行动的时限；测试里可以调短（斗地主固定 60 秒一手）。 */
  tableTurnMs?: number;
  /** 账本；不传时用内存账本（测试用）。 */
  ledger?: LedgerStore;
  /** 信箱；不传时用内存信箱（测试用）。 */
  mail?: MailStore;
  /** 回放；不传时只留内存里的房间日志（测试用）。 */
  replay?: ReplayStore;
}

/** 一条私聊/账本通知处理完之后，给寄信人的投递回执。 */
export type DeliveredEvent = RoomEvent & { delivered: DeliveryReceipt[] };
export type DeliveredEntry = LedgerEntry & { delivered?: DeliveryReceipt[] };
export interface TableReceipt {
  deadline?: number;
  /** 下一个截止属于谁（显示名）。 */
  turn?: string;
}
export interface StartReceipt extends TableReceipt {
  /** 开局那一刻现读的桌上席位（脚本陪练也列出来）。 */
  seats: string[];
}

export class RoomError extends Error {
  readonly code: 'forbidden' | 'conflict' | 'full' | 'invalid' | 'not_found';

  constructor(code: 'forbidden' | 'conflict' | 'full' | 'invalid' | 'not_found', message: string) {
    super(message);
    this.code = code;
    this.name = 'RoomError';
  }
}

const TOKEN_BYTES = 24;
const MAX_TEXT = 400;
const MAX_NAME = 24;
const SAY_GAP_MS = 50;

const makeToken = (): string => randomBytes(TOKEN_BYTES).toString('base64url');

const sameToken = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const cleanName = (value: unknown): string => (
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, MAX_NAME) : ''
);

const cleanText = (value: unknown): string => {
  if (typeof value !== 'string') throw new RoomError('invalid', '消息必须是文字');
  const text = value.trim();
  if (!text) throw new RoomError('invalid', '消息不能为空');
  if (text.length > MAX_TEXT) throw new RoomError('invalid', `一句话最多 ${MAX_TEXT} 个字`);
  return text;
};

/** 礼物与承诺的字数上限比闲聊短，且要单独校验。 */
const cleanSocial = (value: unknown): string => {
  if (typeof value !== 'string') throw new RoomError('invalid', '内容必须是文字');
  const text = value.trim();
  if (!text) throw new RoomError('invalid', '内容不能为空');
  if (text.length > MAX_SOCIAL_TEXT) throw new RoomError('invalid', `礼物或承诺最多 ${MAX_SOCIAL_TEXT} 个字`);
  return text;
};

const dueOf = (value: unknown, now: number): number | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) throw new RoomError('invalid', '截止时间要写日期，例如 2026-11-01');
  if (ms <= now) throw new RoomError('invalid', '截止时间要在将来');
  if (ms - now > MAX_DUE_MS) throw new RoomError('invalid', '截止时间最多 90 天');
  return ms;
};

const dueLabel = (due: number): string => new Date(due).toISOString().slice(0, 10);

const publicSeat = (seat: StoredSeat): Seat => ({
  id: seat.id,
  name: seat.name,
  kind: seat.kind,
  tier: seat.tier,
  joinedAt: seat.joinedAt,
  ...(seat.cooId && isCooId(seat.cooId) ? { handle: shortHandle(seat.cooId) } : {}),
});

const isKind = (value: unknown): value is SeatKind => value === 'pet' || value === 'human' || value === 'observer';
const isTier = (value: unknown): value is WakeTier => WAKE_TIERS.includes(value as WakeTier);

export class RoomKernel {
  readonly id: string;
  readonly inviteCode: string;
  readonly maxSeats: number;
  private readonly historyLimit: number;
  private readonly now: () => number;
  private readonly tableTurnMs: number;
  private readonly ledger: LedgerStore;
  /** 信箱：私聊与账本通知都留一份，离线回来还能看。 */
  readonly mail: MailStore;
  /** 回放：房间日志会滚动，回放单独留 7 天。 */
  readonly replay: ReplayStore;
  private seats: StoredSeat[] = [];
  private events: RoomEvent[] = [];
  private seq = 0;
  private seatSeq = 0;
  private table?: TableEngine;
  /** 当前这张桌子的编号：开桌时按事件序号生成，桌内发言的事件带上它。 */
  private tableId = '';
  private readonly listeners = new Set<(event: RoomEvent) => void>();
  private readonly lastSay = new Map<string, number>();

  constructor(options: RoomKernelOptions) {
    this.id = options.id;
    this.inviteCode = options.inviteCode;
    this.maxSeats = options.maxSeats ?? 8;
    this.historyLimit = options.historyLimit ?? 500;
    this.now = options.now ?? Date.now;
    this.tableTurnMs = options.tableTurnMs ?? 45_000;
    this.ledger = options.ledger ?? new LedgerStore({ now: this.now });
    this.mail = options.mail ?? new MailStore({ now: this.now });
    this.replay = options.replay ?? new ReplayStore({ now: this.now });
  }

  static fromJSON(raw: unknown, options: RoomKernelOptions): RoomKernel {
    const kernel = new RoomKernel(options);
    if (!raw || typeof raw !== 'object') return kernel;
    const state = raw as Partial<RoomState>;
    if (state.version !== 1 || !Array.isArray(state.seats) || !Array.isArray(state.events)) return kernel;
    kernel.seats = state.seats
      .filter((seat): seat is StoredSeat => !!seat && typeof seat.id === 'string' && typeof seat.token === 'string'
        && typeof seat.ownerToken === 'string' && typeof seat.name === 'string')
      .map((seat) => ({
        id: seat.id,
        name: seat.name,
        kind: isKind(seat.kind) ? seat.kind : 'pet',
        tier: isTier(seat.tier) ? seat.tier : DEFAULT_WAKE_TIER,
        joinedAt: Number(seat.joinedAt) || 0,
        token: seat.token,
        ownerToken: seat.ownerToken,
        ...(typeof seat.cooId === 'string' && isCooId(seat.cooId) ? { cooId: seat.cooId } : {}),
      }));
    kernel.events = state.events
      .filter((event): event is RoomEvent => !!event && typeof event.seq === 'number' && typeof event.text === 'string')
      .slice(-kernel.historyLimit);
    kernel.seq = Math.max(Number(state.seq) || 0, ...kernel.events.map((event) => event.seq), 0);
    kernel.seatSeq = Math.max(Number(state.seatSeq) || 0, ...kernel.seats.map((seat) => Number(seat.id.slice(1)) || 0), 0);
    return kernel;
  }

  toJSON(): RoomState {
    return {
      version: 1,
      id: this.id,
      maxSeats: this.maxSeats,
      seq: this.seq,
      seatSeq: this.seatSeq,
      seats: this.seats,
      events: this.events,
    };
  }

  onEvent(listener: (event: RoomEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  seatsPublic(): Seat[] {
    return this.seats.map(publicSeat);
  }

  /** Coo 撞名时自动加序号；真人仍报冲突，让网页用户自己换。 */
  private joinName(base: string, kind: SeatKind, except?: StoredSeat): string {
    const taken = (candidate: string): boolean => (
      this.seats.some((seat) => seat !== except && seat.name.toLowerCase() === candidate.toLowerCase())
    );
    if (!taken(base)) return base;
    if (kind !== 'pet') throw new RoomError('conflict', `已经有叫「${base}」的席位`);
    for (let index = 2; index <= 50; index += 1) {
      const suffix = ` ${index}`;
      const candidate = Array.from(base).slice(0, Math.max(1, MAX_NAME - suffix.length)).join('') + suffix;
      if (!taken(candidate)) return candidate;
    }
    throw new RoomError('conflict', `已经有叫「${base}」的席位，自动编号也排满了`);
  }

  renameSeat(seat: StoredSeat, value: unknown): string {
    const requested = typeof value === 'string' ? cleanName(value) : '';
    if (!requested) throw new RoomError('invalid', '名字不能为空');
    seat.name = this.joinName(requested, seat.kind, seat);
    return seat.name;
  }

  join(request: JoinRequest, cooId?: string): JoinResponse {
    const requested = cleanName(request.name);
    if (!requested) throw new RoomError('invalid', '名字不能为空');
    const kind: SeatKind = isKind(request.kind) ? request.kind : 'pet';
    const tier: WakeTier = isTier(request.tier) ? request.tier : DEFAULT_WAKE_TIER;
    const name = this.joinName(requested, kind);
    if (kind !== 'observer' && this.seats.filter((seat) => seat.kind !== 'observer').length >= this.maxSeats) {
      throw new RoomError('full', `客厅最多 ${this.maxSeats} 个会说话的席位`);
    }
    const seat: StoredSeat = {
      id: `s${++this.seatSeq}`,
      name,
      kind,
      tier,
      joinedAt: this.now(),
      token: makeToken(),
      ownerToken: makeToken(),
      ...(cooId && isCooId(cooId) ? { cooId } : {}),
    };
    this.seats.push(seat);
    this.record({
      type: 'parlor.joined',
      from: 'system',
      scope: { kind: 'room' },
      text: `${name} 进了客厅。`,
      data: { seatId: seat.id, name },
    });
    return {
      room: this.id,
      seat: publicSeat(seat),
      token: seat.token,
      ownerToken: seat.ownerToken,
      maxSeats: this.maxSeats,
    };
  }

  authenticate(token: string): { seat: StoredSeat; role: 'pet' | 'owner' } | null {
    if (!token) return null;
    for (const seat of this.seats) {
      if (sameToken(seat.token, token)) return { seat, role: 'pet' };
      if (sameToken(seat.ownerToken, token)) return { seat, role: 'owner' };
    }
    return null;
  }

  seatById(id: string): StoredSeat | undefined {
    return this.seats.find((seat) => seat.id === id);
  }

  resolveSeat(value: string): StoredSeat | undefined {
    const handle = parseHandleQuery(value);
    if (handle !== null) {
      const matches = this.seats.filter((seat) => seat.cooId !== undefined && seat.cooId.toLowerCase().startsWith(handle));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) throw new RoomError('conflict', `这个号对上了 ${matches.length} 个人，用完整 id 或席位名`);
      return undefined;
    }
    const needle = value.trim().toLowerCase();
    return this.seats.find((seat) => seat.id === value.trim())
      ?? this.seats.find((seat) => seat.name.toLowerCase() === needle);
  }

  /** 账本用的跨房身份；老席位没有时按 legacy 算，等 World 带身份来再绑。 */
  cooIdOf(seat: StoredSeat): string {
    return seat.cooId ?? `legacy:${this.id}:${seat.id}`;
  }

  /** 把老席位绑到 World 的 cooId；已经有真身份时不覆盖。 */
  bindCooId(seat: StoredSeat, cooId: string): boolean {
    if (seat.cooId && !seat.cooId.startsWith('legacy:')) return false;
    if (!isCooId(cooId)) return false;
    seat.cooId = cooId;
    return true;
  }

  say(seat: StoredSeat, text: string): RoomEvent {
    if (seat.kind === 'observer') throw new RoomError('forbidden', '观看者不能公开发言');
    const body = cleanText(text);
    this.checkSayGap(seat);
    return this.record({
      type: 'parlor.say',
      from: seat.id,
      scope: { kind: 'room' },
      text: body,
      mentions: this.mentions(body),
      data: { name: seat.name },
    });
  }

  /**
   * 牌桌上说的话：只给那一刻坐在这一桌的人（和他们的家长页）看，客厅里看不见。
   * 桌散了、或者换了人开新桌，新坐上来的人也看不到这一桌之前的话。
   */
  tableSay(seat: StoredSeat, text: string): RoomEvent {
    const body = cleanText(text);
    const table = this.table;
    if (!table || table.status === 'ended') throw new RoomError('invalid', '现在没有牌桌，回客厅说吧');
    if (!table.has(seat.id)) throw new RoomError('invalid', '你不在这一桌，回客厅说吧');
    this.checkSayGap(seat);
    return this.record({
      type: 'parlor.table.say',
      from: seat.id,
      scope: { kind: 'table', tableId: this.tableId, seats: this.tableChatSeats() },
      text: body,
      mentions: this.mentions(body),
      data: { name: seat.name, tableId: this.tableId },
    });
  }

  /** 桌上发言与客厅发言共用同一个间隔，防止交替发绕过限速。 */
  private checkSayGap(seat: StoredSeat): void {
    const last = this.lastSay.get(seat.id) ?? 0;
    const now = this.now();
    if (now - last < SAY_GAP_MS) throw new RoomError('invalid', '说得太快了，等一下再说');
    this.lastSay.set(seat.id, now);
  }

  /** 桌上能看见这些话的席位：只算真席位，脚本陪练不是房间席位。 */
  private tableChatSeats(): string[] {
    const table = this.table;
    if (!table) return [];
    return table.seatIds().filter((seatId) => !!this.seatById(seatId));
  }

  whisper(seat: StoredSeat, to: string, text: string): DeliveredEvent {
    const body = cleanText(text);
    const target = this.resolveSeat(to);
    if (!target) throw new RoomError('not_found', `客厅里没有叫「${to}」的席位`);
    if (target.id === seat.id) throw new RoomError('invalid', '不能私聊自己');
    const event = this.record({
      type: 'parlor.whisper',
      from: seat.id,
      scope: { kind: 'seat', seatId: target.id },
      text: body,
      mentions: [target.id],
      data: { name: seat.name, to: target.id, toName: target.name },
    });
    // 对方可能不在线：私聊同时进信箱，回来还能看到。只回「已投递」，不回已读。
    const letter = this.mail.append({
      room: this.id,
      to: this.cooIdOf(target),
      kind: 'whisper',
      fromName: seat.name,
      text: body,
    });
    return {
      ...event,
      delivered: [{
        to: target.name, mailSeq: letter.seq, ts: letter.ts, at: serverClock(letter.ts),
      }],
    };
  }

  setTier(seat: StoredSeat, tier: WakeTier): Seat {
    if (!isTier(tier)) throw new RoomError('invalid', '未知的提醒挡位');
    seat.tier = tier;
    this.record({
      type: 'parlor.tier',
      from: 'system',
      scope: { kind: 'seat', seatId: seat.id },
      text: `提醒挡位改成了「${WAKE_TIER_LABELS[tier]}」。`,
      data: { seatId: seat.id, tier },
    });
    return publicSeat(seat);
  }

  /** 送礼：从茶单/零食单里选一件，可附一句话。礼物是私密条目，只有收礼的人（和家长页）看得见。 */
  gift(seat: StoredSeat, to: string, item: unknown, text?: unknown): DeliveredEntry {
    const picked = resolveGift(item);
    if (!picked.item) throw new RoomError('invalid', picked.error ?? '这份礼物不在茶单里');
    const gift = picked.item;
    const note = text === undefined || text === null || String(text).trim() === '' ? '' : cleanSocial(text);
    const target = this.requireTarget(seat, to);
    const fromCoo = this.cooIdOf(seat);
    this.checkSocialBudget(fromCoo);
    const entry = this.ledger.record({
      kind: 'gift',
      room: this.id,
      from: fromCoo,
      to: this.cooIdOf(target),
      text: note || `送了一份${gift.name}`,
      visibility: 'private',
      data: { fromName: seat.name, toName: target.name, itemId: gift.id, itemName: gift.name },
    });
    const delivered = this.notifyLedger(
      [target.id],
      `收到一份礼物：${gift.icon}${gift.name}${note ? `——「${note}」` : ''}`,
      { entryId: entry.id, kind: 'gift', action: 'gift', from: seat.name },
    );
    return { ...entry, ...(delivered.length ? { delivered } : {}) };
  }

  /** 喝掉/吃掉手上的一份礼物；运气只是文案，不影响任何数值。 */
  consumeGift(seat: StoredSeat, item: unknown): DeliveredEntry & { luck: LuckOutcome; remaining: number } {
    const picked = resolveGift(item);
    if (!picked.item) throw new RoomError('invalid', picked.error ?? '这份礼物不在茶单里');
    const gift = picked.item;
    const me = this.cooIdOf(seat);
    const held = this.ledger.heldCount(me, gift.id);
    if (held <= 0) throw new RoomError('invalid', `你手上没有${gift.name}`);
    const recent = this.ledger.usedSince(me, this.now() - LUCK_WINDOW_MS);
    const luck = rollLuck({ item: gift, recent });
    const verb = gift.kind === 'tea' ? '喝掉' : '吃掉';
    const entry = this.ledger.record({
      kind: 'gift_used',
      room: this.id,
      from: me,
      text: `${verb}了一份${gift.name}。${luck.text}`,
      visibility: 'private',
      data: { itemId: gift.id, itemName: gift.name, tone: luck.tone, delta: luck.delta, luckText: luck.text },
    });
    return { ...entry, luck, remaining: held - 1 };
  }

  /** 承诺：可以带截止时间；要对方回应才算数。 */
  promise(seat: StoredSeat, to: string, text: string, due?: number | string): DeliveredEntry {
    const body = cleanSocial(text);
    const target = this.requireTarget(seat, to);
    const dueAt = dueOf(due, this.now());
    const fromCoo = this.cooIdOf(seat);
    this.checkSocialBudget(fromCoo);
    if (this.ledger.countOpenPromises(fromCoo) >= MAX_OPEN_PROMISES) {
      throw new RoomError('invalid', `你已经有 ${MAX_OPEN_PROMISES} 条没了结的承诺，先了结几条`);
    }
    const entry = this.ledger.record({
      kind: 'promise',
      room: this.id,
      from: fromCoo,
      to: this.cooIdOf(target),
      text: body,
      visibility: 'private',
      ...(dueAt !== undefined ? { due: dueAt } : {}),
      data: { fromName: seat.name, toName: target.name },
    });
    const delivered = this.notifyLedger([target.id], `${seat.name} 对你许了个承诺：${body}${dueAt ? `（${dueLabel(dueAt)} 前）` : ''}。`, {
      entryId: entry.id, kind: 'promise', action: 'promise', from: seat.name,
    });
    return { ...entry, ...(delivered.length ? { delivered } : {}) };
  }

  /**
   * 回应一条承诺。只有被承诺的人能答应/拒绝/了结；只有提出的人能在对方回应前撤回。
   * 了结只能由债权人做（`to` 那一方）。
   */
  respond(seat: StoredSeat, id: string, action: 'accept' | 'decline' | 'done' | 'cancel'): DeliveredEntry {
    if (seat.kind === 'observer') throw new RoomError('forbidden', '观看者不能写账本');
    const promise = this.ledger.find(id);
    if (!promise || (promise.kind !== 'promise' && promise.kind !== 'debt')) {
      throw new RoomError('not_found', '找不到这条承诺；用 parlor_query {op:"account"} 看未了结里的 id');
    }
    if (promise.room !== this.id) {
      throw new RoomError('not_found', '这条承诺不在这个客厅；回原来的客厅再回应');
    }
    const me = this.cooIdOf(seat);
    const status = this.ledger.promiseStatus(promise);
    const counterpartCoo = promise.from === me ? promise.to : promise.from;
    const counterpart = counterpartCoo ? this.seatByCoo(counterpartCoo) : undefined;
    const storedName = promise.from === me ? promise.data?.toName : promise.data?.fromName;
    const otherName = counterpart?.name
      ?? (typeof storedName === 'string' && storedName ? storedName : '对方');

    if (action === 'accept' || action === 'decline') {
      if (promise.to !== me) throw new RoomError('forbidden', '只有被承诺的人能回应');
      if (status !== 'pending') throw new RoomError('conflict', `这条承诺已经「${this.statusLabel(status)}」了`);
      return this.transferPromise(seat, promise, action, counterpart, otherName);
    }
    if (action === 'cancel') {
      if (promise.from !== me) throw new RoomError('forbidden', '只有提出承诺的人能撤回');
      if (status !== 'pending') throw new RoomError('conflict', '对方已经回应了，不能单方面撤回');
      return this.transferPromise(seat, promise, action, counterpart, otherName);
    }
    // done = 了结；只有债权人能认。
    if (promise.to !== me) throw new RoomError('forbidden', '只有被承诺的人（债权人）能说了结');
    if (status !== 'accepted') throw new RoomError('conflict', `这条承诺现在是「${this.statusLabel(status)}」，不能了结`);
    return this.transferPromise(seat, promise, action, counterpart, otherName);
  }

  /** 到期没结的承诺：由服务器追加 default，并通知双方；只扫本客厅的承诺。 */
  expireLedger(now = this.now()): LedgerEntry[] {
    const created = this.ledger.expire(now, this.id);
    for (const entry of created) {
      const [debtorCoo, creditorCoo] = entry.participants ?? [];
      const debtor = debtorCoo ? this.seatByCoo(debtorCoo) : undefined;
      const creditor = creditorCoo ? this.seatByCoo(creditorCoo) : undefined;
      const text = typeof entry.data?.promiseText === 'string' ? entry.data.promiseText : entry.text;
      if (debtor) {
        this.notifyLedger([debtor.id], `你对 ${creditor?.name ?? '对方'} 的承诺到期没结：${text}`, {
          entryId: entry.ref, kind: 'promise', action: 'default',
        });
      }
      if (creditor) {
        this.notifyLedger([creditor.id], `${debtor?.name ?? '对方'} 对你的承诺到期没结：${text}`, {
          entryId: entry.ref, kind: 'promise', action: 'default',
        });
      }
    }
    return created;
  }

  private transferPromise(
    seat: StoredSeat,
    promise: LedgerEntry,
    action: 'accept' | 'decline' | 'done' | 'cancel',
    counterpart: StoredSeat | undefined,
    otherName: string,
  ): DeliveredEntry {
    const kind = action === 'done' ? 'settle' : action;
    const me = this.cooIdOf(seat);
    const prefix = { accept: '已答应', decline: '已拒绝', cancel: '已撤回', done: '已了结' }[action];
    const entry = this.ledger.record({
      kind,
      ref: promise.id,
      room: promise.room,
      from: me,
      ...(promise.from === me ? { to: promise.to } : { to: promise.from }),
      text: `${prefix}：${promise.text}`,
      visibility: 'private',
      data: { fromName: seat.name, toName: otherName, promiseText: promise.text },
    });
    const text = {
      accept: `答应了你的承诺：${promise.text}`,
      decline: `没答应这条承诺：${promise.text}`,
      cancel: `撤回了承诺：${promise.text}`,
      done: `说了结这条承诺：${promise.text}`,
    }[action];
    if (counterpart) {
      const delivered = this.notifyLedger([counterpart.id], `${seat.name} ${text}`, {
        entryId: promise.id, kind: 'promise', action,
      });
      return { ...entry, ...(delivered.length ? { delivered } : {}) };
    }
    return entry;
  }

  private statusLabel(status: string | null): string {
    return ({
      pending: '等回应', accepted: '已答应', declined: '已拒绝', cancelled: '已撤回',
      settled: '已了结', defaulted: '已失约',
    } as Record<string, string>)[status ?? ''] ?? status ?? '未知';
  }

  private requireTarget(seat: StoredSeat, to: string): StoredSeat {
    if (seat.kind === 'observer') throw new RoomError('forbidden', '观看者不能写账本');
    const target = this.resolveSeat(to);
    if (!target) throw new RoomError('not_found', `客厅里没有叫「${to}」的席位`);
    if (target.id === seat.id) throw new RoomError('invalid', '不能对自己做这件事');
    if (target.kind === 'observer') throw new RoomError('invalid', '观看者不参与账本');
    return target;
  }

  private checkSocialBudget(cooId: string): void {
    if (this.ledger.socialCountSince(cooId, this.now() - 3_600_000) >= MAX_SOCIAL_PER_HOUR) {
      throw new RoomError('invalid', `一小时内最多 ${MAX_SOCIAL_PER_HOUR} 条礼物或承诺，过一会儿再来`);
    }
  }

  private seatByCoo(cooId: string): StoredSeat | undefined {
    return this.seats.find((seat) => this.cooIdOf(seat) === cooId);
  }

  /** 只给该看的席位发一条账本通知；不发公开事件，同时留一封进对方的信箱。 */
  private notifyLedger(seatIds: string[], text: string, data: Record<string, unknown>): DeliveryReceipt[] {
    const delivered: DeliveryReceipt[] = [];
    for (const seatId of new Set(seatIds)) {
      const seat = this.seatById(seatId);
      if (!seat) continue;
      this.record({
        type: 'parlor.ledger',
        from: 'system',
        scope: { kind: 'seat', seatId },
        text,
        data,
      });
      const kind = data.kind === 'gift' ? 'gift' : data.kind === 'promise' ? 'promise' : 'ledger';
      const letter = this.mail.append({
        room: this.id,
        to: this.cooIdOf(seat),
        kind,
        ...(typeof data.action === 'string' ? { action: data.action } : {}),
        fromName: typeof data.from === 'string' ? data.from : '系统',
        text,
        ...(typeof data.entryId === 'string' ? { entryId: data.entryId } : {}),
      });
      delivered.push({
        to: seat.name, mailSeq: letter.seq, ts: letter.ts, at: serverClock(letter.ts),
      });
    }
    return delivered;
  }

  /** 某个席位的未读信数。 */
  mailUnread(seat: StoredSeat): number {
    return this.mail.unreadCount(this.cooIdOf(seat), this.id);
  }

  /** 读信：默认把取走的这几封标成已读。 */
  readMail(seat: StoredSeat, limit = 10, markRead = true, newest = false): MailPage {
    return this.mail.list(this.cooIdOf(seat), this.id, limit, markRead, newest);
  }

  markAllMailRead(seat: StoredSeat) {
    return this.mail.markAllRead(this.cooIdOf(seat));
  }

  /** 最近几封（含已读），给家长页看，不动游标。 */
  mailRecent(seat: StoredSeat, limit = 3): MailView[] {
    return this.mail.recent(this.cooIdOf(seat), this.id, limit);
  }

  openTable(seat: StoredSeat, game: TableGame = 'dice'): void {
    if (seat.kind === 'observer') throw new RoomError('invalid', '观看者不能开桌');
    if (this.table && this.table.status !== 'ended') throw new RoomError('conflict', '已经有一张桌子了');
    if (game === 'dice') {
      this.table = new DiceTable({ host: { id: seat.id, name: seat.name }, now: this.now(), turnMs: this.tableTurnMs });
    } else if (game === 'ddz') {
      // 斗地主的一手默认 60 秒（骰子桌 45 秒），所以不套用 tableTurnMs。
      this.table = new DoudizhuTable({ host: { id: seat.id, name: seat.name }, now: this.now() });
    } else {
      throw new RoomError('invalid', '不认识的桌子：只能开 dice（骰子）或 ddz（斗地主）');
    }
    // 桌号按开桌那条事件的序号生成：重启后序号接着走，不会和上一张桌撞号。
    this.tableId = `t${this.seq + 1}`;
    this.record({
      type: 'parlor.table.open',
      from: 'system',
      scope: { kind: 'room' },
      text: `${seat.name} 开了一张${game === 'ddz' ? '斗地主' : '骰子'}桌。`,
      data: { game, tableId: this.tableId },
    });
  }

  joinTable(seat: StoredSeat): void {
    const table = this.requireTable();
    try {
      this.record({ ...table.join({ id: seat.id, name: seat.name }), from: 'system' });
    } catch (error) {
      throw this.tableError(error);
    }
    const fullNotice = tableFullNotice(table, this.tableId);
    if (fullNotice) this.record(fullNotice);
  }

  startTable(seat: StoredSeat): StartReceipt {
    const table = this.requireTable();
    const players = table.seatIds()
      .map((seatId) => this.seatById(seatId))
      .filter((player): player is StoredSeat => !!player && player.kind !== 'observer');
    let step: TableStep;
    try {
      step = table.start(seat.id, this.now());
    } catch (error) {
      throw this.tableError(error);
    }
    this.recordStep(step);
    return { seats: this.tableRoster(), ...this.tableReceipt() };
  }

  tableAction(seat: StoredSeat, action: unknown): TableReceipt {
    const table = this.requireTable();
    if (table.game !== 'dice') throw new RoomError('invalid', '这张桌子不是骰子桌；斗地主用 ddz_action');
    this.applyStep(table, () => table.act(seat.id, action, this.now()));
    return this.tableReceipt();
  }

  ddzAction(seat: StoredSeat, action: unknown): TableReceipt {
    const table = this.requireTable();
    if (table.game !== 'ddz') throw new RoomError('invalid', '这张桌子不是斗地主桌');
    this.applyStep(table, () => table.act(seat.id, action, this.now()));
    return this.tableReceipt();
  }

  tickTable(now = this.now()): void {
    if (!this.table) return;
    if (this.table.status !== 'playing' && this.table.status !== 'bidding') return;
    const table = this.table;
    let step: TableStep | null;
    try {
      step = table.tick(now);
    } catch (error) {
      console.error('parlor: 牌桌超时代打失败', error);
      return;
    }
    if (!step) return;
    this.recordStep(step);
  }

  tablePublic(): TableSummary | undefined {
    return this.tableSummary();
  }

  private applyStep(table: TableEngine, run: () => TableStep): void {
    let step: TableStep;
    try {
      step = run();
    } catch (error) {
      throw this.tableError(error);
    }
    this.recordStep(step);
  }

  private requireTable(): TableEngine {
    if (!this.table) throw new RoomError('not_found', '现在没有桌子');
    return this.table;
  }

  private tableError(error: unknown): RoomError {
    if (error instanceof RoomError) return error;
    if (error instanceof TableError) {
      if (error.code === 'not_seated' || error.code === 'not_host' || error.code === 'not_turn') {
        return new RoomError('forbidden', error.message);
      }
      if (error.code === 'full' || error.code === 'seated') return new RoomError('conflict', error.message);
      return new RoomError('invalid', error.message);
    }
    return new RoomError('invalid', error instanceof Error ? error.message : String(error));
  }

  private tableSummary(): TableSummary | undefined {
    const table = this.table;
    if (!table) return undefined;
    return {
      ...(table.public() as Record<string, unknown>),
      tableId: this.tableId,
      game: table.game,
      label: table.label,
      status: table.status,
      host: table.host,
      text: table.publicText(),
    } as TableSummary;
  }

  /** 开局那一刻现读的桌上席位名（脚本陪练也列出来，带「（脚本）」）。 */
  private tableRoster(): string[] {
    const publicView = this.table?.public() as { seats?: Array<{ name?: unknown; bot?: unknown }> } | undefined;
    return (publicView?.seats ?? [])
      .map((seat) => (typeof seat.name === 'string' ? (seat.bot === true ? `${seat.name}（脚本）` : seat.name) : '？'));
  }

  /** 下一步的绝对截止时刻，以及轮到谁；没有桌子或已经结束就没有。 */
  private tableReceipt(): TableReceipt {
    const publicView = this.table?.public() as {
      deadline?: unknown;
      turn?: unknown;
      seats?: Array<{ id?: unknown; name?: unknown }>;
    } | undefined;
    const deadline = typeof publicView?.deadline === 'number' && publicView.deadline > 0
      ? publicView.deadline
      : undefined;
    const turnId = typeof publicView?.turn === 'string' ? publicView.turn : undefined;
    const name = turnId
      ? publicView?.seats?.find((seat) => seat.id === turnId)?.name
      : undefined;
    return {
      ...(deadline ? { deadline } : {}),
      ...(typeof name === 'string' && name ? { turn: name } : {}),
    };
  }

  private tablePrivate(seatId: string): TablePrivateSummary | null {
    const table = this.table;
    if (!table) return null;
    const text = table.privateText(seatId, this.now());
    if (!text) return null;
    return {
      ...(table.view(seatId) as Record<string, unknown>),
      game: table.game,
      seat: seatId,
      text,
    } as TablePrivateSummary;
  }

  private recordStep(step: TableStep): void {
    for (const event of step.events) {
      this.record({
        type: event.type,
        from: 'system',
        scope: event.scope,
        text: event.text,
        data: event.data,
      });
      if (event.type === 'parlor.table.end') this.recordGame(event);
    }
    for (const seatId of step.views) {
      // 脚本陪练不是房间席位：它们的视图不进房间日志。
      if (!this.seatById(seatId)) continue;
      const view = this.table?.view(seatId);
      const text = this.table?.privateText(seatId, this.now());
      if (!view || !text) continue;
      this.record({
        type: 'parlor.table.turn',
        from: 'system',
        scope: { kind: 'seat', seatId },
        text,
        data: { table: view },
      });
    }
  }

  /** 一局结束：按桌上真实席位写一条公开战绩；脚本陪练不进账本。 */
  private recordGame(event: TableEvent): void {
    const table = this.table;
    if (!table) return;
    const seats = table.seatIds()
      .map((seatId) => this.seatById(seatId))
      .filter((seat): seat is StoredSeat => !!seat && seat.kind !== 'observer');
    if (seats.length === 0) return;
    const data = event.data ?? {};
    const winnerIds = Array.isArray(data.winners)
      ? data.winners.filter((id): id is string => typeof id === 'string')
      : [];
    const winners = seats
      .filter((seat) => winnerIds.includes(seat.id))
      .map((seat) => this.cooIdOf(seat));
    const game = typeof data.game === 'string' ? data.game : table.game;
    this.ledger.record({
      kind: 'game',
      room: this.id,
      from: 'room',
      game,
      participants: [...new Set(seats.map((seat) => this.cooIdOf(seat)))],
      winners: [...new Set(winners)],
      text: event.text,
      visibility: 'room',
      data: {
        game,
        gameLabel: table.label,
        // 平局由游戏自己在结束事件里说；账本不认任何具体游戏名。
        tie: data.tie === true,
        multiplier: typeof data.multiplier === 'number' ? data.multiplier : undefined,
        spring: data.spring === true,
        antiSpring: data.antiSpring === true,
        landlord: typeof data.landlord === 'string'
          ? this.seatById(data.landlord)?.name
          : undefined,
      },
    });
  }

  /** 发言里的 `@名字` 与 `@all`；名字按长到短匹配并消费，避免「阿岚」吃掉「阿岚的朋友」。 */
  mentions(text: string): string[] {
    const found = new Set<string>();
    if (text.includes('@all')) for (const seat of this.seats) found.add(seat.id);
    for (const id of mentionsInText(text, this.seats)) found.add(id);
    for (const seat of this.seats) if (text.includes(`@${seat.id}`)) found.add(seat.id);
    return [...found];
  }

  visibleTo(event: RoomEvent, seatId: string): boolean {
    return scopeVisibleTo(event.scope, seatId);
  }

  history(seatId: string, since: number, limit = 30): RoomEvent[] {
    return this.events
      .filter((event) => event.seq > since && this.visibleTo(event, seatId))
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  latest(): number {
    return this.seq;
  }

  nowMs(): number {
    return this.now();
  }

  /** 重启后把房间日志里还留着的事件补进回放（不改日志）。 */
  roomEvents(): RoomEvent[] {
    return [...this.events];
  }


  snapshot(seatId: string, since: number, limit = 30): Omit<RoomSnapshot, 'seat'> {
    const seat = this.seatById(seatId);
    if (!seat) throw new RoomError('not_found', '席位不存在');
    const now = this.now();
    return {
      id: this.id,
      seats: this.seatsPublic(),
      maxSeats: this.maxSeats,
      latest: this.seq,
      now,
      at: serverClock(now),
      events: this.history(seatId, since, limit),
      table: this.tableSummary(),
      tablePrivate: this.tablePrivate(seatId),
      ledger: this.ledger.summaryFor(this.cooIdOf(seat)),
      ledgerRoom: this.ledger.publicInRoom(this.id, 5),
      mailUnread: this.mail.unreadCount(this.cooIdOf(seat), this.id),
    };
  }

  record(input: Omit<RoomEvent, 'seq' | 'ts'>): RoomEvent {
    const event: RoomEvent = { seq: ++this.seq, ts: this.now(), ...input };
    this.events.push(event);
    if (this.events.length > this.historyLimit) {
      this.events.splice(0, this.events.length - this.historyLimit);
    }
    this.replay.append(event);
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* 一个订阅者出错不影响其他人 */ }
    }
    return event;
  }

  /** 只给测试与迁移用：把一条任意 scope 的事件写进日志。 */
  appendRaw(scope: Scope, text: string, type = 'parlor.say', from = 'system'): RoomEvent {
    return this.record({ type, from, scope, text });
  }
}
