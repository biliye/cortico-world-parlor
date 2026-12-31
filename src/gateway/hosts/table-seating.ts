import { checkTableCooldown } from './table-cooldown.ts';
import { serializeOpenState } from './table-activity.ts';
import { recruitReplacements } from './recruit-snapshot.ts';
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../db/db.ts';
import { lockCooRows, lockRoomRow, lockTableRow } from '../storage/locks.ts';
import { HostError } from '../http/host-error.ts';
import { gameById, gameIds, gameLabelOf } from '../games/registry.ts';
import { isUniqueViolation } from '../storage/errors.ts';
import { tableCapacity, tableSeatCapacity, type TableEngine, type TableEvent, type TableStep } from '../../protocol/table-engine.ts';
import { TABLE_FULL_NOTICE_COOLDOWN_MS, tableFullNotice } from '../../protocol/protocol.ts';
import { isWerewolfSeatCount, WEREWOLF_SEAT_COUNT } from '../../protocol/games/werewolf.ts';
import type { LiveTable } from './table-settlement.ts';
import {
  MAX_LIVE_TABLES, type TableReceipt, type StartReceipt, type TableOpenResult,
  type TableLeaveResult, type TableJoinResult, type TableRematchResult, asHostError, isLive,
} from './table-support.ts';
import type { TableHostContext } from './table-host.ts';

/**
 * `internal` 只给「再来一局」这类内部调用：让它用自己的动作名和回执内容记一次，
 * 而不是再派生一个请求号（`x#rematch`）往下传 —— 那个后缀在 HTTP 层是合法请求号，
 * 客户端自己用同名字符串开过桌时，派生键就会把别人早关掉的桌当成这次的「已处理」。
 */
export async function open(this: TableHostContext,
  cooId: string,
  input: { game?: string; clientVersion?: string; matchOpen?: boolean; requireHuman?: boolean; seatCount?: unknown } = {},
  requestId?: string,
  internal?: { receiptKey?: unknown; receiptExtra?: Record<string, string | number | boolean> },
): Promise<TableOpenResult> {
  // 开桌还没有 tableId，用房间级键；开桌与「数桌上限」要串行。
  const releaseOpen = await this.lockTable('#room');
  try {
  const seat = await this.requireSeat(cooId);
  if (seat.kind === 'observer') throw new HostError('forbidden', '观看者不能开桌');
  // 回执要排在「一人一桌」「桌数上限」前面查：同一张单的第二次投递拿到房间锁时，
  // 第一次往往已经把桌开好、人也坐进去了 —— 先查状态就会把重传当成冲突拒掉。
  const id = input.game ?? 'dice';
  const seatCount = input.seatCount;
  const openKey = internal?.receiptKey ?? {
    type: 'table_open', game: id,
    ...(input.matchOpen ? { matchOpen: true } : {}),
    ...(input.requireHuman ? { requireHuman: true } : {}),
    ...(seatCount !== undefined && seatCount !== WEREWOLF_SEAT_COUNT ? { seatCount } : {}),
  };
  const replay = await this.replayReceipt(cooId, requestId, openKey);
  if (replay) {
    const at = this.now();
    return {
      tableId: replay.tableId,
      event: {
        seq: await this.events.latest(this.roomId),
        ts: at,
        type: 'parlor.table.open',
        from: 'system',
        scope: { kind: 'room' },
        text: '（同一次开桌请求已经处理过）',
        data: { tableId: replay.tableId, replayed: true },
      },
      receipt: replay,
    };
  }
  if (this.liveTables().length >= MAX_LIVE_TABLES) {
    throw new HostError('conflict', `这个客厅已经有 ${MAX_LIVE_TABLES} 张没结束的桌子了`);
  }
  const mine = await this.tableOf(cooId);
  if (mine && isLive(mine.engine.status)) {
    throw new HostError('conflict', `你已经在一张${mine.engine.label}桌上了；一人同时只参与一张`);
  }
  const def = gameById(id);
  if (!def) throw new HostError('invalid', `不认识的桌子：现在有 ${gameIds().join(' / ')}`);
  if (input.requireHuman !== undefined && id !== 'werewolf') {
    throw new HostError('invalid', 'requireHuman 仅适用于狼人杀');
  }
  if (seatCount !== undefined && (id !== 'werewolf' || !isWerewolfSeatCount(seatCount))) {
    throw new HostError('invalid', 'seatCount 仅适用于狼人杀，必须是 6、9 或 12');
  }
  const now = this.now();
  // 先手座位在开桌时定：棋类与斗地主不再让开桌的人默认占先手。
  const capacity = tableCapacity(def.id);
  const engine = def.create({
    host: {
      id: seat.id,
      name: seat.name,
      kind: seat.kind === 'human' ? 'human' : 'pet',
      ...(typeof input.clientVersion === 'string' && input.clientVersion ? { clientVersion: input.clientVersion } : {}),
    },
    now,
    requireHuman: input.requireHuman,
    seatCount,
    ...(def.randomizeFirstSeat && capacity > 1 ? { firstSeat: this.randomSeat(capacity) } : {}),
    ...(this.turnMs !== undefined ? { turnMs: this.turnMs } : {}),
  });
  const stateJson = serializeOpenState(engine);
  const table: LiveTable = {
    id: `t-${randomUUID()}`,
    game: def.id,
    engine,
    hostSeatId: seat.id,
    hostName: seat.name,
    createdAt: now,
    openDeadlineAt: now + this.openMs,
    revision: 1,
    stateJson,
    frozen: false,
    autoSeats: new Set(),
  };
  const receipt: TableReceipt = { tableId: table.id, revision: table.revision };
  const event = await withTransaction(this.db, async () => {
    await lockCooRows(this.db, [cooId]);
    await lockRoomRow(this.db, this.roomId);
    await checkTableCooldown(this.db, cooId, this.now());
    await this.insertTableRow(table, 'open', now, stateJson);
    if (input.matchOpen) await this.db.prepare(
      'INSERT INTO table_discovery(table_id, match_open, updated_at, recruit_version) VALUES (?, 1, ?, 1)',
    ).run(table.id, now);
    await this.insertTableSeat(table.id, seat.id, cooId, 0, false, now);
    await this.insertActivePlayer(cooId, table.id, now);
    const appended = await this.events.append(this.roomId, {
      type: 'parlor.table.open',
      ts: now,
      from: 'system',
      scope: { kind: 'room' },
      text: `${seat.name} 开了一张${def.label}桌。`,
      // 开桌即开放匹配也要带上招募字段：这类桌不会再发 discovery 事件，
      // 桌外 Coo 只靠 open 事件才能知道「这张桌可以匹配」。
      data: {
        game: def.id, tableId: table.id,
        ...(input.matchOpen ? {
          ...await recruitReplacements(this.db, table.id, now),
          matchOpen: true, seats: 1, capacity: seatCount ?? tableCapacity(def.id), recruitVersion: 1,
        } : {}),
      },
    });
    await this.finishReceipt(receipt, engine);
    // 内部调用（再来一局）多带 joined / created / game：返回给调用方的回执要和
    // 落库那条完全一致，否则重放（读到落库值）与首次返回（读内存值）会对不上。
    if (internal?.receiptExtra) Object.assign(receipt, internal.receiptExtra);
    await this.storeReceipt(cooId, requestId, table.id, openKey, receipt, now);
    // 开桌这一刻就是「数据库还能写」的证据；刚开桌就崩，也不会把停机时长算错。
    await this.markHealthy(now);
    return appended;
  });
  this.db.afterCommit(() => {
    this.tables.set(table.id, table);
    this.pruneEnded();
  });
  return { tableId: table.id, event, receipt };
  } finally {
    releaseOpen();
  }
}

export async function join(this: TableHostContext, cooId: string, tableId?: string, requestId?: string, clientVersion?: string, transition?: {
  before: () => Promise<void>;
  after: (result: TableJoinResult) => Promise<void>;
}): Promise<TableJoinResult> {
  const table = this.resolveOpenTable(tableId);
  const release = await this.lockTable(table.id);
  try {
    // 持有桌队列直到最外层事务提交，不能在 SAVEPOINT 后提前让下一位读旧引擎。
    return await withTransaction(this.db, async () => {
      await transition?.before();
      const joined = await this.joinLocked(cooId, table, requestId, clientVersion);
      await transition?.after(joined);
      return joined;
    });
  } finally { release(); }
}

/**
 * 「再来一局」：本厅已有同玩法、还开着、没坐满的桌就并进去，没有就开一张新的。
 *
 * 不复用刚结束的那张桌：`table_finalizations` 以 table_id 为主键，同一张桌打第二局
 * 会撞主键，也会让 `settle()` 的幂等守卫把第二局结算静默跳过。结算时席位与
 * 「一人一桌」都已释放，所以新桌就是一张普通的桌，不需要动任何表结构。
 */
export async function rematch(this: TableHostContext,
  cooId: string,
  input: { game?: string; clientVersion?: string; requireHuman?: boolean; seatCount?: unknown } = {},
  requestId?: string,
): Promise<TableRematchResult> {
  type RematchReceipt = TableReceipt & { joined?: boolean; created?: boolean; game?: string };
  // 回执按「原样输入」算：game 缺省时不掺进 mine.game，否则重放时拼不出同一个 hash。
  const key = {
    type: 'table_rematch',
    game: input.game ?? null,
    seatCount: input.seatCount ?? null,
    requireHuman: input.requireHuman ?? null,
  };
  // 回执里带着当时的玩法：重放时场上可能已经换了桌，甚至已经不在任何桌上。
  const asResult = (receipt: RematchReceipt, fallbackGame?: string): TableRematchResult => ({
    tableId: receipt.tableId,
    game: receipt.game ?? fallbackGame ?? '',
    joined: receipt.joined ?? false,
    created: receipt.created ?? false,
    receipt,
  });

  // 重传先看回执，不用知道「现在」坐在哪张桌 —— 客户端可以省略 game，也可以已经离桌。
  const early = await this.replayReceipt(cooId, requestId, key) as RematchReceipt | null;
  if (early) return asResult(early, input.game);

  const mine = await this.tableOf(cooId);
  const id = input.game ?? mine?.game;
  if (!id) throw new HostError('invalid', '要指定玩法才能再来一局');
  const def = gameById(id);
  if (!def) throw new HostError('invalid', `不认识的桌子：现在有 ${gameIds().join(' / ')}`);
  if (input.seatCount !== undefined && (def.id !== 'werewolf' || !isWerewolfSeatCount(input.seatCount))) {
    throw new HostError('invalid', 'seatCount 仅适用于狼人杀，必须是 6、9 或 12');
  }
  if (mine && isLive(mine.engine.status)) {
    if (mine.game !== def.id) {
      throw new HostError('conflict', `你已经在一张${mine.engine.label}桌上了；一人同时只参与一张`);
    }
    // 已经在同玩法的桌上：把他带回那张桌，不当成错误（重连/连点两次都会走到这）。
    // 锁住自己这一行再写回执，并发重传才会拿到同一个结果，而不是撞唯一键。
    return withTransaction(this.db, async () => {
      await lockCooRows(this.db, [cooId]);
      const again = await this.replayReceipt(cooId, requestId, key) as RematchReceipt | null;
      if (again) return asResult(again, def.id);
      const receipt: RematchReceipt = {
        tableId: mine.id, revision: mine.revision, game: def.id, joined: false, created: false,
      };
      await this.storeReceipt(cooId, requestId, mine.id, key, receipt, this.now());
      return asResult(receipt, def.id);
    });
  }
  // liveTables() 已按开桌时间升序：同玩法先开的桌先坐满，不会一直空着最早那张。
  // 容量取候选桌自己的席数（狼人杀可以是 6/9/12），并按本次请求的人数筛，别把人塞进人数不符的局。
  const wanted = isWerewolfSeatCount(input.seatCount) ? input.seatCount : undefined;
  const candidates = this.liveTables().filter((table) => table.engine.status === 'open'
    && table.game === def.id && !table.frozen && this.now() < table.openDeadlineAt
    && (wanted === undefined || tableSeatCapacity(table.engine) === wanted));
  for (const table of candidates) {
    // 候选是锁外选的，最后一张席随时会被别人抢走：拿到桌锁后再确认一次，
    // 满了就换下一张，而不是把人踹回去看「最多 N 个人」。
    const release = await this.lockTable(table.id);
    try {
      const attempt = await withTransaction(this.db, async () => {
        await lockCooRows(this.db, [cooId]);
        await lockRoomRow(this.db, this.roomId);
        const again = await this.replayReceipt(cooId, requestId, key) as RematchReceipt | null;
        if (again) return { kind: 'done' as const, result: asResult(again, def.id) };
        if (table.frozen || table.engine.status !== 'open' || this.now() >= table.openDeadlineAt) {
          return { kind: 'miss' as const };
        }
        if (table.engine.seatIds().length >= tableSeatCapacity(table.engine)) return { kind: 'miss' as const };
        const joined = await this.joinLocked(cooId, table, undefined, input.clientVersion);
        const receipt: RematchReceipt = {
          ...joined.receipt, game: def.id, joined: true, created: false,
        };
        await this.storeReceipt(cooId, requestId, table.id, key, receipt, this.now());
        return { kind: 'done' as const, result: asResult(receipt, def.id) };
      });
      if (attempt.kind === 'done') return attempt.result;
    } finally {
      release();
    }
  }
  // 没有空位就自己开一张：回执与开桌写在同一个事务里（`open` 负责），
  // 回执写不进去就整笔回滚，不会留下「桌开了但接口报错」的半截状态。
  const opened = await this.open(cooId, {
    game: def.id,
    ...(input.clientVersion ? { clientVersion: input.clientVersion } : {}),
    ...(input.requireHuman !== undefined ? { requireHuman: input.requireHuman } : {}),
    ...(input.seatCount !== undefined ? { seatCount: input.seatCount } : {}),
  }, requestId, { receiptKey: key, receiptExtra: { game: def.id, joined: true, created: true } });
  return asResult(opened.receipt as RematchReceipt, def.id);
}

export async function joinLocked(this: TableHostContext, cooId: string, table: LiveTable, requestId?: string, clientVersion?: string): Promise<TableJoinResult> {
  await lockCooRows(this.db, [cooId]);
  await lockRoomRow(this.db, this.roomId);
  const seat = await this.requireSeat(cooId);
  if (seat.kind === 'observer') throw new HostError('forbidden', '观看者不能上桌');
  const mine = await this.tableOf(cooId);
  if (mine && isLive(mine.engine.status)) {
    throw new HostError('conflict', `你已经在一张${mine.engine.label}桌上了；一人同时只参与一张`);
  }
  const replay = await this.replayReceipt(cooId, requestId, { type: 'table_join', tableId: table.id });
  if (replay) {
    return {
      event: {
        seq: await this.events.latest(this.roomId),
        ts: this.now(),
        type: 'parlor.table.join',
        from: 'system',
        scope: { kind: 'room' },
        text: '（同一次入桌请求已经处理过）',
        data: { tableId: table.id, replayed: true },
      },
      tableId: table.id,
      receipt: replay,
    };
  }
  if (table.frozen) throw new HostError('conflict', '这张桌子恢复失败，已经被隔离开了');
  if (table.engine.status !== 'open' || this.now() >= table.openDeadlineAt) {
    throw new HostError('conflict', '这张桌子已经开始、关闭或过期了');
  }
  if (await lockTableRow(this.db, table.id) !== table.revision) {
    throw new HostError('conflict', '这张桌子已经变化，请刷新后重试');
  }
  const now = this.now();
  const draft = await this.draft(table);
  let event: TableEvent;
  try {
    event = draft.join({
      id: seat.id,
      name: seat.name,
      // 玩家类型从服务端席位行来，不信客户端自报；版本由 World 连接头带来。
      kind: seat.kind === 'human' ? 'human' : 'pet',
      ...(clientVersion ? { clientVersion } : {}),
    });
  } catch (error) {
    return asHostError(error);
  }
  const revision = table.revision + 1;
  const stateJson = serializeOpenState(draft, table.stateJson);
  const receipt: TableReceipt = { tableId: table.id, revision };
  const appended = await withTransaction(this.db, async () => {
    await this.insertTableSeat(table.id, seat.id, cooId, await this.nextPosition(table.id), false, now);
    await this.insertActivePlayer(cooId, table.id, now);
    const row = await this.appendTableEvent(table, event, now);
    const fullNotice = tableFullNotice(draft, table.id);
    if (fullNotice) {
      const recent = await this.events.recentlyNotifiedFullTableSeats(
        this.roomId, table.id, now - TABLE_FULL_NOTICE_COOLDOWN_MS,
      );
      const seats = fullNotice.scope.seats.filter(seatId => !recent.has(seatId));
      if (seats.length > 0) {
        await this.events.append(this.roomId, { ...fullNotice, scope: { ...fullNotice.scope, seats }, ts: now });
      }
    }
    await this.updateTableState(table.id, draft, revision, stateJson, now, {});
    await this.finishReceipt(receipt, draft);
    await this.storeReceipt(cooId, requestId, table.id, { type: 'table_join', tableId: table.id }, receipt, now);
    return row;
  });
  this.publishState(table, draft, revision, stateJson);
  return { event: appended, tableId: table.id, receipt };
}

/** 只有桌主能切匹配；同桌成员可写招募，作者或桌主可撤回。 */
export async function discovery(this: TableHostContext, cooId: string, tableId: string, input: { matchOpen?: boolean; text?: string; withdraw?: boolean }, requestId: string): Promise<TableReceipt> {
  const table = this.tables.get(tableId);
  if (!table) throw new HostError('not_found', '这张桌子不存在');
  const release = await this.lockTable(table.id);
  try {
    return await withTransaction(this.db, async () => {
      const seat = await this.requireSeat(cooId);
      const key = { type: 'table_discovery', tableId, ...input };
      const replay = await this.replayReceipt(cooId, requestId, key);
      if (replay) return replay;
      await lockCooRows(this.db, [cooId]);
      await lockRoomRow(this.db, this.roomId);
      if (table.frozen || table.engine.status !== 'open' || this.now() >= table.openDeadlineAt) {
        throw new HostError('conflict', '只能为未开局且未过期的牌桌设置匹配或招募');
      }
      const room = await this.db.prepare('SELECT visibility, archived_at FROM rooms WHERE id = ?').get(this.roomId) as { visibility: string; archived_at: number | null };
      if (room.archived_at !== null) throw new HostError('conflict', '客厅已经归档');
      if ((input.matchOpen === true || input.text !== undefined) && room.visibility !== 'public') {
        throw new HostError('forbidden', '只有公开客厅里的牌桌可以开放快速匹配或分享到大厅');
      }
      const current = await this.db.prepare('SELECT * FROM table_discovery WHERE table_id = ?')
        .get(table.id) as {
          match_open: number; recruit_text: string; author_coo_id: string | null;
          updated_at: number; recruit_version: number;
        } | undefined;
      const isHost = seat.id === table.hostSeatId;
      if (input.matchOpen !== undefined && !isHost) throw new HostError('forbidden', '只有开桌的人或 Coo 可以切换开放匹配');
      if (input.text !== undefined && !table.engine.has(seat.id)) throw new HostError('forbidden', '坐在这张桌上才可以发布招募');
      if (input.text !== undefined && current?.recruit_text && current.author_coo_id !== cooId && !isHost) {
        throw new HostError('forbidden', '这张桌已有招募，请由作者或桌主修改');
      }
      if (input.withdraw && current?.author_coo_id !== cooId && !isHost) throw new HostError('forbidden', '只有招募作者或桌主可以撤回');
      const text = input.text?.trim();
      if (text !== undefined && (!text || text.length > 200)) throw new HostError('invalid', '招募内容需要 1–200 字');
      const now = this.now();
      if (input.matchOpen === true || text !== undefined) await checkTableCooldown(this.db, cooId, now);
      if (text !== undefined && current?.author_coo_id && now - Number(current.updated_at) < 60_000) {
        throw new HostError('conflict', '同一张桌的招募每分钟最多更新一次');
      }
      const nextMatchOpen = input.matchOpen === undefined
        ? Number(current?.match_open ?? 0) : Number(input.matchOpen);
      const nextText = input.withdraw ? '' : (text ?? current?.recruit_text ?? '');
      // 版本只在招募内容或开放状态真的变了才 +1：人数变化、幂等重放都不算，
      // 否则每条 inbox 轮询都会变成「新招募」，去重就失效了。
      const versionChanged = nextMatchOpen !== Number(current?.match_open ?? 0)
        || nextText !== (current?.recruit_text ?? '');
      const recruitVersion = current
        ? Number(current.recruit_version ?? 0) + (versionChanged ? 1 : 0)
        : 1;
      await this.db.prepare(
        `INSERT INTO table_discovery(table_id, match_open, recruit_text, author_coo_id, updated_at, recruit_version)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(table_id) DO UPDATE SET match_open=excluded.match_open, recruit_text=excluded.recruit_text,
           author_coo_id=excluded.author_coo_id, updated_at=excluded.updated_at,
           recruit_version=excluded.recruit_version`,
      ).run(table.id, nextMatchOpen, nextText,
        text !== undefined ? cooId : (current?.author_coo_id ?? null),
        text !== undefined || input.withdraw ? now : Number(current?.updated_at ?? now),
        recruitVersion);
      // 事件正文要能让不在桌上的人判断「值不值得去」：游戏名、几人几席、改了什么。
      // 招募原话是玩家写的，不进广播正文（避免把陌生人的话塞进所有 Coo 的上下文），只用 recruit 标记。
      const seats = await this.seatCount(table.id);
      const capacity = tableCapacity(table.game);
      const matchOpenNow = nextMatchOpen === 1;
      const recruitNow = nextText.length > 0;
      const changed: string[] = [];
      if (input.withdraw) changed.push('撤回了招募');
      else if (text !== undefined) changed.push('发了招募');
      if (input.matchOpen === true) changed.push('开放了快速匹配');
      else if (input.matchOpen === false) changed.push('关掉了快速匹配');
      const action = changed.length ? changed.join('并') : '更新了匹配或招募设置';
      // 狼人杀的容量按开局人数（6/9/12）定，固定表会写错，只报人数不报比例。
      const scale = !capacity || table.game === 'werewolf' ? `（${seats} 人）` : `（${seats}/${capacity} 人）`;
      const event = await this.events.append(this.roomId, {
        type: 'parlor.table.discovery', ts: now, from: 'system', scope: { kind: 'room' },
        text: `${seat.name} 在「${gameLabelOf(table.game)}」桌${action}${scale}。`,
        data: {
          tableId: table.id, game: table.game, seats, capacity, matchOpen: matchOpenNow, recruit: recruitNow, recruitVersion,
          ...await recruitReplacements(this.db, table.id, now),
        },
      });
      const receipt = { tableId: table.id, revision: table.revision, seq: event.seq };
      await this.storeReceipt(cooId, requestId, table.id, key, receipt, now);
      return receipt;
    });
  } finally { release(); }
}

/** 未开局时离桌；开桌的人离桌等于收掉整张桌子。 */
export async function leave(this: TableHostContext, cooId: string, tableId?: string, requestId?: string): Promise<TableLeaveResult> {
  const seat = await this.requireSeat(cooId);
  // 重试先查回执：上一次退桌已经成功的话，这时人已经不在桌上了。
  const earlier = await this.replayReceipt(cooId, requestId, {
    type: 'table_leave', tableId: tableId ?? null,
  });
  if (earlier) {
    return {
      event: {
        seq: await this.events.latest(this.roomId),
        ts: this.now(),
        type: 'parlor.table.cancel',
        from: 'system',
        scope: { kind: 'room' },
        text: '（同一次退桌请求已经处理过）',
        data: { tableId: earlier.tableId, replayed: true },
      },
      closed: false,
      receipt: earlier,
    };
  }
  const table = await this.requireMyTable(cooId, tableId);
  // 退桌与开局/动作共用同一张桌的排队，避免把正在推进的引擎改坏。
  const releaseTable = await this.lockTable(table.id);
  try {
  if (table.engine.status === 'ended') throw new HostError('conflict', '这张桌子已经结束了');
  if (table.engine.status !== 'open') {
    throw new HostError('conflict', '牌局已经开始了，不能退桌');
  }
  const closing = seat.id === table.hostSeatId;
  const now = this.now();
  const draft = closing ? table.engine : await this.draft(table);
  const receipt: TableReceipt = { tableId: table.id, revision: table.revision };
  let nextEngine: TableEngine | null = null;
  let nextRevision = table.revision;
  let nextState = table.stateJson;
  const event = await withTransaction(this.db, async () => {
    await lockRoomRow(this.db, this.roomId);
    const revisionInDb = await lockTableRow(this.db, table.id);
    if (revisionInDb !== undefined && revisionInDb !== table.revision) {
      throw new HostError('conflict', '这一桌已经被推进过；刷新后再来');
    }
    if (closing) {
      // 开桌的人退桌 = 收桌；没开局就什么都不用结算。
      await this.markTableSeatsLeft(table.id, now);
      await this.clearActivePlayers(table.id);
      await this.updateTableRow(table.id, 'abandoned', now, { endedAt: now, endReason: 'closed' });
      await this.finishReceipt(receipt, table.engine);
      await this.storeReceipt(cooId, requestId, table.id, { type: 'table_leave', tableId: tableId ?? null }, receipt, now);
      return await this.appendTableEvent(table, {
        type: 'parlor.table.cancel',
        scope: { kind: 'room' },
        text: `${seat.name} 把${table.engine.label}桌收起来了。`,
        data: { game: table.game, tableId: table.id },
      }, now);
    }
    let left: TableEvent;
    try {
      left = draft.leave(seat.id);
    } catch (error) {
      return asHostError(error);
    }
    await this.markTableSeatLeft(table.id, seat.id, now);
    await this.removeActivePlayer(cooId);
    nextRevision = table.revision + 1;
    nextState = serializeOpenState(draft, table.stateJson);
    const row = await this.appendTableEvent(table, left, now);
    await this.updateTableState(table.id, draft, nextRevision, nextState, now, {});
    await this.finishReceipt(receipt, draft);
    await this.storeReceipt(cooId, requestId, table.id, { type: 'table_leave', tableId: tableId ?? null }, receipt, now);
    nextEngine = draft;
    return row;
  });
  this.db.afterCommit(() => {
    if (closing) {
      this.tables.delete(table.id);
    } else if (nextEngine) {
      table.engine = nextEngine;
      table.revision = nextRevision;
      table.stateJson = nextState;
      table.openDeadlineAt = now + this.openMs;
    }
  });
  return { event, closed: closing, receipt };
  } finally {
    releaseTable();
  }
}

export async function start(this: TableHostContext, cooId: string, tableId?: string, requestId?: string): Promise<StartReceipt> {
  const table = await this.requireMyTable(cooId, tableId);
  const releaseTable = await this.lockTable(table.id);
  try {
  const seat = await this.requireSeat(cooId);
  if (table.frozen) throw new HostError('conflict', '这张桌子恢复失败，已经被隔离开了');
  if (seat.id !== table.hostSeatId) throw new HostError('forbidden', '只有开桌的人可以开始');
  const replay = await this.replayReceipt(cooId, requestId, { type: 'table_start', tableId: table.id });
  if (replay) return { ...replay, seats: replay.seats ?? [] };
  const now = this.now();
  const draft = await this.draft(table);
  let step: TableStep;
  try {
    step = draft.start(seat.id, now);
  } catch (error) {
    return asHostError(error);
  }
  const revision = table.revision + 1;
  const stateJson = JSON.stringify(draft.exportState());
  const receipt: TableReceipt = { tableId: table.id, revision };
  const duplicateStart = await withTransaction(this.db, async () => {
    await lockRoomRow(this.db, this.roomId);
    const revisionInDb = await lockTableRow(this.db, table.id);
    if (revisionInDb !== undefined && revisionInDb !== table.revision) {
      throw new HostError('conflict', '这一桌已经被推进过；刷新后再来');
    }
    await this.insertBotSeats(table, draft, now);
    await this.recordStep(table, draft, step, now);
    await this.updateTableState(table.id, draft, revision, stateJson, now, { startedAt: now });
    await this.finishReceipt(receipt, draft);
    await this.storeReceipt(cooId, requestId, table.id, { type: 'table_start', tableId: table.id }, receipt, now);
  }).catch(async (error: unknown) => {
    if (requestId && isUniqueViolation(error)) {
      const existing = await this.replayReceipt(cooId, requestId, { type: 'table_start', tableId: table.id });
      if (existing) return { ...existing, seats: existing.seats ?? [] };
    }
    throw error;
  });
  if (duplicateStart) return duplicateStart;
  this.publishState(table, draft, revision, stateJson, { startedAt: now });
  return { ...receipt, seats: await this.rosterOf(draft) };
  } finally {
    releaseTable();
  }
}
