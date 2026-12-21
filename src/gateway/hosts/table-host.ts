import { randomInt } from 'node:crypto';
import { withTransaction, type Db } from '../db/db.ts';
import { lockRoomRow, lockTableRow } from '../storage/locks.ts';
import { EventDb } from '../db/event-db.ts';
import { HostError } from '../http/host-error.ts';
import { LedgerDb } from '../db/ledger-db.ts';
import { MailDb } from '../db/mail-db.ts';
import { serverClock } from '../../protocol/clock.ts';
import {
  tableCapacity, type TableEngine, type TableLogQuery, type TablePrivateSummary,
  type TableSummary,
} from '../../protocol/table-engine.ts';
import type { SeatRow } from '../db/room-seat-db.ts';
import type { LiveTable } from './table-settlement.ts';
import type { TableActivityActions } from './table-activity.ts';
import {
  OPEN_MS, MAX_DOWNTIME_MS, MIN_HUMAN_RESUME_MS, KEEP_ENDED,
  type TableHostOptions, type TableSeatLookup, type TableReceipt,
  type TableLockInfo, asHostError, isLive,
} from './table-support.ts';
import { open, join, rematch, joinLocked, discovery, leave, start } from './table-seating.ts';
import { act, say, markAuto, voidTable } from './table-actions.ts';
import { tick, tableDue, nextWakeAt, commitTick, recordStep, mailOfflineReminder, appendTableEvent } from './table-clock.ts';
import { settlementDeps, recoveryDeps, abort, refund, recoverLiveTables, hydrate, withCurrentNames } from './table-restore.ts';
import {
  replayReceipt, storeReceipt, finalization, insertBotSeats, insertTableSeat, seatCount,
  nextPosition, markTableSeatLeft, markTableSeatsLeft, tableSeatRows, insertTableRow,
  updateTableState, updateTableRow, markHealthy, insertActivePlayer, removeActivePlayer,
  clearActivePlayers, roomEpoch,
} from './table-persistence.ts';

export { MAX_LIVE_TABLES, MAX_DOWNTIME_MS, type TableHostOptions, type TableSeatLookup, type TableReceipt, type StartReceipt, type TableOpenResult, type TableLeaveResult, type TableJoinResult, type TableRematchResult, type TableLockInfo, type TableActOptions } from './table-support.ts';

class TableHost {
  readonly roomId: string;
  readonly db: Db;
  readonly events: EventDb;
  readonly ledger: LedgerDb;
  readonly mail: MailDb;
  readonly now: () => number;
  readonly onTableResult?: (game: string) => void;
  readonly seats: TableSeatLookup;
  readonly turnMs?: number;
  readonly openMs: number;
  readonly randomSeat: (max: number) => number;
  readonly recovery: { lastHealthyAt?: number; maxDowntimeMs: number; minHumanMs: number };
  /** 未结束的桌 + 最近结束的几张（给结果页看）。 */
  readonly tables = new Map<string, LiveTable>();
  /** 每张桌一条排队链：同一张桌的写操作串行，不同桌各走各的。 */
  private readonly tableChains = new Map<string, Promise<unknown>>();
  /** 启动恢复只跑一次：重复 init 会再算一遍停机时长、重发续局事件。 */
  private started = false;

  private constructor(options: TableHostOptions & { seats: TableSeatLookup; ledger: LedgerDb; mail: MailDb }) {
    this.db = options.db;
    this.roomId = options.roomId;
    this.events = new EventDb(options.db, options.onCommit ? () => options.onCommit!(options.roomId) : undefined);
    this.ledger = options.ledger;
    this.mail = new MailDb(options.db, { now: options.now ?? Date.now });
    this.now = options.now ?? Date.now;
    this.onTableResult = options.onTableResult;
    this.seats = options.seats;
    this.turnMs = options.turnMs;
    this.openMs = options.openMs ?? OPEN_MS;
    this.randomSeat = options.randomSeat ?? ((max: number) => randomInt(0, max));
    this.recovery = {
      ...(options.recovery?.lastHealthyAt !== undefined ? { lastHealthyAt: options.recovery.lastHealthyAt } : {}),
      maxDowntimeMs: options.recovery?.maxDowntimeMs ?? MAX_DOWNTIME_MS,
      minHumanMs: options.recovery?.minHumanMs ?? MIN_HUMAN_RESUME_MS,
    };
  }

  /**
   * 建一个牌桌运行时：构造之后等启动恢复跑完再返回。
   * 恢复会写库（作废、退款、隔离坏存档），必须在开始接请求之前完成，所以构造是私有的。
   */
  static async create(
    options: TableHostOptions & { seats: TableSeatLookup; ledger: LedgerDb; mail: MailDb },
  ): Promise<TableHost> {
    const host = new TableHost(options);
    await host.init();
    return host;
  }

  /** 启动恢复：把本房还挂着的牌局装回内存（可能作废/退款/隔离）。 */
  /**
   * 同一张桌的写操作排队（读草稿 → 写库 → 发布内存是一整段）。
   * 不同桌互不等待。返回 release，调用方必须在 finally 里放掉。
   */
  async lockTable(key: string): Promise<() => void> {
    // 外层管理事务可能已持有房间行锁；不能再等正在等该行的牌桌队列。
    if (this.db.isTransaction && this.tableChains.has(key)) {
      throw new HostError('conflict', '牌桌正在处理另一项操作，请稍后重试');
    }
    const tail = this.tableChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const queued = tail.then(() => held, () => held);
    this.tableChains.set(key, queued);
    await tail.catch(() => undefined);
    return () => {
      release();
      if (this.tableChains.get(key) === queued) this.tableChains.delete(key);
    };
  }

  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.recoverLiveTables();
  }

  /**
   * 这个 coo 现在参与的那张**未结束**的桌（没有返回 null）。
   *
   * 结束的桌不算：牌局一结束人就已经离桌，只剩一张可以回看的结果桌。
   * 不这样区分的话，上一局的 ended 桌会一直被当成「我的桌」——不带桌号的
   * join/leave 都打到它身上，报「已经开始了/已经结束了」，人却退不出去。
   */
  async tableOf(cooId: string): Promise<LiveTable | null> {
    const seat = await this.seats.activeSeat(cooId);
    if (!seat) return null;
    const row = await this.db.prepare(
      'SELECT table_id FROM active_table_players WHERE coo_id = ? AND room_id = ?',
    ).get(cooId, this.roomId) as { table_id: string } | undefined;
    if (row) {
      const table = this.tables.get(row.table_id);
      if (table && isLive(table.engine.status) && table.engine.has(seat.id)) return table;
    }
    // 兜底：看引擎里有没有这个 coo 的活跃席位（恢复失败/旧数据）。
    for (const table of this.tables.values()) {
      if (isLive(table.engine.status) && table.engine.has(seat.id)) return table;
    }
    return null;
  }

  /** 这个 coo 最近打完的那张桌；只给结果页用，不算「我的桌」。 */
  private async lastEndedTableOf(cooId: string): Promise<LiveTable | null> {
    const seat = await this.seats.activeSeat(cooId);
    if (!seat) return null;
    const ended = [...this.tables.values()]
      .filter((table) => table.engine.status === 'ended' && table.engine.has(seat.id))
      .sort((left, right) => right.createdAt - left.createdAt);
    return ended[0] ?? null;
  }

  /** 这个 coo 是否被一张未结束的牌桌锁住。 */
  async lockOf(cooId: string): Promise<TableLockInfo | null> {
    const table = await this.tableOf(cooId);
    if (!table || !isLive(table.engine.status)) return null;
    return {
      tableId: table.id,
      game: table.engine.game,
      label: table.engine.label,
      status: table.engine.status,
      hostSeatId: table.hostSeatId,
    };
  }

  /** 未结束的桌（按开桌顺序）。 */
  liveTables(): LiveTable[] {
    return [...this.tables.values()]
      .filter((table) => isLive(table.engine.status))
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  /** 给快照的桌列表：未结束的 + 最近结束的几张。 */
  async list(): Promise<TableSummary[]> {
    const live = this.liveTables();
    const ended = [...this.tables.values()]
      .filter((table) => table.engine.status === 'ended')
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(0, KEEP_ENDED);
    return Promise.all([...live, ...ended].map((table) => this.summaryOf(table)));
  }

  /** 我的桌；不传 cooId 时退回「只有一张未结束的桌」。 */
  async public(cooId?: string): Promise<TableSummary | undefined> {
    if (cooId !== undefined) {
      const mine = await this.tableOf(cooId) ?? await this.lastEndedTableOf(cooId);
      return mine ? this.summaryOf(mine) : undefined;
    }
    const live = this.liveTables();
    if (live.length === 1) return this.summaryOf(live[0]);
    if (live.length > 1) return undefined;
    const ended = [...this.tables.values()]
      .filter((table) => table.engine.status === 'ended')
      .sort((left, right) => right.createdAt - left.createdAt)[0];
    return ended ? this.summaryOf(ended) : undefined;
  }

  async private(seatId: string): Promise<TablePrivateSummary | null> {
    for (const table of this.tables.values()) {
      // 结束的桌不再给私视图：否则「我还在桌上」、旧桌还会盖住新桌的手牌。
      if (!isLive(table.engine.status)) continue;
      if (!table.engine.has(seatId)) continue;
      const revision = table.revision;
      const engine = await this.withCurrentNames(table.engine);
      const view = this.privateView(engine, table.id, revision, seatId);
      if (view) return view;
    }
    return null;
  }

  async selfView(seat: SeatRow, version?: string): Promise<{
    table: TableSummary | null;
    tablePrivate: TablePrivateSummary | null;
  }> {
    for (const table of this.tables.values()) {
      if (!isLive(table.engine.status) || !table.engine.has(seat.id)) continue;
      if (version && table.engine.status === 'open' && table.engine.updateClientVersion) {
        await this.refreshClientVersion(seat.cooId, version);
        if (this.tables.get(table.id) !== table || !isLive(table.engine.status) || !table.engine.has(seat.id)) continue;
      }
      // 改名查询期间可能提交下一手，公私视图使用同一次已提交状态。
      const current = { ...table };
      const engine = await this.withCurrentNames(current.engine);
      const tablePrivate = this.privateView(engine, current.id, current.revision, seat.id);
      return { table: await this.summaryOf(current, engine), tablePrivate };
    }
    return { table: null, tablePrivate: null };
  }

  private privateView(engine: TableEngine, tableId: string, revision: number, seatId: string): TablePrivateSummary | null {
    const text = engine.privateText(seatId, this.now());
    if (!text) return null;
    return {
      ...(engine.view(seatId) as Record<string, unknown>),
      game: engine.game,
      seat: seatId,
      tableId,
      revision,
      text,
    };
  }

  currentWolfChatWakeText(tableId: string, seatId: string, windowId: string, now: number): string | null {
    const table = this.tables.get(tableId);
    if (table?.game !== 'werewolf' || table.engine.status !== 'playing' || table.frozen) return null;
    const view = table.engine.view(seatId) as TablePrivateSummary | null;
    const deadline = view?.deadline;
    if (view?.myMove !== 'wolf_chat' || view.wolfNightAction !== 'chat' || view.windowId !== windowId
      || typeof deadline !== 'number' || now >= deadline) return null;
    return table.engine.privateText(seatId, now);
  }

  // —— 开桌 / 坐下 / 开始 / 动作 / 收桌 ——

  /** 只接受已认证席位的自报能力，串行提交副本；查看/重连不延长等人期限。 */
  async refreshClientVersion(cooId: string, version?: string): Promise<boolean> {
    if (!version || version.length > 64 || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) return false;
    const table = await this.tableOf(cooId);
    if (!table?.engine.updateClientVersion || table.frozen || table.engine.status !== 'open') return false;
    const release = await this.lockTable(table.id);
    try {
      if (this.tables.get(table.id) !== table || table.frozen || table.engine.status !== 'open'
        || this.now() >= table.openDeadlineAt) return false;
      const seat = await this.seats.activeSeat(cooId);
      if (!seat || seat.kind !== 'pet') return false;
      // 轮询和重连会重复上报同一版本，在桌队列内先判断是否需要写入。
      const draft = await this.draft(table);
      if (!draft.updateClientVersion?.(seat.id, version)) return false;
      return await withTransaction(this.db, async () => {
        await lockRoomRow(this.db, this.roomId);
        if (await lockTableRow(this.db, table.id) !== table.revision) {
          throw new HostError('conflict', '这张桌子已经变化，请刷新后重试');
        }
        const revision = table.revision + 1;
        const stateJson = JSON.stringify(draft.exportState());
        await this.db.prepare('UPDATE tables SET state_json = ?, revision = ?, turn_seq = ?, updated_at = ? WHERE id = ?')
          .run(stateJson, revision, revision, this.now(), table.id);
        // 复用非决策私视图刷新，让桌主的开始条件同步更新，不额外叫醒 Coo。
        await this.recordStep(table, draft, { events: [], views: [], refreshViews: draft.seatIds() }, this.now());
        this.db.afterCommit(() => {
          table.engine = draft;
          table.revision = revision;
          table.stateJson = stateJson;
        });
        return true;
      });
    } finally { release(); }
  }

  // table-seating
  open: OmitThisParameter<typeof open> = open;
  join: OmitThisParameter<typeof join> = join;
  rematch: OmitThisParameter<typeof rematch> = rematch;
  joinLocked = joinLocked;
  discovery: OmitThisParameter<typeof discovery> = discovery;
  leave: OmitThisParameter<typeof leave> = leave;
  start: OmitThisParameter<typeof start> = start;

  // table-actions
  act: OmitThisParameter<typeof act> = act;

  // table-clock
  tick: OmitThisParameter<typeof tick> = tick;
  tableDue = tableDue;
  nextWakeAt: OmitThisParameter<typeof nextWakeAt> = nextWakeAt;

  // table-actions
  say: OmitThisParameter<typeof say> = say;
  markAuto: OmitThisParameter<typeof markAuto> = markAuto;
  voidTable: OmitThisParameter<typeof voidTable> = voidTable;

  /** 这个 coo 是否被一张进行中的游戏锁了普通聊天（狼人杀发言走游戏动作）。 */
  async chatLockedFor(cooId: string): Promise<boolean> {
    const table = await this.tableOf(cooId);
    if (!table || table.frozen) return false;
    return table.engine.chatLocked?.() === true;
  }

  /**
   * 同一张锁聊游戏桌上的全部真实身份（含本人）。
   * 私聊封堵用：两端都在这张桌上才拦，桌外人不受影响。
   */
  async lockedTablePeerCooIds(cooId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    const table = await this.tableOf(cooId);
    if (!table || table.frozen || table.engine.chatLocked?.() !== true) return ids;
    for (const row of await this.tableSeatRows(table.id)) {
      if (row.left_at === null && row.coo_id) ids.add(row.coo_id);
    }
    return ids;
  }

  /**
   * 游戏历史查询（狼人杀的按天/按人回看与终局复盘）。
   * 公开部分任何房间成员可读；`review`（夜间内部记录）只给本局参与者、且已终局。
   */
  async tableLog(cooId: string, tableId: string | undefined, query: TableLogQuery): Promise<unknown> {
    const table = tableId ? this.tables.get(tableId) : await this.tableOf(cooId);
    if (!table) throw new HostError('not_found', '没有这张桌子（刚打完的桌用带桌号的方式查）');
    if (table.frozen) throw new HostError('conflict', '这张桌子已经被隔离');
    const seatId = (await this.seats.activeSeat(cooId))?.id ?? '';
    const onTable = seatId !== '' && table.engine.has(seatId);
    if (query.review && !onTable) {
      throw new HostError('forbidden', '夜间复盘只给这局的参与者看');
    }
    if (!table.engine.tableLog) throw new HostError('invalid', '这张桌子没有历史记录可查');
    try { return table.engine.tableLog(query, { seatId, onTable }); }
    catch (error) { return asHostError(error); }
  }

  /** 公开视图（给网关判断桌子类型/取桌号）。 */
  async tableSummary(tableId?: string, cooId?: string): Promise<TableSummary | undefined> {
    if (tableId) {
      const table = this.tables.get(tableId);
      return table ? this.summaryOf(table) : undefined;
    }
    return this.public(cooId);
  }

  // —— 内部：提交与事件 ——

  /** 嵌套宿主操作可能只释放 SAVEPOINT；内存只跟随最外层 COMMIT。 */
  publishState(
    table: LiveTable, engine: TableEngine, revision: number, stateJson: string,
    options: { startedAt?: number; activityActions?: TableActivityActions } = {},
  ): void {
    const openDeadlineAt = this.now() + this.openMs;
    this.db.afterCommit(() => {
      table.engine = engine;
      table.revision = revision;
      table.stateJson = stateJson;
      if (engine.status === 'open') table.openDeadlineAt = openDeadlineAt;
      if (options.startedAt !== undefined) table.startedAt = options.startedAt;
      if (options.activityActions) table.activityActions = options.activityActions;
    });
  }

  // table-clock
  commitTick = commitTick;
  recordStep = recordStep;
  mailOfflineReminder = mailOfflineReminder;
  appendTableEvent = appendTableEvent;

  // table-restore
  settlementDeps = settlementDeps;
  recoveryDeps = recoveryDeps;
  abort = abort;
  private refund = refund;
  private recoverLiveTables = recoverLiveTables;
  private hydrate = hydrate;
  withCurrentNames = withCurrentNames;

  private async summaryOf(table: LiveTable, namedEngine?: TableEngine): Promise<TableSummary> {
    // 查席名期间牌局可能提交下一手，版本必须与这份引擎快照一起取。
    const revision = table.revision;
    const engine = namedEngine ?? await this.withCurrentNames(table.engine);
    const discovery = await this.db.prepare('SELECT match_open, recruit_text, author_coo_id FROM table_discovery WHERE table_id = ?').get(table.id) as { match_open: number; recruit_text: string; author_coo_id: string | null } | undefined;
    return {
      capacity: tableCapacity(table.game),
      ...(engine.public() as Record<string, unknown>),
      id: table.id,
      tableId: table.id,
      game: engine.game,
      label: engine.label,
      status: engine.status,
      host: engine.host,
      revision,
      matchOpen: discovery?.match_open === 1,
      recruitText: discovery?.recruit_text ?? '',
      recruitAuthor: discovery?.author_coo_id ?? '',
      ...(engine.status === 'open' ? { openDeadline: table.openDeadlineAt } : {}),
      ...(table.frozen ? { frozen: true } : {}),
      text: table.frozen
        ? `${table.engine.label}桌恢复失败，已经隔离；等运营者处理。`
        : engine.publicText(),
    } as TableSummary;
  }

  async draft(table: LiveTable): Promise<TableEngine> {
    return this.hydrate({
      id: table.id,
      room_id: this.roomId,
      game: table.game,
      status: table.engine.status,
      host_seat_id: table.hostSeatId,
      state_json: table.stateJson,
      engine_version: `${table.game}/${table.engine.stateVersion}`,
      revision: table.revision,
      state_version: table.engine.stateVersion,
      deadline_at: this.deadlineOf(table.engine) ?? null,
      frozen_at: null,
      recovery_error: null,
      created_at: table.createdAt,
      started_at: table.startedAt ?? null,
      ended_at: null,
      end_reason: null,
      updated_at: table.createdAt,
    });
  }

  async requireMyTable(cooId: string, tableId?: string): Promise<LiveTable> {
    const mine = await this.tableOf(cooId);
    if (tableId) {
      if (mine && mine.id !== tableId && isLive(mine.engine.status)) {
        const hint = mine.engine.status === 'open' ? '当前桌还没开局，可以先退桌' : '请等当前牌局结算后再换桌';
        throw new HostError('conflict', `你当前在${mine.engine.label}桌（桌号 ${mine.id}），不能操作另一张桌；${hint}`);
      }
      const table = this.tables.get(tableId);
      if (!table) throw new HostError('not_found', '这张桌子不存在，可能已经收起来了');
      return table;
    }
    if (!mine) throw new HostError('invalid', '你不在任何牌桌上');
    return mine;
  }

  resolveOpenTable(tableId?: string): LiveTable {
    if (tableId) {
      const table = this.tables.get(tableId);
      if (!table) throw new HostError('not_found', '这张桌子不存在，可能已经收起来了');
      if (table.engine.status !== 'open') throw new HostError('conflict', '这张桌子已经开始了');
      return table;
    }
    const open = this.liveTables().filter((table) => table.engine.status === 'open');
    if (open.length === 0) throw new HostError('not_found', '现在没有可以坐下的桌子');
    if (open.length > 1) {
      throw new HostError('invalid', `现在有 ${open.length} 张桌子；用 table 选一张（先 parlor_query {op:"room"} 看桌号）`);
    }
    return open[0];
  }

  async requireSeat(cooId: string): Promise<SeatRow> {
    const seat = await this.seats.activeSeat(cooId);
    if (!seat) throw new HostError('forbidden', '你不在这个客厅里');
    return seat;
  }

  async seatById(seatId: string): Promise<SeatRow | undefined> {
    return (await this.seats.seats()).find((seat) => seat.id === seatId);
  }

  async seatName(seatId: string): Promise<string> {
    return (await this.seatById(seatId))?.name ?? '';
  }

  /** 开局那一刻的真人席位（脚本陪练不算）。 */
  private async realPlayers(table: LiveTable): Promise<Array<{ seatId: string; cooId: string; name: string }>> {
    const view = table.engine.public() as { seats?: Array<{ id?: unknown; name?: unknown }> };
    const names = new Map<string, string>();
    for (const seat of view.seats ?? []) {
      if (typeof seat.id === 'string' && typeof seat.name === 'string') names.set(seat.id, seat.name);
    }
    const players: Array<{ seatId: string; cooId: string; name: string }> = [];
    for (const row of await this.tableSeatRows(table.id)) {
      if (row.left_at !== null || row.coo_id === null) continue;
      players.push({
        seatId: row.seat_id,
        cooId: row.coo_id,
        name: (await this.seatById(row.seat_id))?.name ?? names.get(row.seat_id) ?? '席位',
      });
    }
    return players;
  }

  async rosterOf(engine: TableEngine): Promise<string[]> {
    const view = (await this.withCurrentNames(engine)).public() as { seats?: Array<{ name?: unknown; bot?: unknown }> };
    return (view.seats ?? []).map((seat) => (
      typeof seat.name === 'string' ? (seat.bot === true ? `${seat.name}（脚本）` : seat.name) : '？'
    ));
  }

  turnOf(engine: TableEngine): string | undefined {
    const turn = (engine.public() as { turn?: unknown }).turn;
    return typeof turn === 'string' ? turn : undefined;
  }

  deadlineOf(engine: TableEngine): number | undefined {
    const deadline = (engine.public() as { deadline?: unknown }).deadline;
    return typeof deadline === 'number' && deadline > 0 ? deadline : undefined;
  }

  async finishReceipt(receipt: TableReceipt, engine: TableEngine): Promise<void> {
    const deadline = this.deadlineOf(engine);
    const turnId = this.turnOf(engine);
    const publicView = (await this.withCurrentNames(engine)).public() as { seats?: Array<{ id?: unknown; name?: unknown }> };
    const turnName = turnId ? publicView.seats?.find((seat) => seat.id === turnId)?.name : undefined;
    const seq = await this.events.latest(this.roomId);
    receipt.seq = seq;
    receipt.ts = this.now();
    receipt.at = serverClock(receipt.ts);
    if (deadline) {
      receipt.deadline = deadline;
      receipt.deadlineAt = serverClock(deadline);
    }
    if (typeof turnName === 'string' && turnName) receipt.turn = turnName;
  }

  // table-persistence
  replayReceipt = replayReceipt;
  storeReceipt = storeReceipt;
  finalization = finalization;
  insertBotSeats = insertBotSeats;
  insertTableSeat = insertTableSeat;
  seatCount = seatCount;
  nextPosition = nextPosition;
  markTableSeatLeft = markTableSeatLeft;
  markTableSeatsLeft = markTableSeatsLeft;
  tableSeatRows = tableSeatRows;
  insertTableRow = insertTableRow;
  updateTableState = updateTableState;
  updateTableRow = updateTableRow;
  markHealthy = markHealthy;
  insertActivePlayer = insertActivePlayer;
  removeActivePlayer = removeActivePlayer;
  clearActivePlayers = clearActivePlayers;
  roomEpoch = roomEpoch;

  /** 内存里只留少量结束的桌；它们的完整记录还在数据库里。 */
  pruneEnded(): void {
    const ended = [...this.tables.values()]
      .filter((table) => table.engine.status === 'ended')
      .sort((left, right) => right.createdAt - left.createdAt);
    for (const table of ended.slice(KEEP_ENDED)) this.tables.delete(table.id);
  }
}

/** 模块间共用同一个实例，调用方只看原有公开接口。 */
export type TableHostContext = TableHost;
type PublicTableHost = Pick<TableHost,
  'roomId' | 'init' | 'tableOf' | 'lockOf' | 'list' | 'public' | 'private' | 'selfView' |
  'currentWolfChatWakeText' | 'refreshClientVersion' | 'open' | 'join' | 'rematch' |
  'discovery' | 'leave' | 'start' | 'act' | 'tick' | 'nextWakeAt' | 'say' | 'markAuto' |
  'voidTable' | 'chatLockedFor' | 'lockedTablePeerCooIds' | 'tableLog' | 'tableSummary'
>;
const PublicTableHost: { create(options: TableHostOptions & { seats: TableSeatLookup; ledger: LedgerDb; mail: MailDb }): Promise<PublicTableHost> } = TableHost;
export { PublicTableHost as TableHost };
