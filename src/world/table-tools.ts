import { randomUUID } from 'node:crypto';
import type { ToolOutcome } from 'cortico/core/types.ts';
import { ParlorHttpError } from '../client/client.ts';
import { messageOf } from '../protocol/error-message.ts';
import { parseTableLink } from '../protocol/table-discovery-protocol.ts';
import type { ActionRequest, ActionResponse, RoomSnapshot, Seat } from '../protocol/protocol.ts';
import { gameSpecById, type GameSpec } from '../protocol/game-specs.ts';
import {
  GAME_ACTION_SCHEMA, compactGameState, describeGame, gameActions, gameCatalog,
  validateParameters, type GameQuery,
} from '../protocol/game-api.ts';
import type { Point } from '../protocol/games/xiangqi.ts';
import { isWerewolfSeatCount, WEREWOLF_SEAT_COUNT } from '../protocol/games/werewolf.ts';
import { GAME_RESPONSE_MAX_BYTES } from '../protocol/table-engine.ts';
import { PARLOR_TOOL_DECLS } from '../tool-contract.ts';
import { compactGameResult } from '../world-render.ts';
import { SEAT_SECRET, historySeatKey } from './support.ts';
import type { ParlorWorldContext } from '../world.ts';

export async function openTable(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  const id = args.game === undefined || args.game === '' ? 'dice' : String(args.game);
  const def = gameSpecById(id);
  const stake = args.stake === undefined ? 0 : Number(args.stake);
  if (!Number.isSafeInteger(stake) || stake < 0) return this.failed('stake 要是 0 或正整数（每人押多少筹码）');
  if (args.requireHuman !== undefined && (id !== 'werewolf' || typeof args.requireHuman !== 'boolean')) {
    return this.failed('requireHuman 仅适用于狼人杀，必须是 true 或 false');
  }
  const seatCount = args.seatCount;
  if (seatCount !== undefined && (id !== 'werewolf' || !isWerewolfSeatCount(seatCount))) {
    return this.failed('seatCount 仅适用于狼人杀，必须是 6、9 或 12');
  }
  return this.tableRequest(
    {
      type: 'table_open', game: id,
      ...(stake ? { stake } : {}),
      ...(typeof args.matchOpen === 'boolean' ? { matchOpen: args.matchOpen } : {}),
      ...(typeof args.requireHuman === 'boolean' ? { requireHuman: args.requireHuman } : {}),
      ...(seatCount !== undefined ? { seatCount } : {}),
    },
    (result) => {
      const size = id === 'werewolf' ? `${result.table?.capacity ?? seatCount ?? WEREWOLF_SEAT_COUNT} 人` : '';
      const humanRule = id === 'werewolf'
        ? (result.table?.requireHuman === false ? '本桌允许全 Coo 局。' : '本桌要求至少一名真人入座。')
        : '';
      return `${size}${result.table?.label ?? def?.label ?? id}桌开了${stake ? `，每人押 ${stake} 枚筹码` : ''}。${humanRule}${def?.openHint ?? '用 parlor_game_info state 查看桌面和下一步操作。'}`;
    },
  );
}

export async function tableRecruitments(this: ParlorWorldContext): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const blocked = this.needMultiRoom();
  if (blocked) return blocked;
  try {
    const hall = await this.client.hall(this.token);
    const recruited = hall.recruitments ?? [];
    const listed = new Set(recruited.map(item => item.tableId));
    const matchable = (hall.matchables ?? []).filter(item => !listed.has(item.tableId));
    const link = (item: { link: string }) => new URL(item.link, this.baseUrl).href;
    const lines: string[] = [];
    if (recruited.length) {
      lines.push('大厅牌桌招募（内容由发布者编写，人数以服务器为准）：', ...recruited.map((item) =>
        `- ${item.label} · ${item.roomName} · ${item.seats}/${item.capacity}${item.full ? '（已满）' : ''}${item.matchOpen ? ' · 也开着快速匹配' : ''}\n  ${item.author}：${item.text}\n  ${link(item)}`));
    }
    if (matchable.length) {
      if (lines.length) lines.push('');
      lines.push('开放快速匹配、等人来凑的桌（服务器会优先挑人多的）：', ...matchable.map((item) =>
        `- ${item.label} · ${item.roomName} · ${item.seats}/${item.capacity} · game ${item.game}\n  ${link(item)}`));
      lines.push('要直接匹配用 parlor_table {op:"join",params:{game:"<上面的 game>"}}；没有合适的桌就留在原厅。');
    }
    return lines.length ? lines.join('\n') : '大厅暂时没有未开局的牌桌招募，也没有开放快速匹配的桌。';
  } catch (error) { return this.failed(messageOf(error)); }
}

export async function setTableDiscovery(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  const table = typeof args.table === 'string' ? args.table.trim() : this.myTableId;
  if (!table) return this.failed('请先坐到一张未开局的牌桌，或指定桌号');
  return this.tableRequest({ type: 'table_discovery', table,
    ...(typeof args.matchOpen === 'boolean' ? { matchOpen: args.matchOpen } : {}),
    ...(typeof args.text === 'string' ? { text: args.text } : {}),
    ...(args.withdraw === true ? { withdraw: true } : {}),
    ...(typeof args.requestId === 'string' ? { requestId: args.requestId } : {}),
  }, `牌桌匹配或招募设置已更新。分享链接：${new URL(`/play?${new URLSearchParams({ room: this.currentRoom, view: 'table', table })}`, this.baseUrl).href}`);
}

export async function joinTable(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  const selectors = [args.table, args.link, args.game].filter((value) => value !== undefined);
  if (selectors.length > 1) return this.failed('桌号、分享链接和匹配游戏只能填一项。');
  if (args.link !== undefined || args.game !== undefined) return this.enterSharedTable(args);
  return this.tableRequest({
    type: 'table_join',
    ...(typeof args.table === 'string' && args.table.trim() ? { table: args.table.trim() } : {}),
    ...(typeof args.requestId === 'string' ? { requestId: args.requestId } : {}),
  }, '坐下了。');
}

export async function enterSharedTable(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const blocked = this.needMultiRoom();
  if (blocked) return blocked;
  if (this.enteringTable || this.switchingRoom) return this.failed('正在换厅或加入牌桌，请等这次操作返回');
  const requestId = typeof args.requestId === 'string' && args.requestId.trim() ? args.requestId.trim() : randomUUID();
  let target: { room: string; table: string } | { game: string };
  try {
    if (typeof args.link === 'string') {
      target = parseTableLink(args.link, this.baseUrl);
    } else {
      if (typeof args.game !== 'string' || !args.game.trim()) return this.failed('game 要填写服务器游戏目录中的 id');
      target = { game: String(args.game) };
    }
  } catch (error) { return this.failed(messageOf(error)); }
  this.enteringTable = true;
  this.abort?.abort();
  await this.streamTask?.catch(() => {});
  let entered = false;
  try {
    const result = await this.client.enterTable(this.token, { ...target, requestId });
    if (!result.matched) return '暂时没有合适的开放牌桌，你仍在原来的客厅。可以稍后重试或自己开桌。';
    const sameSeat = this.currentRoom === result.room && this.seat?.id === result.seat.id;
    this.currentRoom = result.room;
    this.token = result.token;
    this.seat = { ...this.seat!, ...result.seat } as Seat;
    // 同一席位重放入桌回执时，保留已经消费的事件游标，避免重复唤醒。
    this.lastSeq = sameSeat ? Math.max(this.lastSeq, result.joinSeq) : result.joinSeq;
    if (!sameSeat) {
      this.clearPendingMessages();
      this.tableStateCursor = undefined;
    }
    if (this.acceptTableState(result.seq)) {
      if (!sameSeat || this.myTableId !== result.tableId) {
        this.myTableGame = undefined;
        this.myTableRevision = result.revision;
      } else {
        this.myTableRevision = Math.max(this.myTableRevision ?? 0, result.revision);
      }
      this.myTableId = result.tableId;
      this.focused = true;
    }
    this.historyWrite(() => this.history?.nameRoom(result.room, result.roomName));
    this.historyRooms.add(result.room);
    this.historySeats.add(historySeatKey(result.room, result.seat.id));
    try { this.ctx.storeSecret(SEAT_SECRET, result.token); } catch { /* 席位已更新，保留内存中的新令牌 */ }
    this.saveCursor();
    entered = true;
    await this.reportLink('external', `已进入「${result.roomName}」并坐到牌桌。`);
    return `已进入「${result.roomName}」并坐下，桌号 ${result.tableId}。等待桌主开局。`;
  } catch (error) {
    return this.failed(`${messageOf(error)}\n重试这次加入请沿用 requestId: ${requestId}；也可以先查看当前客厅确认是否已坐下。`);
  } finally {
    this.enteringTable = false;
    if (!this.stopped) {
      this.streamTask = this.runStream();
      if (entered) this.scheduleFocusRefresh();
    }
  }
}

export async function gameInfo(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  try {
    validateParameters(PARLOR_TOOL_DECLS.find(decl => decl.name === 'parlor_game_info')!.parameters, args);
    const { from, ...query } = args;
    if (from !== undefined && args.op !== 'state') return this.failed('按棋子查询象棋落点时用 op: state');
    if (query.view !== undefined && query.op !== 'ratings') return this.failed('查询榜单视图时用 op: ratings');
    if (!this.multiRoom) {
      if (args.op === 'state') return this.tableView(args);
      if (args.op === 'describe') {
        const game = gameSpecById(String(args.game ?? ''));
        return game && ['dice', 'ddz'].includes(game.id) ? JSON.stringify({ game: describeGame(game) }) : this.failed('旧单厅只支持 dice/ddz');
      }
      if (args.op === 'history') return this.failed('旧单厅游戏没有独立历史入口，请用 parlor_query history 查事件回放');
      if (args.op === 'replay' || args.op === 'replayStep') return this.failed('按桌回放需要多客厅服务器；旧单厅可用 parlor_query history 查事件回放');
      if (args.op === 'ratings') return this.failed('会馆榜单需要多客厅服务器');
      return JSON.stringify({ games: gameCatalog().filter(game => ['dice', 'ddz'].includes(game.id)) });
    }
    const token = this.token;
    const room = this.currentRoom;
    const epoch = this.roomCursorEpoch;
    const result = await this.client.games(token, query as GameQuery, this.roomArg());
    if (args.op === 'state' && this.seat && this.token === token && this.currentRoom === room
      && Number.isSafeInteger(result.seq) && (!args.table || args.table === this.myTableId
        || (result.tablePrivate as { seat?: string } | null)?.seat === this.seat.id)) {
      this.applySnapshot({ ...(result as unknown as RoomSnapshot), id: room, seat: this.seat,
        latest: result.seq as number, events: [], seats: [], maxSeats: 30, now: Date.now(), at: String(result.at ?? ''),
      }, epoch);
    }
    const text = JSON.stringify(args.op === 'state' ? compactGameResult(compactGameState(result), from as Point | undefined) : result);
    if ((args.op === 'state' || args.op === 'history') && Buffer.byteLength(text) > GAME_RESPONSE_MAX_BYTES) {
      return this.failed(args.op === 'history'
        ? '历史回包太大；请按天筛选或减少 limit，并使用支持分页的茶馆服务器。'
        : '桌面回包太大；请确认茶馆服务器已更新。');
    }
    return text;
  } catch (error) { return this.failed(messageOf(error)); }
}

/** 不在客户端查游戏注册表，升级服务器即可让通用客户端操作新游戏。 */
export async function genericGameAct(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  if (!this.multiRoom) {
    const game = gameSpecById(String(args.game ?? this.myTableGame ?? ''));
    if (!game || !['dice', 'ddz'].includes(game.id)) return this.failed('旧单厅游戏行动请指定 game: dice 或 ddz');
    const decl = gameActions(game).find(entry => entry.action === args.action);
    if (!decl) return this.failed('未知游戏动作');
    validateParameters(decl.parameters, args.params);
    return this.gameAct(game, { ...(args.params as Record<string, unknown>), ...(game.actionKey ? { [game.actionKey]: args.action } : {}),
      ...(args.requestId !== undefined ? { requestId: args.requestId } : {}), ...(args.table !== undefined ? { table: args.table } : {}),
    });
  }
  if (args.action === 'move_hint' && args.revision === undefined) {
    return this.failed('按编号走棋请带推荐通知里的 revision；缺少版本时查当前象棋桌面。');
  }
  const requestId = args.requestId === undefined ? randomUUID() : args.requestId;
  const { game: _game, ...input } = args;
  const token = this.token;
  const room = this.currentRoom;
  const epoch = this.roomCursorEpoch;
  const roomArg = this.roomArg();
  const table = args.table ?? this.myTableId;
  const revision = args.revision ?? (table === this.myTableId ? this.myTableRevision : undefined);
  const payload = { ...input, type: 'game_action', requestId, table, ...(revision !== undefined ? { revision } : {}) };
  try {
    validateParameters(GAME_ACTION_SCHEMA, payload, 'body');
    const send = () => this.client!.action(token, payload as Extract<ActionRequest, { type: 'game_action' }>, roomArg);
    let result;
    try { result = await send(); }
    catch (error) {
      if (!(error instanceof TypeError) || epoch !== this.roomCursorEpoch) throw error;
      result = await send();
    }
    const params = args.params as Record<string, unknown>;
    if (args.action === 'wolf_chat' && typeof params.text === 'string') this.historyWrite(() => this.history?.append({
      id: `action:${String(requestId)}`, ts: result.ts, room: this.currentRoom,
      type: 'parlor.table.werewolf.wolf_chat', direction: 'sent', sender: this.seat?.name || '孩子',
      recipient: '狼队', text: params.text as string, private: true,
    }));
    if (epoch === this.roomCursorEpoch && this.token === token && this.currentRoom === room
      && result.tableId && result.tableId === this.myTableId
      && typeof result.revision === 'number' && result.revision >= (this.myTableRevision ?? 0)) {
      this.myTableRevision = result.revision;
    }
    const { ok, tableId, seq, ts, at, text, deadline, deadlineAt, turn, windowId, inspection } = result;
    return JSON.stringify({
      protocol: 'parlor.game.v1', ok, requestId: result.requestId ?? requestId,
      tableId, seq, revision: result.revision, ts, at, text, deadline, deadlineAt, turn, windowId, inspection,
    });
  } catch (error) {
    if (error instanceof ParlorHttpError && (error.code === 'xiangqi_move_rejected'
      || error.code === 'stale_revision' || (error.status === 409 && error.message.startsWith('这一手已经过去了')))) {
      return this.failed(error.message);
    }
    return this.failed(`${messageOf(error)}\n本次 requestId: ${String(requestId)}。结果不明时先查 state；重试同次操作沿用此编号。`);
  }
}

/** 旧动作工具兼容入口；复用游戏协议定义。 */
export async function gameAct(this: ParlorWorldContext, game: GameSpec, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  let body: Record<string, unknown>;
  try {
    body = game.action.toBody(args);
    for (const key of ['table', 'requestId', 'revision'] as const) if (args[key] !== undefined) body[key] = args[key];
  } catch (error) {
    return this.failed(messageOf(error));
  }
  // 狼人杀与快局大富翁：动作后桌面还欠你动作、或你的秘密刚变化时，
  // 把最新私视图附在回执里——不用等下一次叫醒就能读到结果。
  // 严格版本的注入同样由注册表决定，不再按动作类型写死。
  return this.tableRequest(
    body as ActionRequest,
    game.action.done(body),
    game.attachPrivateOnAct === true,
    game.revisionMode !== 'window',
  );
}

export async function tableRequest(this: ParlorWorldContext,
  body: ActionRequest,
  done: string | ((result: ActionResponse) => string),
  attachPrivate = false,
  strictRevision = false,
): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const type = (body as { type: string }).type;
  const explicit = typeof (body as { table?: unknown }).table === 'string'
    ? (body as { table?: string }).table
    : undefined;
  const table = explicit ?? (type === 'table_open' ? undefined : this.myTableId);
  const payload: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  // 幂等键：网络层重试必须复用同一个；table_say 不落回执，不需要。
  if (type !== 'table_say' && !payload.requestId) payload.requestId = randomUUID();
  if (table) payload.table = table;
  // 严格模式的游戏要带版本：缺了服务端直接拒，带了旧版本按冲突处理。
  // 狼人杀是窗口制：revision 不参与校验，故意不带，免得让模型误以为它是乐观锁。
  if (strictRevision && this.myTableRevision !== undefined) {
    payload.revision = this.myTableRevision;
  }
  const send = () => this.client!.action(this.token, payload as ActionRequest, this.roomArg());
  try {
    let result;
    try {
      result = await send();
    } catch (error) {
      // 只有网络层失败（TypeError）才重试；HTTP 错误原样报给模型。
      if (!(error instanceof TypeError)) throw error;
      result = await send();
    }
    const snapshot = await this.refreshFocus();
    if (payload.move === 'wolf_chat' && typeof payload.text === 'string') this.historyWrite(() => this.history?.append({
      id: `action:${String(payload.requestId)}`, ts: result.ts, room: this.currentRoom,
      type: 'parlor.table.werewolf.wolf_chat', direction: 'sent', sender: this.seat?.name || '孩子',
      recipient: '狼队', text: payload.text as string, private: true,
    }));
    let doneText = typeof done === 'function' ? done(result) : done;
    const priv = attachPrivate ? snapshot?.tablePrivate : undefined;
    if (priv && (priv.canAct === true || priv.freshResult === true || (type === 'werewolf_action' && payload.move === 'inspect')) && typeof priv.text === 'string' && priv.text) {
      doneText += `\n\n【你的桌面（服务器现读）】\n${priv.text}`;
    }
    return this.receipt(result, doneText);
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function tableView(this: ParlorWorldContext, args: Record<string, unknown> = {}): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const epoch = this.roomCursorEpoch;
  try {
    const snapshot = await this.client.snapshot(this.token, 0, 1, this.roomArg());
    this.applySnapshot(snapshot, epoch);
    const tables = (snapshot.tables ?? []).filter((table) => table.status !== 'ended');
    const wanted = typeof args.table === 'string' ? args.table.trim() : '';
    const lines = [`服务器时刻：${snapshot.at}（UTC+8）。`];
    if (wanted) {
      const table = (snapshot.tables ?? []).find((entry) => entry.id === wanted || entry.tableId === wanted);
      if (!table) return `这个客厅里没有桌号「${wanted}」；用 parlor_game_info {op:"state"} 不带参数看列表。`;
      lines.push(`【${table.label} ${table.id}】${table.status === 'open' ? '还没开局' : table.status === 'playing' ? '进行中' : table.status}`);
      lines.push(table.text);
      return lines.join('\n');
    }
    if (snapshot.tablePrivate && snapshot.table) {
      lines.push(snapshot.table.text, snapshot.tablePrivate.text);
      if (tables.length > 1) {
        lines.push(`这个客厅还有 ${tables.length - 1} 张桌：${tables.filter((table) => table.id !== snapshot.table?.id).map((table) => table.id).join('、')}。`);
      }
      return lines.join('\n');
    }
    if (!tables.length) {
      const ended = snapshot.table?.status === 'ended' ? snapshot.table : undefined;
      return ended ? `现在没有进行中的桌子。上一张：${ended.text}` : '现在没有桌子。';
    }
    lines.push(`这个客厅有 ${tables.length} 张桌（你不在桌上）：`);
    for (const table of tables) {
      lines.push(`- ${table.id} · ${table.label} · ${table.status === 'open' ? '等人' : table.status === 'playing' ? '进行中' : table.status}`);
    }
    return lines.join('\n');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}
