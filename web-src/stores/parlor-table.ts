import { GAME_SPECS, gameSpecByActionType } from '../../src/protocol/game-specs.ts';
import { computed } from 'vue';
import { api } from '../api/client.ts';
import { seat, readStoredSeat } from './session.ts';
import { showToast } from './ui.ts';
import { backToRoom, enterTable, watchTableId } from './view.ts';
import type { Snapshot, TableSummary } from '../api/types.ts';
import { snapshot, latest, roomTransition, seatKey, flow } from './parlor-state.ts';
import type { createNavigation } from './parlor-nav.ts';
import type { createStream } from './parlor-stream.ts';
import { newRequestId } from '../lib/request-id.ts';

type TablePatch = {
  seq?: number;
  table?: TableSummary | null;
  tablePrivate?: Snapshot['tablePrivate'];
  tables?: TableSummary[];
};

export function tableIdOf(table?: TableSummary | null): string {
  if (!table) return '';
  if (typeof table.tableId === 'string' && table.tableId) return table.tableId;
  if (typeof table.id === 'string' && table.id) return table.id;
  return '';
}

/** 快照里的桌列表；老服务器没有 tables 时退回单桌快照。 */
export function tableList(): TableSummary[] {
  const snap = snapshot.value;
  if (!snap) return [];
  if (Array.isArray(snap.tables) && snap.tables.length) return snap.tables;
  return snap.table ? [snap.table] : [];
}

/** 正在看的那张桌；没指定就看服务器给的「我的桌 / 唯一那张」。 */
export const watchedTable = computed<TableSummary | null>(() => {
  if (!watchTableId.value) return null;
  return tableList().find((table) => tableIdOf(table) === watchTableId.value) || null;
});

export const activeTable = computed<TableSummary | null>(() => watchTableId.value ? watchedTable.value : (snapshot.value?.table || null));

export const myTable = computed<TableSummary | null>(() => {
  const priv = snapshot.value?.tablePrivate;
  if (!priv) return null;
  const id = typeof priv.tableId === 'string' ? priv.tableId : (typeof priv.id === 'string' ? priv.id : '');
  const found = id ? tableList().find((table) => tableIdOf(table) === id) : null;
  return found || snapshot.value?.table || null;
});

export const tableChatAvailable = computed(() => {
  const table = myTable.value;
  if (!table || table.status === 'ended' || tableIdOf(activeTable.value) !== tableIdOf(table)) return false;
  if (table.game === 'werewolf' && table.status !== 'open') return false;
  const me = snapshot.value?.seat?.id;
  return !!me && !!table.seats?.some(person => person.id === me);
});

/** 只有看着自己那张桌时才带私视图；看别人的桌子就当旁观者。 */
export function activePrivate(): Record<string, unknown> | null {
  const priv = snapshot.value?.tablePrivate;
  if (!priv) return null;
  const table = activeTable.value;
  if (!table) return null;
  const privId = typeof priv.tableId === 'string' ? priv.tableId : (typeof priv.id === 'string' ? priv.id : '');
  const mine = privId
    ? tableIdOf(table) === privId
    : tableIdOf(table) === tableIdOf(snapshot.value?.table);
  return mine ? (priv as Record<string, unknown>) : null;
}

function newerTable(incoming: { tableId?: string; id?: string; revision?: number }, current?: typeof incoming | null): boolean {
  if (!current || tableIdOf(incoming as TableSummary) !== tableIdOf(current as TableSummary)) return true;
  return (incoming.revision ?? 0) >= (current.revision ?? 0);
}

/** 回执与 /table 共用投影；迟到响应不能盖掉更高 revision 的桌或私视图。 */
function applyTablePatch(patch: TablePatch): boolean {
  const snap = snapshot.value;
  if (!snap || (patch.seq !== undefined && patch.seq < flow.appliedTableSeq)) return false;
  let next: Snapshot = { ...snap };
  if (Array.isArray(patch.tables)) {
    next.tables = patch.tables.map((table) => {
      const current = tableList().find(entry => tableIdOf(entry) === tableIdOf(table));
      return newerTable(table, current) ? table : current!;
    });
  }
  const acceptTable = !patch.table || newerTable(patch.table, snap.table);
  if ('table' in patch && acceptTable) next.table = patch.table ?? null;
  if (patch.table) {
    const entries = [...(next.tables ?? [])];
    const index = entries.findIndex(entry => tableIdOf(entry) === tableIdOf(patch.table));
    if (index < 0) entries.push(patch.table);
    else if (newerTable(patch.table, entries[index])) entries[index] = patch.table;
    next.tables = entries;
  }
  if ('tablePrivate' in patch && acceptTable
    && (!patch.tablePrivate || newerTable(patch.tablePrivate, snap.tablePrivate))) {
    next.tablePrivate = patch.tablePrivate ?? null;
  }
  flow.syncEpoch += 1;
  if (typeof patch.seq === 'number') flow.appliedTableSeq = Math.max(flow.appliedTableSeq, patch.seq);
  snapshot.value = next;
  return true;
}

export function createTableActions(stream: ReturnType<typeof createStream>, nav: ReturnType<typeof createNavigation>) {
  const { refreshSnapshot, scheduleLedgerRefresh, scheduleRefresh } = stream;
  const { adoptSharedSeat, followSharedSeat, handleExpiredSeat } = nav;
  let tableFetching = false;

  function scheduleTableRefresh(delay = 120): void {
    if (!seat.value || flow.tableTimer) return;
    flow.tableTimer = window.setTimeout(() => {
      flow.tableTimer = undefined;
      void refreshTable();
    }, delay);
  }

  async function refreshTable(): Promise<void> {
    if (!seat.value || !snapshot.value || flow.tableTargetSeq <= flow.appliedTableSeq) { flow.tableQueued = false; return; }
    // 自己的 SSE 往往先于 POST 回执；先等回执，避免同一状态再拉两次。
    if (flow.acting || tableFetching) { flow.tableQueued = true; return; }
    tableFetching = true;
    flow.tableQueued = false;
    const key = seatKey();
    const epoch = flow.syncEpoch;
    const coveredSeq = flow.tableTargetSeq;
    let failed = false;
    try {
      const patch = await api<TablePatch>('/v1/table');
      if (key !== seatKey() || epoch !== flow.syncEpoch) return;
      if (!('table' in patch) && !('tablePrivate' in patch) && !Array.isArray(patch.tables)) {
        throw new Error('服务器未返回牌桌增量');
      }
      if (applyTablePatch(patch)) flow.appliedTableSeq = Math.max(flow.appliedTableSeq, coveredSeq);
    } catch (error) {
      if (key !== seatKey()) return;
      failed = true;
      if ((error as { status?: number }).status === 401) await handleExpiredSeat(seat.value?.token || '');
      else scheduleRefresh(0); // 旧服务器没有 /table 时保留全量兜底。
    } finally {
      tableFetching = false;
      if (!failed && (flow.tableQueued || flow.tableTargetSeq > flow.appliedTableSeq)) scheduleTableRefresh(0);
    }
  }

  /** 牌桌管理写操作和每个玩法的动作都复用同一请求键。 */
  const IDEMPOTENT = new Set([
    'table_open', 'table_join', 'table_leave', 'table_start', 'table_rematch', 'table_discovery',
    ...GAME_SPECS.map(game => game.actionType),
  ]);
  const STRICT_ACTIONS = new Set(GAME_SPECS.filter(game => game.revisionMode === 'strict').map(game => game.actionType));

  /** 牌桌动作只写「做什么」；「对哪张桌、基于哪一版」在这里补。与旧版 withTableFields 一致。 */
  function withTableFields(body: Record<string, unknown>): Record<string, unknown> {
    const out = { ...body };
    const type = typeof out.type === 'string' ? out.type : '';
    if (!type || type === 'table_open') return out;
    if (type === 'table_join') {
      if (!out.table) {
        const target = activeTable.value;
        if (target) out.table = tableIdOf(target);
      }
      return out;
    }
    if (!type.startsWith('table_') && !gameSpecByActionType(type)) return out;
    const mine = tableIdOf(myTable.value);
    if (mine && !out.table) out.table = mine;
    if (STRICT_ACTIONS.has(type)) {
      const priv = snapshot.value?.tablePrivate as Record<string, unknown> | null | undefined;
      const revision = priv?.revision;
      if (typeof revision === 'number' && out.revision === undefined) out.revision = revision;
    }
    return out;
  }

  /** 有桌增量时直接应用；非牌桌动作或旧服务器仍走全量快照。 */
  async function act(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (flow.switching || roomTransition.value) {
      showToast('正在换客厅，请稍后再操作。', 'bad');
      return null;
    }
    if (flow.acting) {
      showToast('上一操作正在处理，这次尚未发送，请稍后重试。', 'bad');
      return null;
    }
    if (adoptSharedSeat()) {
      void followSharedSeat();
      showToast('席位已更新，请确认当前客厅后再操作。');
      return null;
    }
    flow.acting = true;
    const key = seatKey();
    const epoch = flow.roomStreamEpoch;
    try {
      const payload = withTableFields(body);
      const retryable = typeof payload.type === 'string' && IDEMPOTENT.has(payload.type);
      if (retryable) payload.requestId = newRequestId();
      const send = () => api<Record<string, unknown>>('/v1/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let receipt: Record<string, unknown>;
      try {
        receipt = await send();
      } catch (error) {
        // 只重发「可能没到服务器」的那一次；同一个 requestId，服务器会去重。
        if (!retryable || !(error instanceof TypeError)) throw error;
        if (epoch !== flow.roomStreamEpoch) throw error;
        if (key !== seatKey() || seatKey(readStoredSeat()) !== key) { void followSharedSeat(); return null; }
        receipt = await send();
      }
      if (key !== seatKey() || seatKey(readStoredSeat()) !== key) { void followSharedSeat(); return null; }
      if (epoch !== flow.roomStreamEpoch) return receipt;
      if (typeof receipt.seq === 'number') latest.value = Math.max(latest.value, receipt.seq);
      if ('table' in receipt || 'tablePrivate' in receipt || Array.isArray(receipt.tables)) {
        if (!applyTablePatch(receipt as TablePatch)) {
          if (!snapshot.value) void refreshSnapshot().catch(() => {});
        }
        if (payload.type === 'table_start') scheduleLedgerRefresh(0);
      } else {
        // POST 已经成功，补读失败不能让界面恢复草稿或重发动作。
        void refreshSnapshot().catch(() => {});
      }
      return receipt;
    } catch (error) {
      if (key !== seatKey() || epoch !== flow.roomStreamEpoch) throw error;
      if ((error as { status?: number }).status === 401) {
        await handleExpiredSeat((error as { seatToken?: string }).seatToken || seat.value?.token || '');
        throw error;
      }
      // 渲染器把 act 的错误吞掉了（`.catch(() => {})`），所以提示要在这里发。
      showToast((error as Error).message || '动作没成功', 'bad');
      if ((error as { status?: number }).status === 409) scheduleRefresh(0);
      throw error;
    } finally {
      flow.acting = false;
      if (flow.tableQueued || flow.tableTargetSeq > flow.appliedTableSeq) {
        flow.tableQueued = false;
        scheduleTableRefresh(0);
      }
    }
  }

  async function openRoomTable(game: string, requireHuman = false, seatCount?: 6 | 9 | 12): Promise<boolean> {
    const epoch = flow.roomStreamEpoch;
    const receipt = await act({ type: 'table_open', game, ...(requireHuman ? { requireHuman: true } : {}), ...(seatCount === undefined ? {} : { seatCount }) });
    if (!receipt) return false;
    if (epoch === flow.roomStreamEpoch) enterTable(typeof receipt.tableId === 'string' ? receipt.tableId : '');
    return true;
  }

  async function joinRoomTable(id: string): Promise<boolean> {
    const epoch = flow.roomStreamEpoch;
    const receipt = await act({ type: 'table_join', ...(id ? { table: id } : {}) });
    if (!receipt) return false;
    if (epoch === flow.roomStreamEpoch) enterTable(id);
    return true;
  }

  /**
   * 再来一局：本厅已有同玩法、还开着、没坐满的桌就并入，没有就开一张新的。
   * 服务端不复用刚结束的那张桌（终局表以桌号为主键），所以这里只需要一次动作。
   */
  async function rematchRoomTable(game: string, seatCount?: 6 | 9 | 12): Promise<boolean> {
    const epoch = flow.roomStreamEpoch;
    const receipt = await act({
      type: 'table_rematch', game,
      ...(seatCount === undefined ? {} : { seatCount }),
    });
    if (!receipt) return false;
    if (epoch === flow.roomStreamEpoch) enterTable(typeof receipt.tableId === 'string' ? receipt.tableId : '');
    return true;
  }

  async function startRoomTable(): Promise<boolean> {
    return (await act({ type: 'table_start' })) !== null;
  }

  async function leaveRoomTable(): Promise<boolean> {
    const epoch = flow.roomStreamEpoch;
    const done = (await act({ type: 'table_leave' })) !== null;
    if (done && epoch === flow.roomStreamEpoch) backToRoom();
    return done;
  }

  return {
    scheduleTableRefresh,
    act,
    openRoomTable,
    joinRoomTable,
    rematchRoomTable,
    startRoomTable,
    leaveRoomTable,
  };
}
