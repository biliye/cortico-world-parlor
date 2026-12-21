import { gameById } from '../games/registry.ts';
import type { TableEngine } from '../../protocol/table-engine.ts';
import { abortTable, recordTableRefund, type LiveTable, type TableRow, type TableSettlementDeps } from './table-settlement.ts';
import { hydrateTableRow, recoverRoomTables, type TableRecoveryDeps } from './table-recovery.ts';
import type { TableHostContext } from './table-host.ts';

export function settlementDeps(this: TableHostContext): TableSettlementDeps {
  return {
    db: this.db,
    roomId: this.roomId,
    ledger: this.ledger,
    mail: this.mail,
    now: this.now,
    onTableResult: this.onTableResult,
    finalization: (tableId) => this.finalization(tableId),
    tableSeatRows: (tableId) => this.tableSeatRows(tableId),
    seatById: (seatId) => this.seatById(seatId),
    markTableSeatsLeft: (tableId, now) => this.markTableSeatsLeft(tableId, now),
    clearActivePlayers: (tableId) => this.clearActivePlayers(tableId),
    updateTableRow: (tableId, status, now, extra) => this.updateTableRow(tableId, status, now, extra),
    appendTableEvent: (table, event, now) => this.appendTableEvent(table, event, now),
    removeTableFromCache: (tableId) => { this.tables.delete(tableId); },
  };
}

export function recoveryDeps(this: TableHostContext): TableRecoveryDeps {
  return {
    ...this.settlementDeps(),
    events: this.events,
    tables: this.tables,
    openMs: this.openMs,
    turnMs: this.turnMs,
    recovery: this.recovery,
    seatName: (seatId) => this.seatName(seatId),
    withCurrentNames: (engine) => this.withCurrentNames(engine),
    deadlineOf: (engine) => this.deadlineOf(engine),
    abort: (table, reason, text) => this.abort(table, reason, text),
  };
}

export function abort(this: TableHostContext, table: LiveTable, reason: 'timeout' | 'error' | 'offline' | 'restart', text: string): Promise<void> {
  return abortTable(this.settlementDeps(), table, reason, text);
}

export function refund(this: TableHostContext, table: { id: string }, reason: string, now: number): Promise<void> {
  return recordTableRefund(this.settlementDeps(), table, reason, now);
}

// —— 恢复 ——

export function recoverLiveTables(this: TableHostContext): Promise<void> {
  return recoverRoomTables(this.recoveryDeps());
}

export function hydrate(this: TableHostContext, row: TableRow): Promise<TableEngine> {
  return hydrateTableRow(this.recoveryDeps(), row);
}

// —— 小工具 ——

/** 只在牌局副本中采用当前席名；不改手牌、角色、版本或已写入的历史事件。 */
export async function withCurrentNames(this: TableHostContext, engine: TableEngine): Promise<TableEngine> {
  if (engine.stateVersion === 0 || !['ddz', 'werewolf'].includes(engine.game)) return engine;
  const names = new Map((await this.seats.seats()).map(seat => [seat.id, seat.name]));
  const state = engine.exportState() as { seats: Array<{ id: string; name: string }> };
  if (!state.seats.some(seat => names.has(seat.id) && names.get(seat.id) !== seat.name)) return engine;
  const copy = gameById(engine.game)!.create({
    host: { id: engine.host, name: names.get(engine.host) ?? '' },
    now: this.now(),
    ...(this.turnMs !== undefined ? { turnMs: this.turnMs } : {}),
  });
  copy.restoreState({ ...state, seats: state.seats.map(seat => ({ ...seat, name: names.get(seat.id) ?? seat.name })) });
  return copy;
}
