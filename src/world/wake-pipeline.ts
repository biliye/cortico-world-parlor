import { recruitSignalsOf as computeRecruitSignalsOf } from '../world-render.ts';
import { nowIso } from 'cortico/core/util.ts';
import { ParlorHttpError } from '../client/client.ts';
import type { StoryLiveHint } from '../protocol/story-protocol.ts';
import {
  WAKE_TIERS, decideWake, isAddressed, type InboxNews, type RecruitTableHint, type RoomEvent,
  type RoomSnapshot, type SelfTableState,
} from '../protocol/protocol.ts';
import { PendingMessages, replacedTables, collapseRecruitEvents, formatRecruitLine, renderRoomEvents, type WakeBatch } from '../world-render.ts';
import {
  CHAT_BATCH_MS, RECRUIT_HINT_MAX, INBOX_REPROBE_MS, TIER_BUDGET, retryOnRateLimit,
  type FocusState,
} from './support.ts';
import type { ParlorWorldContext } from '../world.ts';

/** 专注 B：坐在未结束的牌桌上时，客厅普通聊只攒不叫。 */
export function applySnapshot(this: ParlorWorldContext, snapshot: RoomSnapshot, epoch: number): void {
  if (epoch !== this.roomCursorEpoch || snapshot.seat.id !== this.seat?.id) return;
  this.historyWrite(() => this.history?.nameRoom(snapshot.id, snapshot.name));
  for (const event of snapshot.events) this.recordHistoryEvent(event, snapshot.id);
  this.applyFocusState(snapshot);
}

export function applyFocusState(this: ParlorWorldContext, snapshot: FocusState): void {
  const priv = snapshot.tablePrivate;
  if (priv?.tableId === this.myTableId && typeof priv?.revision === 'number'
    && this.myTableRevision !== undefined && priv.revision < this.myTableRevision) return;
  if (!this.acceptTableState(snapshot.latest)) return;
  const wasFocused = this.focused;
  this.focused = Boolean(priv && snapshot.table && snapshot.table.status !== 'ended');
  this.mailUnread = snapshot.mailUnread ?? this.mailUnread;
  if (priv) {
    const game = priv.game ?? snapshot.table?.game;
    if (typeof game === 'string') this.myTableGame = game;
    if (typeof priv.tableId === 'string') this.myTableId = priv.tableId;
    if (typeof priv.revision === 'number') this.myTableRevision = priv.revision;
  } else {
    // 不在桌上：清掉旧桌号，免得动作打到上一局。
    this.myTableId = undefined;
    this.myTableGame = undefined;
    this.myTableRevision = undefined;
  }
  if (wasFocused && !this.focused) void this.flushFocus();
}

export function acceptTableState(this: ParlorWorldContext, seq: number): boolean {
  const seat = this.seat?.id ?? '';
  const previous = this.tableStateCursor;
  if (previous?.room === this.currentRoom && previous.seat === seat && seq < previous.seq) return false;
  this.tableStateCursor = { room: this.currentRoom, seat, seq };
  return true;
}

/** 同一席位只补读一次。读期间又有桌况变化，读完后再合并补一次。 */
export function scheduleFocusRefresh(this: ParlorWorldContext): void {
  const { client, token, currentRoom: room } = this;
  const seat = this.seat?.id;
  const signal = this.abort?.signal;
  const epoch = this.roomCursorEpoch;
  if (!client || !token || !seat || signal?.aborted || this.stopped) return;
  const queued = this.focusRefresh;
  if (queued?.client === client && queued.token === token && queued.room === room
    && queued.seat === seat && queued.signal === signal && queued.epoch === epoch) {
    queued.pending = true;
    return;
  }
  const refresh = { client, token, room, seat, signal, epoch, pending: true };
  this.focusRefresh = refresh;
  void Promise.resolve().then(async () => {
    while (refresh.pending && this.focusRefresh === refresh && !this.stopped && !signal?.aborted
      && this.client === client && this.token === token && this.currentRoom === room
      && this.seat?.id === seat && this.abort?.signal === signal) {
      refresh.pending = false;
      await this.refreshFocus(true);
    }
    if (this.focusRefresh === refresh) this.focusRefresh = undefined;
  });
}

export async function refreshFocus(this: ParlorWorldContext, retryBusy = false): Promise<Pick<RoomSnapshot, 'tablePrivate'> | null> {
  const { client, token } = this;
  if (!client || !token) return null;
  const room = this.roomArg();
  const seat = this.seat?.id;
  const signal = this.abort?.signal;
  const epoch = this.roomCursorEpoch;
  const current = () => !signal?.aborted && !this.stopped && this.client === client
    && this.token === token && this.roomArg() === room && this.seat?.id === seat
    && this.abort?.signal === signal && this.roomCursorEpoch === epoch;
  const read = async (): Promise<RoomSnapshot | SelfTableState | null> => {
    if (!current()) return null;
    if (room && client.selfTableSupported) {
      const state = await client.selfTable(token, room, signal);
      if (state || !current()) return state ?? null;
    }
    return client.snapshot(token, 0, 1, room, signal);
  };
  try {
    const snapshot = retryBusy ? await retryOnRateLimit(read, { signal, ref: false }) : await read();
    if (!snapshot || !current() || snapshot.seat.id !== seat) return null;
    if ('latest' in snapshot) this.applySnapshot(snapshot, epoch);
    else this.applyFocusState({ ...snapshot, latest: snapshot.seq });
    return snapshot;
  } catch { /* 下一轮再说；专注状态不因此误改 */ }
  return null;
}

export function onRoomEvent(this: ParlorWorldContext, event: RoomEvent): void {
  if (!this.seat || event.seq <= this.lastSeq) return;
  this.recordHistoryEvent(event, this.currentRoom);
  this.lastSeq = event.seq;
  this.saveCursor();
  // 两次席位同步之间也可能短暂切到 quiet。观察到时就清掉旧公聊。
  if (this.roomChatOnDemand) {
    this.discardQueuedRoomChat();
    if (this.isOrdinaryRoomChat(event)) return;
  }
  if (event.from === this.seat.id) return;

  // 行动通知已经带着这一手的私视图：先同步版本，再叫醒，不能等后台 HTTP 刷新。
  if (event.type === 'parlor.table.turn' && event.scope.kind === 'seat' && event.scope.seatId === this.seat.id) {
    const table = event.data?.table as Record<string, unknown> | undefined;
    const tableId = event.data?.tableId;
    if (table?.seat === this.seat.id && typeof tableId === 'string'
      && typeof table.revision === 'number' && this.acceptTableState(event.seq)) {
      this.myTableId = tableId;
      if (typeof table.game === 'string') this.myTableGame = table.game;
      this.myTableRevision = table.revision;
      this.focused = table.status !== 'ended';
    }
  }

  // 大厅进出仍留在网页和主动查看的历史里，不进入 Coo 的即时消息或待发摘要。
  // 在这里过滤，游标已推进；断线补发也会走同一条。
  if (this.multiRoom && this.currentRoom === 'hall'
    && (event.type === 'parlor.joined' || event.type === 'parlor.left')) return;
  // 普通客厅只投递限频后的进入提示；离开不进入即时消息或任何摘要。
  if (event.type === 'parlor.left'
    || (event.type === 'parlor.joined' && event.data?.presenceCoo === false)) return;

  // 同桌变化和发给本席位的桌面通知才需要补读；别桌的公开事件不会改本席状态。
  if (event.type.startsWith('parlor.table.') && (!this.multiRoom
    || event.data?.seat === this.seat.id || event.data?.seatId === this.seat.id
    || (event.scope.kind === 'seat' && event.scope.seatId === this.seat.id)
    || (event.scope.kind === 'table' && event.scope.seats.includes(this.seat.id))
    || (typeof event.data?.tableId === 'string' ? event.data.tableId === this.myTableId : this.focused))) {
    this.scheduleFocusRefresh();
  }
  // 别桌收桌事件本身会被过滤，必须先让待发摘要和缓存的跨厅提示失效。
  if (event.type === 'parlor.table.cancel' && typeof event.data?.tableId === 'string') {
    this.closedRecruitTables.add(event.data.tableId);
    if (this.closedRecruitTables.size > RECRUIT_HINT_MAX) {
      this.closedRecruitTables.delete(this.closedRecruitTables.values().next().value!);
    }
  }
  // 公开牌局动态留给主动围观，不自动塞进桌外 Coo 的上下文或摘要。
  // 游标已推进，重连补发同样过滤；私视图和同桌聊天仍按原规则投递。
  // 例外：discovery 与「开桌就开放匹配」不是牌局进行动态，而是「这桌在等人」。
  // 跨厅与大厅由 inbox 补，两条路径共用 tableId:recruitVersion 去重。
  const recruitSignal = event.type === 'parlor.table.discovery'
    || (event.type === 'parlor.table.open' && event.data?.matchOpen === true);
  if (event.type.startsWith('parlor.table.') && !recruitSignal && event.scope.kind === 'room') {
    const tableId = typeof event.data?.tableId === 'string' ? event.data.tableId : undefined;
    // 旧单间协议的动作没有桌号，但一间只有一桌，用专注状态兼容。
    if (tableId ? tableId !== this.myTableId : !this.focused) return;
  }
  // 关掉招募提示时两条路径一起停：这里丢弃，后面的待发队列就不会收。
  if (recruitSignal && !this.ctx.cfg.recruitNotice) return;
  // 同厅已经提示过的版本不再进队列，避免和 inbox 搭车重复。
  if (recruitSignal) {
    const tableId = typeof event.data?.tableId === 'string' ? event.data.tableId : '';
    const version = Number(event.data?.recruitVersion ?? 0);
    if (tableId && (this.hintedRecruits.get(tableId)?.version === version
      || replacedTables(event.data).some(old => this.hintedRecruits.get(old)?.advertised))) return;
  }
  // 窗口制的纯桌面刷新（队友交了刀票/发言）不是行动请求：快照刷新即可，不叫醒。
  if (event.type === 'parlor.table.turn' && event.data?.decision === false) return;

  // 普通桌聊最多等五秒合并；真正点名、私聊或行动请求会立即带上这批话。
  if (event.type === 'parlor.table.say' && !event.mentions?.includes(this.seat.id)) {
    if (this.seat.tier === 'off' || this.seat.kind === 'observer') return;
    this.tableChat.push(event);
    if (!this.tableChatTimer) {
      this.tableChatTimer = setTimeout(() => {
        this.tableChatTimer = undefined;
        if (this.stopped || this.seat?.tier === 'off') { this.tableChat.clear(); return; }
        void this.pushWake(this.tableChat.take(), true);
      }, CHAT_BATCH_MS);
      this.tableChatTimer.unref?.();
    }
    return;
  }

  // 专注 B：客厅闲聊攒到局后再按额度投递；直接消息与本人行动及时提醒。
  if (this.focused) {
    if (event.type === 'parlor.table.end') {
      const endTableId = typeof event.data?.tableId === 'string' ? event.data.tableId : undefined;
      if (endTableId && this.myTableId && endTableId !== this.myTableId) return;
      this.focused = false;
      // 结算及时交付；局间积攒的客厅闲聊另走普通投递额度。
      if (this.seat.tier !== 'off') void this.pushDirect(event, false);
      void this.flushFocus();
      return;
    }
    const decision = decideWake(event, this.seat);
    if (decision.wake && isAddressed(event, this.seat.id)) {
      void this.pushDirect(event, true);
      return;
    }
    // 牌桌自己的动作不进摘要：正在打的人有私视图，重复一边只会吵。
    const ordinary = event.scope.kind === 'room'
      && !event.type.startsWith('parlor.table.');
    if (ordinary && this.seat.tier !== 'off') {
      this.focusBacklog.push(event);
    }
    return;
  }

  const decision = decideWake(event, this.seat);
  if (decision.wake && decision.addressed) {
    void this.pushDirect(event, true);
    return;
  }
  if (this.seat.tier === 'off') return;
  this.pending.push(event);
  if (this.seat.tier === 'full' && !this.focused) this.scheduleAmbient(CHAT_BATCH_MS);
}

export async function flushDigest(this: ParlorWorldContext): Promise<void> {
  if (this.stopped) return;
  await this.reconcileTier();
  // 专注期间不跑周期摘要；牌局结束后再把闲聊移回普通投递队列。
  if (this.focused) return;
  if (!this.seat || this.pending.length === 0) return;
  if (this.seat.tier !== 'digest' && this.seat.tier !== 'full') return;
  await this.flushAmbient();
}

export function scheduleAmbient(this: ParlorWorldContext, delayMs: number): void {
  if (this.ambientTimer || this.stopped) return;
  this.ambientTimer = setTimeout(() => {
    this.ambientTimer = undefined;
    void this.flushAmbient();
  }, delayMs);
  this.ambientTimer.unref?.();
}

export async function flushAmbient(this: ParlorWorldContext): Promise<void> {
  if (this.stopped || !this.host || !this.seat || this.focused || !this.pending.length) return;
  // 总闸：这一轮不 take、不占投递额度。确认 off 时会清空当时队列里的那批；
  // 只有「还没确认」和「确认时正在投递」的批次留得到恢复之后（见 pushWake）。
  if (this.ctx.cfg.wakeTier === 'off') return;
  if (this.roomChatOnDemand) {
    this.discardQueuedRoomChat();
    return;
  }
  const limit = TIER_BUDGET[this.seat.tier];
  if (!limit || this.seat.kind === 'observer') return;
  const wait = this.ambientBudget.reserve(limit, Date.now());
  if (wait > 0) { this.scheduleAmbient(wait); return; }
  if (this.ambientTimer) clearTimeout(this.ambientTimer);
  this.ambientTimer = undefined;
  await this.pushWake(this.pending.take(), false);
}

/** 牌局结束：客厅闲聊回到受预算约束的队列，避免局后摘要绕过限额。 */
export async function flushFocus(this: ParlorWorldContext): Promise<void> {
  if (this.stopped || !this.host) return;
  const batch = this.focusBacklog.take();
  const hasEvents = batch.events.length > 0;
  if (!hasEvents && batch.omitted === 0) return;
  if (!this.seat || this.seat.tier === 'off' || this.ctx.cfg.wakeTier === 'off') return;
  this.pending.merge({ ...batch, focus: hasEvents });
  // 只剩省略计数时，随下一批本来就要发的消息交付。
  if (hasEvents) await this.flushAmbient();
}

/** 有人直接找我时带上积压消息；豁免投递不消耗普通闲聊的额度。 */
export async function pushDirect(this: ParlorWorldContext, event: RoomEvent, addressed: boolean): Promise<void> {
  const batch = this.pending.take();
  const chat = this.tableChat.take();
  const merged = new PendingMessages(this.isOrdinaryRoomChat);
  merged.merge({
    events: [...batch.events, ...chat.events, event].sort((a, b) => a.seq - b.seq),
    omitted: batch.omitted + chat.omitted,
    omittedRoomChat: batch.omittedRoomChat + chat.omittedRoomChat,
    focus: batch.focus,
  });
  if (this.ambientTimer) clearTimeout(this.ambientTimer);
  if (this.tableChatTimer) clearTimeout(this.tableChatTimer);
  this.ambientTimer = undefined;
  this.tableChatTimer = undefined;
  await this.pushWake(merged.take(), addressed);
}

export function discardQueuedRoomChat(this: ParlorWorldContext): void {
  this.pending.discardRoomChat();
  this.focusBacklog.discardRoomChat();
}

export function clearPendingMessages(this: ParlorWorldContext): void {
  if (this.ambientTimer) clearTimeout(this.ambientTimer);
  if (this.tableChatTimer) clearTimeout(this.tableChatTimer);
  this.ambientTimer = undefined;
  this.tableChatTimer = undefined;
  this.pending.clear();
  this.focusBacklog.clear();
  this.tableChat.clear();
}

export async function pushWake(this: ParlorWorldContext, batch: WakeBatch, addressed: boolean): Promise<void> {
  if (this.stopped || !this.host) return;
  // `wakeTier='off'` 是自动提醒总闸。席位档位要等 reconcileTier 异步推上去，
  // 热切之后到同步完成之间，事件仍会按旧档位排进队列；这里按当前配置再挡一次，
  // 否则静音期间照样会收到摘要（招募就在摘要里）。
  // 这批先还回队列，但只在这两段里留得住：① 服务端还没确认 off（快速关开即此）；
  // ② 确认那一刻正在投递、被挡回来的在途批次。确认时已经躺在队列里的那批，
  // 会被 setTier / reconcileTier 当场清空，不再补投。差别只在同厅摘要这条通路；
  // 新闻走 inbox 的复合游标，没交给宿主就不推进，恢复后照旧补推。
  if (this.ctx.cfg.wakeTier === 'off') {
    this.pending.merge(batch);
    return;
  }
  // 配置是热更新的：事件排进队列之后才关掉招募提示的，也要在交给宿主前再筛一遍。
  // discovery 是纯招募事件，整条丢掉；开桌事件本身留着（开桌是正常动态），
  // render 里不再追加 join 提示。筛完一条不剩，这次唤醒就没有内容，直接取消。
  const notice = this.ctx.cfg.recruitNotice;
  const kept = notice ? batch.events : batch.events.filter(event => event.type !== 'parlor.table.discovery');
  // 重连补发或同窗口重复推送会让同一桌同一版本进来两条，各补一次 join 引导就是重复提醒。
  const events = this.collapseRecruit(kept).filter(event => {
    if (event.type !== 'parlor.table.discovery' && event.type !== 'parlor.table.open') return true;
    return !this.closedRecruitTables.has(String(event.data?.tableId));
  });
  if (events.length === 0) return;
  const { omitted, focus } = batch;
  // 这一批里事件自己已经说过的桌：同厅 discovery 与「开桌即开放匹配」。
  // 搭车的招募行要避开它们，否则同一条消息里会把同一桌说两遍。
  const spoken = this.recruitSignalsOf(notice ? events : []);
  const held = this.recruitHint;
  const hinted = this.peekRecruitHint();
  // 先占住：摘要、桌聊、直投可能同时进来两个 pushWake，都读到同一份 hint 就会把
  // 同一版本带出去两次。这里立刻清空，投递成功才算真的提示过，失败再还回去。
  if (held) this.recruitHint = undefined;
  const replaced = new Set(events.flatMap(event => replacedTables(event.data)));
  const recruit = hinted?.filter(table => !spoken.has(table.tableId) && !replaced.has(table.tableId));
  const line = recruit && recruit.length ? recruit : undefined;
  try {
    await this.host.pushEvent({
      type: addressed ? 'parlor.message' : 'parlor.digest',
      ts: nowIso(this.ctx.timezone),
      source: this.id,
      origin: 'external',
      senderKey: 'parlor',
      text: `${focus ? '【打牌期间的客厅】\n' : ''}${omitted ? `（省略了 ${omitted} 条较早消息，可主动查看服务器历史。）\n` : ''}${this.render(events)}${line ? `\n${this.recruitLine(line)}` : ''}`,
      meta: {
        archive: this.history?.namespace,
        messageIds: events.map(event => this.archiveId(event, this.currentRoom)),
        from: events[0].from,
        seq: events[events.length - 1].seq,
        count: events.length,
        addressed,
        ...(focus ? { focus: true } : {}),
        ...(omitted ? { omitted } : {}),
        ...(line ? { recruit: line.length } : {}),
      },
    }, { trigger: 'debounce' });
  } catch (error) {
    // 没投出去：把占住的还回去，下一轮还能带。
    if (held && !this.recruitHint) this.recruitHint = held;
    throw error;
  }
  // 宿主收下之后才记「已提示」；抛错时 hint 留着，下一轮还能带。
  // 事件通路说的也是这一句提示，所以事件里的版本同样要记——否则 inbox 下一轮会再提一次。
  for (const [tableId, signal] of spoken) this.rememberRecruit(tableId, signal.version, signal.advertised);
  for (const table of recruit ?? []) this.rememberRecruit(table.tableId, table.recruitVersion, true);
}

export function collapseRecruit(this: ParlorWorldContext, events: RoomEvent[]): RoomEvent[] {
  return collapseRecruitEvents(events);
}

export function recruitSignalsOf(this: ParlorWorldContext, events: RoomEvent[]) {
  return computeRecruitSignalsOf(events);
}

/** 记「这桌的这个版本已经提示过」；超过上限按最早记入的丢，桌号不会被复用。 */
export function rememberRecruit(this: ParlorWorldContext, tableId: string, version: number, advertised: boolean): void {
  const previous = this.hintedRecruits.get(tableId);
  this.hintedRecruits.delete(tableId);
  this.hintedRecruits.set(tableId, { version, advertised: advertised || previous?.advertised === true });
  while (this.hintedRecruits.size > RECRUIT_HINT_MAX) {
    const oldest = this.hintedRecruits.keys().next().value;
    if (oldest === undefined) break;
    this.hintedRecruits.delete(oldest);
  }
}

/** 取还没搭出去的招募：过期、已截止、或就是自己那桌的都丢掉。 */
export function peekRecruitHint(this: ParlorWorldContext): RecruitTableHint[] | undefined {
  const hint = this.recruitHint;
  if (!hint) return undefined;
  const now = Date.now();
  if (now - hint.fetchedAt > 30 * 60_000 || !this.ctx.cfg.recruitNotice || this.ctx.cfg.wakeTier === 'off') {
    this.recruitHint = undefined;
    return undefined;
  }
  const usable = hint.tables.filter(table => table.deadlineAt > now
    && !this.closedRecruitTables.has(table.tableId)
    && !table.replaces?.some(old => this.hintedRecruits.get(old)?.advertised)
    && table.tableId !== this.myTableId
    // 本厅的桌走 SSE 即时通知；换厅之后这里按新的 currentRoom 重新判一次。
    && table.room !== this.currentRoom);
  if (!usable.length) { this.recruitHint = undefined; return undefined; }
  return usable;
}

export function render(this: ParlorWorldContext, events: RoomEvent[]): string {
  const notifications = events.map(event => event.type === 'parlor.table.turn' && typeof event.wakeText === 'string'
    ? { ...event, text: event.wakeText }
    : event);
  return renderRoomEvents(notifications, this.ctx.cfg.recruitNotice);
}

export async function reconcileTier(this: ParlorWorldContext): Promise<void> {
  if (!this.client || !this.token || !this.seat) return;
  const wanted = this.ctx.cfg.wakeTier;
  // 先清理本轮旧公聊。同步返回前可能已经切回摘要并收到了新公聊。
  if (wanted === 'quiet') this.discardQueuedRoomChat();
  if (!WAKE_TIERS.includes(wanted) || wanted === this.seat.tier) return;
  try {
    await this.client.action(this.token, { type: 'set_tier', tier: wanted }, this.roomArg());
    this.seat = { ...this.seat, tier: wanted };
    if (wanted === 'off') this.clearPendingMessages();
  } catch { /* 下一轮再试 */ }
}

/**
 * 公告 / 新闻 / 招募 / 说书共用同一次 60 秒请求，不新增定时器。
 * `wakeTier='off'` 是总闸：连请求都不发，游标留在原位；恢复后只会补最新一条新闻。
 */
export async function pollInbox(this: ParlorWorldContext): Promise<void> {
  // 关掉招募提示时立刻丢掉攒着的提示和去重表，不等下一轮。
  if (!this.ctx.cfg.recruitNotice) {
    this.recruitHint = undefined;
    this.hintedRecruits.clear();
  }
  if (this.supportBusy || this.stopped || !this.client || !this.token || this.ctx.cfg.wakeTier === 'off') return;
  this.supportBusy = true;
  try {
    // 回退到 0.38.0 时没有 inbox：探到一次 404 就记住，之后直接走旧公告接口，
    // 不用每分钟先撞一次。服务器升上来之后定期重探，别永久锁在旧通道上。
    if (this.inboxMissing && Date.now() - this.inboxProbeAt < INBOX_REPROBE_MS) {
      await this.pollLegacyAnnouncements(); return;
    }
    const topics = [
      'announcements',
      ...(this.ctx.cfg.news ? ['news'] : []),
      ...(this.ctx.cfg.recruitNotice ? ['recruit'] : []),
      ...(this.client.storySupported ? ['story'] : []),
    ];
    try {
      const token = this.token;
      const client = this.client;
      const view = await client.inbox(token, {
        topics,
        afterPublish: this.newsCursor.publishAt,
        afterId: this.newsCursor.id,
        announcementVersion: this.announcementVersion,
        ...(this.currentRoom && this.currentRoom !== 'hall' ? { room: this.currentRoom } : {}),
      });
      // 请求在途时可能已经静音或停了：回来后再判一次，整份响应当场作废。
      if (this.autoSilenced || this.client !== client) return;
      if (this.token === token) {
        if (view.story) this.armStoryHint(view.story, token);
        else this.storyHintPending = undefined;
      }
      await this.pushAnnouncements(view.announcements ?? []);
      if (this.client === client) this.announcementVersion = view.announcementVersion ?? '';
      if (this.ctx.cfg.news && view.news) await this.pushNews(view.news);
      if (this.ctx.cfg.recruitNotice && view.recruit) this.absorbRecruit(view.recruit.tables);
      this.inboxMissing = false;
      this.saveCursor();
    } catch (error) {
      // 只有 404 才回落：临时断网、5xx 下一轮仍走 inbox。
      if (!(error instanceof ParlorHttpError) || error.status !== 404) throw error;
      this.inboxMissing = true;
      this.inboxProbeAt = Date.now();
      await this.pollLegacyAnnouncements();
    }
  } catch { /* 老服务器或临时断网：下次再查，不刷通知。 */ }
  finally { this.supportBusy = false; }
}

export function armStoryHint(this: ParlorWorldContext, hint: StoryLiveHint, token: string): void {
  const { client, host } = this;
  const cooId = this.identity?.cooId;
  if (!client || !host || !cooId
    || (this.storyHintPending?.roundId === hint.id && this.storyHintPending.token === token)
    || (this.lastStoryHint?.cooId === cooId && this.lastStoryHint.roundId === hint.id)) return;
  // 换场时替换挂单：旧回调可能尚未搭车，也可能已被隐藏的宿主丢弃。
  const pending = { roundId: hint.id, token };
  this.storyHintPending = pending;
  host.pushDeferred({
    type: 'parlor.message', senderKey: 'parlor', meta: { story: hint.id },
    render: async () => {
      try {
        if (this.autoSilenced || this.token !== token || this.storyHintPending !== pending) return null;
        const { story } = await client.inbox(token, { topics: ['story'], afterPublish: 0, afterId: '' }, 2_000);
        if (this.autoSilenced || this.token !== token || this.storyHintPending !== pending || story?.id !== hint.id) return null;
        this.lastStoryHint = { cooId, roundId: story.id };
        this.saveCursor();
        const speaker = JSON.stringify(story.speaker).slice(1, -1);
        const title = JSON.stringify(story.title).slice(1, -1);
        return `【说书厅】${speaker} 正在讲《${title}》。要不要去听听？用 parlor_query {op:"story"} 看现场。`;
      } catch {
        return null;
      } finally {
        if (this.storyHintPending === pending) this.storyHintPending = undefined;
      }
    },
  }, { trigger: 'piggyback' });
}

/** 旧服务器（0.38.0 及更早）只有公告：新闻与跨厅招募在这条通路上不存在。 */
export async function pollLegacyAnnouncements(this: ParlorWorldContext): Promise<void> {
  if (!this.client || !this.token) return;
  const { announcements = [] } = await this.client.support(this.token, 'announcements');
  if (this.autoSilenced) return;
  await this.pushAnnouncements(announcements);
  this.saveCursor();
}

export async function pushAnnouncements(this: ParlorWorldContext, items: Array<{ id: string; text: string }>): Promise<void> {
  const unread = items.filter(item => !this.seenAnnouncements.includes(item.id));
  if (!unread.length) return;
  await this.host?.pushEvent({
    type: 'parlor.announcement', ts: nowIso(this.ctx.timezone), source: this.id, origin: 'external', senderKey: 'parlor-operator',
    text: unread.slice(0, 5).reverse().map(item => `【运营公告】${item.text}`).join('\n\n')
      + (unread.length > 5 ? '\n更早的公告请用 parlor_query {op:"announcements"} 查看。' : ''),
    meta: { ids: unread.map(item => item.id) },
  }, { trigger: 'debounce' });
  this.seenAnnouncements = [...this.seenAnnouncements, ...unread.map(item => item.id)].slice(-100);
}

export async function pushNews(this: ParlorWorldContext, feed: InboxNews): Promise<void> {
  const item = feed.item;
  if (!item) return;
  // 交给宿主前再判一次：这几毫秒里开关可能被关掉。
  if (this.autoSilenced || !this.ctx.cfg.news) return;
  const skipped = Number(feed.skipped ?? 0);
  const tail = skipped > 0
    ? `\n（另有 ${skipped} 期${feed.capped ? '以上' : ''}未读，用 parlor_query {op:"news",params:{list:true}} 查看。）`
    : '';
  await this.host?.pushEvent({
    type: 'parlor.news', ts: nowIso(this.ctx.timezone), source: this.id, origin: 'external', senderKey: 'parlor-operator',
    text: `【每日新闻 · ${item.issueDate}】${item.title}\n${item.summary}${tail}\n全文：parlor_query {op:"news"}`,
    meta: { id: item.id, skipped, publishAt: item.publishAt },
  }, { trigger: 'debounce' });
  // 宿主接受后才推进；pushEvent 抛错会走到外层 catch，游标留在原位等下次重试。
  this.newsCursor = feed.cursor;
}

/** 跨厅与大厅的招募只搭下一次自然唤醒；同版本已提示过的不再重复。 */
export function absorbRecruit(this: ParlorWorldContext, tables: RecruitTableHint[]): void {
  const fresh = tables.filter(table => this.hintedRecruits.get(table.tableId)?.version !== table.recruitVersion
    && !this.closedRecruitTables.has(table.tableId)
    && !table.replaces?.some(old => this.hintedRecruits.get(old)?.advertised));
  this.recruitHint = fresh.length ? { fetchedAt: Date.now(), tables: fresh.slice(0, 3) } : undefined;
}

export function recruitLine(this: ParlorWorldContext, tables: RecruitTableHint[]): string {
  return formatRecruitLine(tables);
}
