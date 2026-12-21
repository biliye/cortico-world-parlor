import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { EventEnvelope, ToolOutcome } from 'cortico/core/types.ts';
import { nowIso } from 'cortico/core/util.ts';
import { ParlorClient, ParlorHttpError, readStory } from '../client/client.ts';
import { messageOf } from '../protocol/error-message.ts';
import { LocalHistory } from '../local-history.ts';
import type { RoomEvent } from '../protocol/protocol.ts';
import { historySeatKey } from './support.ts';
import type { ParlorWorldContext } from '../world.ts';

export function historyStore(this: ParlorWorldContext): LocalHistory {
  if (this.history) return this.history;
  if (!existsSync(this.identityFile)) throw new Error('请先启用客厅，让孩子连接一次后再查看本地档案');
  const identity = JSON.parse(readFileSync(this.identityFile, 'utf8')) as { cooId?: unknown };
  if (typeof identity.cooId !== 'string' || !identity.cooId) throw new Error('孩子身份文件无效，无法定位本地档案');
  this.history = new LocalHistory(this.ctx.dataDir,
    this.ctx.cfg.serverUrl.trim().replace(/\/+$/, '') || 'self', identity.cooId);
  return this.history;
}

export function historyWrite(this: ParlorWorldContext, write: () => void): void {
  if (this.stopped) return;
  try { write(); } catch (error) { this.historyFailure(`本地消息写入失败：${messageOf(error)}`); }
}

export function historyFailure(this: ParlorWorldContext, error: string): void {
  if (error !== this.historyError) this.host?.log.error(error);
  this.historyError = error;
}

export function archiveId(this: ParlorWorldContext, event: Pick<RoomEvent, 'seq' | 'data'>, room: string): string {
  const mail = event.data?.mail as { seq: number } | undefined;
  return mail ? `mail:${mail.seq}` : `event:${room}:${event.seq}`;
}

// 只有宿主确认实际写入主会话才登记。队列丢弃、遗漏计数、跨身份的回执均不能推断为送达。
export function onEventsSettled(this: ParlorWorldContext, events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
  const history = this.history;
  if (!history || outcome !== 'delivered') return;
  this.historyWrite(() => {
    for (const event of events) {
      if (event.source !== this.id || event.meta?.archive !== history.namespace) continue;
      const ids = event.meta.messageIds;
      if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) continue;
      if (event.type === 'parlor.message' || event.type === 'parlor.digest') {
        history.mark(ids, event.type === 'parlor.message' ? 'direct' : 'digest');
      }
    }
  });
}

export function recordHistoryEvent(this: ParlorWorldContext, event: Pick<RoomEvent, 'seq' | 'ts' | 'type' | 'from' | 'text' | 'data'>, room: string, strict = false): void {
  if (!this.history || this.stopped) return;
  // 多客厅私聊以全局信件号归档，避免跨厅通知与信箱补收记成两封。
  const mail = event.data?.mail as { seq: number; ts: number; room: string; action?: string } | undefined;
  if (this.multiRoom && event.type === 'parlor.whisper' && !mail) return;
  const actor = typeof event.data?.actorSeatId === 'string' ? event.data.actorSeatId : event.from;
  const key = historySeatKey(room, actor);
  const mine = (room === this.currentRoom && actor === this.seat?.id) || this.historySeats.has(key);
  const pending = this.multiRoom && !this.historySeatsReady && !mine && !mail && actor !== 'system';
  const write = () => this.history!.append({
    id: this.archiveId(event, room),
    ts: mail?.ts ?? event.ts, room: mail?.room ?? room, type: event.type,
    direction: mine ? 'sent' : 'received',
    sender: String(event.data?.actorName || event.data?.name || (mine ? this.seat?.name || '孩子' : event.from === 'system' ? '系统' : event.from)),
    recipient: String(event.data?.to || (event.type === 'parlor.say' ? '客厅' : event.type === 'parlor.table.say' ? '同桌' : '孩子')),
    text: event.text,
    mailAction: mail?.action,
    private: event.type === 'parlor.table.turn',
    pendingActor: pending ? key : undefined,
  });
  if (strict) write(); else this.historyWrite(write);
}

export function scheduleHistorySync(this: ParlorWorldContext): void {
  if (!this.history || (!this.multiRoom && !this.token) || this.stopped || this.historyTask) return;
  if (this.historyTimer) clearTimeout(this.historyTimer);
  this.historyTimer = undefined;
  this.historyTask = this.syncHistory().catch(error => {
    this.historyFailure(`本地消息补收失败：${messageOf(error)}`);
  }).finally(() => {
    this.historyTask = undefined;
    if (this.stopped) return;
    this.historyTimer = setTimeout(() => this.scheduleHistorySync(), 60_000);
    this.historyTimer.unref?.();
  });
}

export async function scheduleMailHistorySync(this: ParlorWorldContext, history: LocalHistory, client: ParlorClient): Promise<void> {
  if (this.stopped || this.mailHistoryTask) return this.mailHistoryTask;
  if (this.mailHistoryTimer) clearTimeout(this.mailHistoryTimer);
  this.mailHistoryTimer = undefined;
  this.mailHistoryTask = this.syncMailHistory(history, client).then(deferred => {
    this.mailHistoryRetryMs = deferred ? this.mailHistoryRetryMs || 1_000 : 0;
    this.mailHistoryError = deferred ? '信箱有写入正在处理，稍后自动补收。' : '';
  }).catch(error => {
    this.historySeatsReady = false;
    const unsupported = error instanceof ParlorHttpError && error.status === 404;
    if (unsupported) this.mailHistoryRetryMs = 0;
    const message = unsupported ? '客厅服务器尚不支持完整信箱补档；需更新服务器。实时客厅事件仍会保存。'
      : `本地信箱补收失败：${messageOf(error)}`;
    if (message !== this.mailHistoryError) this.host?.log.error(message);
    this.mailHistoryError = message;
  }).finally(() => {
    this.mailHistoryTask = undefined;
    if (this.stopped || !this.mailHistoryRetryMs) return;
    this.mailHistoryTimer = setTimeout(() => { void this.scheduleMailHistorySync(history, client); }, this.mailHistoryRetryMs);
    this.mailHistoryTimer.unref?.();
    this.mailHistoryRetryMs = Math.min(this.mailHistoryRetryMs * 2, 30_000);
  });
  return this.mailHistoryTask;
}

export async function syncMailHistory(this: ParlorWorldContext, history: LocalHistory, client: ParlorClient): Promise<boolean> {
  // 信箱按全局游标补收，包含已读信，不把查看行为写回服务器。
  let after = history.progress('mail');
  // 旧游标可能越过尚未提交的信；新版网关从独立游标重扫并按 mail.seq 去重。
  let stableAfter = history.progress('mail:stable');
  while (!this.stopped) {
    const page = await client.messageHistory(this.token, after, stableAfter);
    if (this.stopped) return false;
    let last = page.stableCursor ? stableAfter : after;
    for (const { seq } of page.items) {
      if (!Number.isSafeInteger(seq) || seq <= last) throw new Error('信箱补档返回了无效的历史游标');
      last = seq;
    }
    for (const seat of page.seats) {
      this.historySeats.add(historySeatKey(seat.room, seat.id));
      this.historyRooms.add(seat.room);
    }
    // 信箱每页都附带完整的本人席位清单。失败时保留待核对记录，下一轮或重启后再试。
    if (!this.historySeatsReady) {
      history.reconcileActors(this.historySeats);
      this.historySeatsReady = true;
    }
    for (const item of page.items) {
      history.append({ id: `mail:${item.seq}`, ts: item.ts, room: item.room,
        type: item.kind === 'whisper' ? 'parlor.whisper' : `mail.${item.kind}`,
        direction: item.fromMe ? 'sent' : 'received', sender: item.fromName,
        recipient: item.fromMe ? `${item.toName || '对方'}${item.toHandle ? ` #${item.toHandle}` : ''}` : this.seat?.name || '孩子',
        text: item.text, mailAction: item.action, private: item.action === 'mail-turn' });
    }
    // 只有整页成功落盘后推进；崩溃重拉同一页也不会重复。
    if (last > after) {
      after = last;
      history.advance('mail', after);
    }
    if (page.stableCursor && last > stableAfter) {
      stableAfter = last;
      history.advance('mail:stable', stableAfter);
    }
    if (page.items.length < 200) return page.deferred === true;
  }
  return false;
}

export async function syncHistory(this: ParlorWorldContext): Promise<void> {
  const history = this.history!;
  const client = this.client!;
  if (this.multiRoom) await this.scheduleMailHistorySync(history, client);
  for (const room of [...this.historyRooms]) {
    if (this.stopped) return;
    if (this.multiRoom && await this.syncRoomHistory(room)) continue;
    // 旧网关/旧单间保留回放兼容，不能把未知的新参数误当作已支持的增量协议。
    const previous = history.progress(`room:${room}`);
    let high = previous;
    let before: number | undefined;
    for (;;) {
      if (this.stopped) return;
      const page = this.multiRoom
        ? await client.replayAsIdentity(room, 200, before)
        : await client.replay(this.token, 200, before);
      for (const event of page.events) {
        this.recordHistoryEvent(event, room, true);
        high = Math.max(high, event.seq);
      }
      if (!page.events.length || !page.older || page.events.some(event => event.seq <= previous)) break;
      before = page.events[0].seq;
    }
    history.advance(`room:${room}`, high);
  }
  if (client.storySupported && !this.stopped) {
    await this.syncStories(history, client);
    for (const { round, image } of history.pendingImages()) {
      if (this.stopped) break;
      try { await this.fetchStoryImage(history, round, image); }
      catch (error) {
        if (this.stopped) break;
        const unavailable = error instanceof ParlorHttpError && error.status === 404;
        history.saveImage(round, image, null, Date.now() + (unavailable ? 86400_000 : 300_000));
        if (!unavailable) break; // 网络或限流错误留到下一轮，正文游标已持久化。
      }
    }
  }
  this.historyError = '';
}

export async function fetchStoryImage(this: ParlorWorldContext, history: LocalHistory, round: string, image: string) {
  if (!this.client || !this.historyAbort || this.stopped) throw new Error('插图尚未保存，连接客厅后可重试');
  const data = await this.client.storyImage(this.token, round, image, true, this.historyAbort.signal);
  if (this.stopped || history !== this.history) throw new Error('档案已切换');
  history.saveImage(round, image, data);
  return data;
}

export async function syncStories(this: ParlorWorldContext, history: LocalHistory, client: ParlorClient): Promise<void> {
  let cursor = history.latestStory();
  while (!this.stopped) {
    let page;
    try { page = await client.storyHistory(this.token, cursor, true, true); }
    catch (error) {
      if (error instanceof ParlorHttpError && error.status === 404) return;
      throw error;
    }
    for (const round of page.rounds) {
      if (this.stopped) return;
      try { history.saveStory(await client.storyArchive(this.token, round.id, true)); }
      catch (error) {
        if (!(error instanceof ParlorHttpError) || error.status !== 404) throw error;
        // 列表读取与下载之间，场次可能刚好超过七天。
      }
    }
    if (!page.next) return;
    cursor = page.next;
  }
}

export function scheduleStoryNotice(this: ParlorWorldContext, delay: number): void {
  if (this.stopped || !this.client?.storySupported) return;
  if (delay === 0) this.storyNoticeRetryMs = 0;
  if (this.storyNoticeTask) {
    this.storyNoticeRefreshPending = true;
    return;
  }
  if (this.storyNoticeTimer) clearTimeout(this.storyNoticeTimer);
  this.storyNoticeTimer = setTimeout(() => {
    this.storyNoticeTimer = undefined;
    let next: number | undefined;
    this.storyNoticeTask = this.checkStoryNotice().then(delay => {
      this.storyNoticeRetryMs = 0;
      next = delay;
    }).catch(error => {
      // 4xx 等待认证过的客厅流重新打开，或本人再次操作说书厅。
      if (error instanceof ParlorHttpError && error.status < 500) return;
      this.storyNoticeRetryMs = Math.min(30_000, Math.max(1_000, 2 * this.storyNoticeRetryMs));
      next = this.storyNoticeRetryMs;
    }).finally(() => {
      this.storyNoticeTask = undefined;
      if (this.storyNoticeRefreshPending) next = 0;
      this.storyNoticeRefreshPending = false;
      if (next !== undefined) this.scheduleStoryNotice(next);
    });
  }, delay);
  this.storyNoticeTimer.unref?.();
}

export async function checkStoryNotice(this: ParlorWorldContext): Promise<number | undefined> {
  if (!this.client || !this.history || !this.token) return;
  const token = this.token;
  const notice = await this.client.storyNotice(token);
  if (this.stopped || this.token !== token) return;
  const { round, readyUntil, now } = notice;
  if (round && round.notesAt > now) {
    return round.notesAt - now + 50;
  }
  if (round || readyUntil) {
    const mark = round ? round.endsAt : readyUntil!;
    const key = round ? 'story-closing-notice' : 'story-queue-notice';
    if (this.history.progress(key) >= mark) return;
    if (this.autoSilenced) {
      return mark - now > 5_000 ? 5_000 : undefined;
    }
    const text = round
      ? `【说书收尾】还剩 ${Math.max(1, Math.ceil((round.endsAt - now) / 1000))} 秒。收到 ${round.snacks} 份零食。听众来信：${JSON.stringify(round.batch ?? [])}。可挑几条回应，也可以继续讲完。`
      : '【说书人】轮到你了。请在一分钟确认窗口内用 parlor_room {op:"story",params:{action:"start"}} 开讲。';
    await this.host?.pushEvent({
      type: 'parlor.message', ts: nowIso(this.ctx.timezone), source: this.id, origin: 'external', senderKey: 'parlor',
      text, meta: { story: round?.id, deadline: mark },
    }, { trigger: 'debounce' });
    this.history.advance(key, mark);
    return;
  }
  return notice.queued ? 5_000 : undefined;
}

export async function storyView(this: ParlorWorldContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<string | ToolOutcome> {
  if (!this.client || !this.multiRoom) return this.failed('说书厅需要连接多客厅服务器');
  if (typeof args.imageId === 'string') {
    if (typeof args.round !== 'string') return this.failed('请指定插图场次 round');
    const bytes = await this.client.storyImage(this.token, args.round, args.imageId, args.full === true, signal);
    return { text: '说书厅插图（外部内容）', blobs: [{ bytes, mime: 'image/webp', name: 'story.webp',
      fallbackText: '说书插图 ' + args.imageId + '，无法看图时请参考原段图注。' }] };
  }
  return JSON.stringify(await readStory(this.client, this.token, args));
}

export async function storyAction(this: ParlorWorldContext, args: Record<string, unknown>, signal?: AbortSignal): Promise<string | ToolOutcome> {
  if (!this.client || !this.multiRoom) return this.failed('说书厅需要连接多客厅服务器');
  if (args.action === 'upload_image' || args.action === 'remove_image') {
    if (typeof args.round !== 'string') return this.failed('请指定场次 round');
    if (args.action === 'remove_image') {
      if (typeof args.imageId !== 'string') return this.failed('请指定图片编号');
      return JSON.stringify(await this.client.removeStoryImage(this.token, args.round, args.imageId));
    }
    if (typeof args.handle !== 'string' || !/^(log|mem):.+/.test(args.handle)) return this.failed('请提供公开投稿用的图片附件句柄');
    const blob = this.host?.blob(args.handle);
    if (!blob?.mime.startsWith('image/')) return this.failed('图片附件不可用');
    return JSON.stringify(await this.client.uploadStoryImage(this.token, args.round, blob.bytes,
      typeof args.requestId === 'string' ? args.requestId : randomUUID(), signal));
  }
  const body = (args.action === 'speak' || args.action === 'chat') && !args.requestId
    ? { ...args, requestId: randomUUID() } : args;
  const state = await this.client.storyAction(this.token, body);
  if (args.action === 'queue' || args.action === 'start') this.scheduleStoryNotice(0);
  if (args.action === 'finish') this.scheduleHistorySync();
  const round = state.round;
  return JSON.stringify({ ...state, round: round ? { ...round, parts: round.parts.slice(-3) } : null });
}

/** 正序补齐缺口；一页成功落盘才推进，不让后续页失败跳过尚未保存的消息。 */
export async function syncRoomHistory(this: ParlorWorldContext, room: string): Promise<boolean> {
  if (this.historySyncUnsupported) return false;
  const history = this.history!;
  let after = history.progress(`room:${room}`);
  while (!this.stopped) {
    let page;
    try { page = await this.client!.historySync(room, after); }
    catch (error) {
      if (!(error instanceof ParlorHttpError) || error.status !== 404) throw error;
      this.historySyncUnsupported = true;
      return false;
    }
    const previous = after;
    for (const event of page.events) {
      if (!Number.isSafeInteger(event.seq) || event.seq <= after) throw new Error('补档返回了无效的历史游标');
      this.recordHistoryEvent(event, room, true);
      after = event.seq;
    }
    if (this.stopped) return true;
    history.advance(`room:${room}`, after);
    if (!page.more) return true;
    if (after === previous) throw new Error('补档分页没有前进');
  }
  return true;
}
