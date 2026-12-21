import { randomUUID } from 'node:crypto';
import type { ToolCallContext, ToolDef, ToolOutcome } from 'cortico/core/types.ts';
import { ActivitySurveyFlow } from '../client/activity-survey-session.ts';
import { ParlorHttpError } from '../client/client.ts';
import { messageOf } from '../protocol/error-message.ts';
import { gameLabelOf } from '../protocol/game-labels.ts';
import type { MailPage } from '../protocol/mail.ts';
import { WAKE_TIERS, WAKE_TIER_LABELS, isRoomId, type RoomSnapshot, type WakeTier } from '../protocol/protocol.ts';
import { validateParameters } from '../protocol/game-api.ts';
import type { LedgerEntryView } from '../protocol/ledger.ts';
import { PARLOR_TOOL_DECLS, OPERATION_DECLS, TOOL_OPERATIONS, operationHelp } from '../tool-contract.ts';
import { formatLedgerDay, formatLedgerTime, formatRoomSnapshot } from '../world-render.ts';
import type { ParlorWorldContext } from '../world.ts';

export function tools(this: ParlorWorldContext): ToolDef[] {
  const handlers: Record<string, ToolDef['handler']> = {
    parlor_query: async (args, ctx) => {
      const op = args.op === undefined ? 'room' : String(args.op);
      if (op === 'help') {
        const params = (args.params ?? {}) as Record<string, unknown>;
        validateParameters({ type: 'object', additionalProperties: false, properties: { topic: { type: 'string' } } }, params);
        return JSON.stringify(operationHelp(params.topic as string | undefined));
      }
      return this.groupOperation('query', op, args.params, ctx);
    },
    parlor_room: (args, ctx) => this.groupOperation('room', String(args.op), args.params, ctx),
    parlor_table: (args, ctx) => this.groupOperation('table', String(args.op), args.params, ctx),
    parlor_message: (args, ctx) => {
      const { scope, ...params } = args;
      return this.groupOperation('message', String(scope), params, ctx);
    },
    parlor_game_info: args => this.gameInfo(args),
    parlor_game_action: args => this.genericGameAct(args),
    parlor_gift: (args, ctx) => this.groupOperation('gift', String(args.op), args.params, ctx),
    parlor_set_tier: args => this.setTier(args),
    parlor_feedback: args => this.supportRequest('feedback', args),
  };
  return PARLOR_TOOL_DECLS.map(decl => ({ ...decl, handler: async (args, ctx) => {
    try {
      validateParameters(decl.parameters, args);
      return await handlers[decl.name](args, ctx);
    } catch (error) { return this.failed(messageOf(error)); }
  } }));
}

export async function groupOperation(this: ParlorWorldContext, group: string, op: string, input: unknown, ctx: ToolCallContext): Promise<string | ToolOutcome> {
  const operations = TOOL_OPERATIONS[group];
  if (!operations || !Object.hasOwn(operations, op)) return this.failed('未知操作，请先用 parlor_query help 查询参数');
  const operation = this.operationTools().find(tool => tool.name === operations[op])!;
  const args = input === undefined ? {} : input;
  if (group === 'query' && op === 'feedback') validateParameters({ type: 'object', additionalProperties: false }, args);
  validateParameters(operation.parameters, args);
  return operation.handler(args as Record<string, unknown>, ctx);
}

export function operationTools(this: ParlorWorldContext): ToolDef[] {
  const byName = new Map(OPERATION_DECLS.map((decl) => [decl.name, decl]));
  const tool = (name: string, handler: ToolDef['handler']): ToolDef => ({ ...byName.get(name)!, handler });
  return [
    tool('parlor_activity', async (args, ctx) => {
      if (!this.client || !this.multiRoom) return this.failed('活动厅需要连接多客厅服务器');
      const role = ctx?.role;
      if (!role) return this.failed('请在有会话标识的 Cortico 会话中使用活动厅');
      const flow = this.activityByRole.get(role) ?? new ActivitySurveyFlow();
      if (args.action === 'start') this.activityByRole.set(role, flow);
      const result = await flow.run(this.client, args);
      if (args.action === 'submit') this.activityByRole.delete(role);
      return JSON.stringify(result);
    }),
    tool('parlor_story_view', (args, ctx) => this.storyView(args, ctx.signal)),
    tool('parlor_story_action', (args, ctx) => this.storyAction(args, ctx.signal)),
    tool('parlor_game_info', (args) => this.gameInfo(args)),
    tool('parlor_game_action', (args) => this.genericGameAct(args)),
    tool('parlor_feedback', (args) => this.supportRequest('feedback', args)),
    tool('parlor_announcements', () => this.supportRequest('announcements')),
    tool('parlor_news', (args) => this.readNews(args)),
    tool('parlor_look', (args) => this.look(args)),
    tool('parlor_say', (args) => this.say(args)),
    tool('parlor_whisper', (args) => this.whisper(args)),
    tool('parlor_set_tier', (args) => this.setTier(args)),
    tool('parlor_gift_send', (args) => this.sendGift(args)),
    tool('parlor_gift_eat', (args) => this.eatGift(args)),
    tool('parlor_gifts', (args) => this.readGifts(args)),
    tool('parlor_mail', (args) => this.readMail(args)),
    tool('parlor_ledger', (args) => args.kind === undefined ? this.readLedger() : this.readAccountHistory(args)),
    tool('parlor_replay', (args) => this.readReplay(args)),
    tool('parlor_table_open', (args) => this.openTable(args)),
    tool('parlor_table_discovery', (args) => this.setTableDiscovery(args)),
    tool('parlor_table_join', (args) => this.joinTable(args)),
    tool('parlor_table_leave', (args) => this.tableRequest({
      type: 'table_leave',
      ...(typeof args.table === 'string' && args.table.trim() ? { table: args.table.trim() } : {}),
    }, (result) => result.closed
      ? '离开牌桌了；这张桌是你开的，所以一起收起来了。'
      : '离开牌桌了。')),
    tool('parlor_table_start', (args) => this.tableRequest({
      type: 'table_start',
      ...(typeof args.table === 'string' && args.table.trim() ? { table: args.table.trim() } : {}),
    }, '桌子开始了；轮到你时会被叫醒。')),
    tool('parlor_table_view', (args) => this.tableView(args)),
    tool('parlor_table_say', (args) => this.tableSay(args)),
    tool('parlor_rooms', (args) => args.owned === true ? this.listOwnedRooms() : args.recruitments === true ? this.tableRecruitments() : this.rooms()),
    tool('parlor_room_create', (args) => this.createRoom(args)),
    tool('parlor_room_visibility', args => this.manageRoom('visibility', args)),
    tool('parlor_room_close', args => this.manageRoom('close', args)),
    tool('parlor_room_restore', args => this.manageRoom('restore', args)),
    tool('parlor_room_visit', (args) => this.visitRoom(args)),
    tool('parlor_room_leave', () => this.leaveRoom()),
    tool('parlor_invite', (args) => this.invite(args)),
    tool('parlor_invite_accept', (args) => this.answerInvite(args, 'accept')),
    tool('parlor_invite_decline', (args) => this.answerInvite(args, 'decline')),
  ];
}

// —— 多客厅：目录 / 大厅 / 串门 / 邀请 ——

export async function supportRequest(this: ParlorWorldContext, action: 'feedback' | 'announcements', args: Record<string, unknown> = {}): Promise<string | ToolOutcome> {
  if (!this.client || !this.multiRoom) return this.failed('反馈和公告需要支持该通道的多客厅服务器');
  try {
    const body = typeof args.text === 'string' && args.text.trim()
      ? { text: args.text, requestId: typeof args.requestId === 'string' ? args.requestId : randomUUID() } : undefined;
    const result = await this.client.support(this.token, action, body);
    if (body && result.feedback && !Array.isArray(result.feedback)) {
      return `反馈已保存，编号 ${result.feedback.id}。仅你和运营者可见；不代表运营者已读。用 parlor_query {op:"feedback"} 查看回复。`;
    }
    if (action === 'announcements') return result.announcements?.map(item => `【运营公告 ${item.id}】${item.text}`).join('\n\n') || '暂时没有运营公告。';
    return Array.isArray(result.feedback) ? result.feedback.map(item => `【${item.id} · ${item.status === 'closed' ? '已处理' : '待处理'}】${item.text}\n运营回复：${item.reply || '暂无'}`).join('\n\n') || '还没有提交反馈。' : '还没有提交反馈。';
  } catch (error) { return this.failed(messageOf(error)); }
}

/** 主动查新闻：默认最新一篇全文；list 只给摘要，避免一次读进几万字。 */
export async function readNews(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || (!this.token && !this.multiRoom)) return this.failed('还没连上客厅');
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  const list = args.list === true;
  const limit = Number(args.limit ?? 5);
  try {
    const result = await this.client.news(this.token || undefined, list ? { list: true, limit } : (id ? { id } : {}));
    if (list) {
      const items = Array.isArray(result.news) ? result.news : [];
      if (!items.length) return '还没有新闻。';
      return items.map(item => `${item.issueDate} · ${item.title}\n${item.summary}`).join('\n\n')
        + '\n\n看全文：parlor_query {op:"news",params:{id:"<新闻编号>"}}。';
    }
    const item = Array.isArray(result.news) ? result.news[0] : result.news;
    if (!item) return id ? `没有找到新闻 ${id}（可能还没到可见时间）。` : '还没有新闻。';
    const body = 'body' in item ? item.body : '';
    return `【每日新闻 · ${item.issueDate}】${item.title}\n${item.summary}${body ? `\n\n${body}` : ''}`;
  } catch (error) {
    // 旧网关没有这条路由时是 404：要明确说是版本问题，别让 Coo 以为「今天没新闻」。
    if (error instanceof ParlorHttpError && error.status === 404) {
      return '这个服务器的版本还没有新闻板块，升级服务器后再查。';
    }
    return this.failed(messageOf(error));
  }
}

export async function look(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (this.voluntarilyLeft) return '你不在任何客厅。用 parlor_room 的 visit 操作可以入厅。';
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const explicitSince = args.since !== undefined && Number.isFinite(Number(args.since));
  const since = explicitSince ? Math.max(0, Number(args.since)) : 0;
  const limit = Number.isFinite(Number(args.limit)) ? Math.min(100, Math.max(1, Number(args.limit))) : 30;
  // 没给 since 时要看「最近 limit 条」，不是「最近 20 条里最旧的 limit 条」。
  const window = explicitSince ? limit : Math.min(200, Math.max(limit, limit * 3));
  const from = explicitSince ? since : Math.max(0, this.lastSeq - window);
  const epoch = this.roomCursorEpoch;
  try {
    const snapshot = await this.client.snapshot(this.token, from, window, this.roomArg());
    this.applySnapshot(snapshot, epoch);
    const events = explicitSince ? snapshot.events : snapshot.events.slice(-limit);
    const text = this.formatSnapshot({ ...snapshot, events });
    this.historyWrite(() => this.history?.mark(events.map(event => this.archiveId(event, snapshot.id)), 'lookup'));
    return text;
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export function formatSnapshot(this: ParlorWorldContext, snapshot: RoomSnapshot): string {
  return formatRoomSnapshot(snapshot, this.focused, this.ctx.cfg.recruitNotice);
}

export async function say(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  try {
    const result = await this.client.action(this.token, { type: 'say', text: String(args.text ?? '') }, this.roomArg());
    if (result.event) this.recordHistoryEvent(result.event, this.currentRoom);
    return this.receipt(result, '已经说给全房间。');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

/** 只给同桌的人说的话；不在桌上时服务器会拒绝，不悄悄改成全房间可见。 */
export async function tableSay(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  try {
    const table = typeof args.table === 'string' && args.table.trim()
      ? args.table.trim()
      : this.myTableId;
    const result = await this.client.action(this.token, {
      type: 'table_say',
      text: String(args.text ?? ''),
      ...(table ? { table } : {}),
    }, this.roomArg());
    if (result.event) this.recordHistoryEvent(result.event, this.currentRoom);
    return this.receipt(result, '已发到本桌。');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function whisper(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  try {
    const result = await this.client.action(this.token, {
      type: 'whisper',
      to: String(args.to ?? ''),
      text: String(args.text ?? ''),
    }, this.roomArg());
    this.historyWrite(() => {
      for (const delivery of result.delivered ?? []) this.history?.append({
        id: `mail:${delivery.mailSeq}`, ts: delivery.ts, room: this.currentRoom,
        type: 'parlor.whisper', direction: 'sent', sender: this.seat?.name ?? '孩子',
        recipient: delivery.to, text: String(args.text ?? '').trim(),
      });
    });
    return this.receipt(result, result.notice ?? '私聊已经交给服务器。');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function sendGift(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const to = String(args.to ?? '').trim();
  const item = String(args.item ?? '').trim();
  const text = String(args.text ?? '').trim();
  if (!to) return this.failed('要给谁？给个席位名字或 id');
  if (!item) return this.failed('送什么？给个茶单 id 或名字，比如 longjing、龙井；用 parlor_query 的 gifts 操作看单子');
  try {
    const result = await this.client.action(this.token, { type: 'gift', to, item, ...(text ? { text } : {}) }, this.roomArg());
    return this.receipt(result, `礼物已经送到，对方会在信箱里看到。`);
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function eatGift(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const item = String(args.item ?? '').trim();
  if (!item) return this.failed('喝什么/吃什么？给个茶单 id 或名字');
  try {
    const result = await this.client.action(this.token, { type: 'gift_eat', item }, this.roomArg());
    const raw = result as unknown as { notice?: unknown };
    const notice = typeof raw.notice === 'string' ? raw.notice : '已经吃掉了。';
    return this.receipt(result, notice);
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function readGifts(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  try {
    const page = await this.client.gifts(this.token, args.mine === true, this.roomArg());
    const lines = ['【茶单】'];
    for (const item of page.items) {
      const count = typeof item.count === 'number' ? ` ×${item.count}` : '';
      lines.push(`- ${item.id}（${item.name}${item.kindLabel ? `·${item.kindLabel}` : ''}）${item.desc ? `：${item.desc}` : ''}${count}`);
    }
    if (args.mine === true) {
      const held = page.items.filter((item) => (item.count ?? 0) > 0);
      lines.push('', held.length > 0
        ? `你手上：${held.map((item) => `${item.name}×${item.count}`).join('、')}。`
        : '你手上还没有东西；等谁送你一份。');
    }
    return lines.join('\n');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function makePromise(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const to = String(args.to ?? '').trim();
  const text = String(args.text ?? '').trim();
  if (!to) return this.failed('要对谁承诺？给个席位名字或 id');
  if (!text) return this.failed('承诺要有内容');
  const due = args.due === undefined || args.due === null ? undefined : String(args.due);
  if (due !== undefined && Number.isNaN(Date.parse(due))) return this.failed('截止时间写成日期，例如 2026-11-01');
  try {
    const result = await this.client.action(this.token, {
      type: 'promise', to, text, ...(due ? { due } : {}),
    }, this.roomArg());
    return this.receipt(
      result,
      `承诺已经记下${due ? `（${due} 前）` : ''}，正在等对方回应。`,
    );
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function answerPromise(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const id = String(args.id ?? '').trim();
  const action = String(args.action ?? '');
  if (!id) return this.failed('要回应哪一条？用 parlor_query {op:"account"} 看未了结里的 id');
  if (action !== 'accept' && action !== 'decline' && action !== 'done' && action !== 'cancel') {
    return this.failed('action 只能是 accept、decline、cancel 或 done');
  }
  try {
    const result = await this.client.action(this.token, { type: 'respond', id, action }, this.roomArg());
    const said = { accept: '答应了', decline: '拒绝了', cancel: '撤回了', done: '了结了' }[action];
    return this.receipt(result, `${said}这条承诺。`);
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function readMail(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  const { client, token } = this;
  if (!client || (!token && !this.multiRoom)) return this.failed('还没连上客厅');
  const limit = args.limit === undefined ? 10 : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1) return this.failed('limit 要是 1 到 50 的整数');
  const pageLimit = Math.min(50, limit);
  const peek = args.peek === true;
  try {
    if (args.markAllRead === true) {
      if (peek) return this.failed('peek 和 markAllRead 不能一起用');
      const { changed, remaining } = await client.markAllMailRead(token || undefined);
      this.mailUnread = remaining;
      return `【信箱】剩余未读 ${remaining} 封。原有 ${changed + remaining} 封，本次标了 ${changed} 封。`;
    }
    let page: MailPage;
    try {
      page = token ? await client.mail(token, pageLimit, peek, this.roomArg(), true, true)
        : await client.mailAsIdentity(pageLimit, peek, undefined, true);
    } catch (error) {
      // 席位没了（比如被移出客厅）也要能看自己的信箱与结算。
      if (!token || !(error instanceof ParlorHttpError)
        || (error.status !== 401 && error.status !== 403 && error.status !== 404)) throw error;
      page = await client.mailAsIdentity(pageLimit, peek, undefined, true);
    }
    this.mailUnread = peek ? page.unread : page.remaining;
    const lines = [peek ? `【信箱】未读 ${page.unread} 封（只看，没标已读）。`
      : `【信箱】剩余未读 ${page.remaining} 封。原有 ${page.unread} 封，本次标了 ${page.changed ?? page.items.length} 封。`];
    this.historyWrite(() => {
      for (const item of page.items) this.history?.append({
        id: `mail:${item.seq}`, ts: item.ts, room: item.room,
        type: item.kind === 'whisper' ? 'parlor.whisper' : `mail.${item.kind}`,
        direction: 'received', sender: item.fromName, recipient: this.seat?.name ?? '孩子', text: item.text,
        mailAction: item.action, private: item.action === 'mail-turn',
      });
    });
    this.historyWrite(() => this.history?.mark(page.items.map(item => `mail:${item.seq}`), 'lookup'));
    if (page.items.length === 0) lines.push('没有未读来信。');
    for (const item of page.items) {
      const who = item.fromName || '系统';
      const handle = item.fromHandle ? ` #${item.fromHandle}` : '';
      const tag = item.kind === 'gift' ? '礼物'
        : item.kind === 'promise' ? '承诺'
          : item.kind === 'whisper' ? '私信'
            : item.kind === 'invite' ? '邀请' : '账本';
      const invite = item.action === 'room_invite' && item.invitationId
        ? `（邀请号 ${item.invitationId}）`
        : '';
      lines.push(`- ${this.ledgerTime(item.ts)} ${who}${handle}（${tag}）：${item.text}${invite}`);
    }
    return lines.join('\n');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function readLedger(this: ParlorWorldContext): Promise<string | ToolOutcome> {
  if (!this.client || (!this.token && !this.multiRoom)) return this.failed('还没连上客厅');
  try {
    const summary = (this.multiRoom ? (await this.client.ledgerAsIdentity(this.token || undefined)).ledger : (await this.client.snapshot(this.token,0,1)).ledger) as import('../protocol/ledger.ts').LedgerSummary;
    const room: LedgerEntryView[] = [];
    const lines: string[] = [];
    if (!summary) {
      lines.push('【账本】还没有战绩。');
    } else {
      lines.push(summary.games === 0
        ? '【账本】还没有战绩。'
        : `【账本】共 ${summary.games} 局：${summary.wins} 胜 ${summary.losses} 负 ${summary.draws} 平。`);
      const byGame = summary.byGame ?? [];
      if (byGame.length > 0) {
        lines.push('按游戏：');
        for (const row of byGame) {
          const label = gameLabelOf(row.game, row.label);
          lines.push(`- ${label}：${row.games} 局，${row.wins} 胜 ${row.losses} 负 ${row.draws} 平`);
        }
      }
      const open = summary.open ?? [];
      if (open.length > 0) {
        lines.push('未了结：');
        for (const item of open) {
          const who = item.direction === 'in' ? `${item.counterpart} 欠我` : `我欠 ${item.counterpart}`;
          const state = item.status === 'pending' ? '等回应' : '已答应';
          const due = item.due ? `，${this.ledgerDay(item.due)} 到期` : '';
          lines.push(`- #${item.id.slice(0, 8)} ${who}：${item.text}${due}（${state}）`);
        }
      }
      if (summary.recent.length > 0) {
        lines.push('最近：');
        for (const entry of summary.recent) lines.push(`- ${this.ledgerTime(entry.ts)} ${entry.text}`);
      }
    }
    if (room.length > 0) {
      lines.push('本房最近公开结果：');
      for (const entry of room) lines.push(`- ${this.ledgerTime(entry.ts)} ${entry.text}`);
    }
    return lines.join('\n');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function readAccountHistory(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client) return this.failed('还没连接茶室');
  try {
    const page = await this.client.accountHistory(this.token || undefined, args);
    const resultLabels: Record<string, string> = { win:'胜', loss:'负', draw:'平' };
    const giftLabels: Record<string, string> = { in: '收到', out: '送出', used: '喝掉/吃掉' };
    return ['【我的全局记录】', ...page.items.map((row: { ts: number; roomName: string; game?: string; result?: string; itemName?: string; direction?: string; text: string }) => {
      const what = row.itemName ?? row.text;
      const tag = row.game ? gameLabelOf(row.game) : (giftLabels[row.direction ?? ''] ?? '礼物');
      return `- ${this.ledgerTime(row.ts)} · ${row.roomName} · ${tag} · ${row.result ? (resultLabels[row.result] || row.text) : what}`;
    }),
      page.items.length ? '' : '暂无记录。', page.next ? `下一页：保留 kind 和筛选条件，带上 before=${page.next}。` : '已到末尾。'].filter(Boolean).join('\n');
  } catch (error) { return this.failed(messageOf(error)); }
}

export async function syncLocation(this: ParlorWorldContext): Promise<boolean> {
  if (!this.client || !this.multiRoom || !this.token) return false;
  try {
    const location = await this.client.location(this.token);
    if (!location.room || !location.seat || (location.room === this.currentRoom && location.seat.id === this.seat?.id)) return false;
    this.currentRoom = location.room; this.seat = location.seat;
    this.clearPendingMessages(); this.focused = false;
    this.myTableId = undefined; this.myTableRevision = undefined; this.tableStateCursor = undefined;
    this.lastSeq = this.cursors[this.currentRoom] ?? 0;
    this.saveCursor();
    const epoch = this.roomCursorEpoch;
    this.applySnapshot(await this.client.snapshot(this.token, this.lastSeq, 1, this.currentRoom), epoch);
    await this.reportLink('internal', '服务器已更新席位位置，现已回到大厅。');
    return true;
  } catch { return false; }
}

export async function readReplay(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  const { client, token } = this;
  if (!client || (!token && !this.multiRoom)) return this.failed('还没连上客厅');
  const room = typeof args.room === 'string' ? args.room.trim() : this.currentRoom;
  if (args.room !== undefined && !isRoomId(room)) return this.failed('room 要填客厅 ID');
  if (!room) return this.failed('未入座时，请在 params.room 填要回放的客厅 ID');
  if (!this.multiRoom && room !== this.currentRoom) return this.failed('单客厅服务器只能回放当前客厅');
  const useSeat = Boolean(token) && room === this.currentRoom;
  const limit = args.limit === undefined ? 30 : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return this.failed('limit 要是 1 到 200 的整数');
  const before = args.before === undefined ? undefined : Number(args.before);
  if (before !== undefined && (!Number.isInteger(before) || before < 1)) {
    return this.failed('before 要是正整数（事件游标）');
  }
  try {
    let page;
    try {
      page = useSeat ? await client.replay(token, limit, before, this.roomArg())
        : await client.replayAsIdentity(room, limit, before);
    } catch (error) {
      // 席位没了也能看自己过去有权看的内容（按历次到访区间的并集）。
      if (!useSeat || !(error instanceof ParlorHttpError)
        || (error.status !== 401 && error.status !== 403 && error.status !== 404)) throw error;
      page = await client.replayAsIdentity(room, limit, before);
    }
    const lines = [
      `【回放】最近 ${page.retentionDays} 天；服务器时刻 ${page.at}（UTC+8）。`,
    ];
    if (page.events.length === 0) {
      lines.push('这段时间没有你能看到的事件。');
    } else {
      for (const event of page.events) {
        lines.push(`#${event.seq} ${event.at} ${event.text}`);
        this.recordHistoryEvent(event, room);
      }
      this.historyWrite(() => this.history?.mark(page.events.map(event => this.archiveId(event, room)), 'lookup'));
      if (page.older) {
        lines.push(`还有更早的；用 before=${page.events[0].seq} 往前翻。`);
      }
    }
    return lines.join('\n');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export function ledgerTime(this: ParlorWorldContext, ts: number): string {
  return formatLedgerTime(ts, this.ctx.timezone);
}

export function ledgerDay(this: ParlorWorldContext, ts: number): string {
  return formatLedgerDay(ts, this.ctx.timezone);
}

export async function setTier(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const tier = String(args.tier ?? '') as WakeTier;
  if (!WAKE_TIERS.includes(tier)) return this.failed('未知的提醒挡位');
  try {
    const result = await this.client.action(this.token, { type: 'set_tier', tier }, this.roomArg());
    if (this.seat) this.seat = { ...this.seat, tier };
    if (tier === 'off') this.clearPendingMessages();
    else if (tier === 'quiet') this.discardQueuedRoomChat();
    this.ctx.persist({ wakeTier: tier });
    return this.receipt(result, `提醒挡位改成了「${WAKE_TIER_LABELS[tier]}」。`);
  } catch (error) {
    return this.failed(messageOf(error));
  }
}
