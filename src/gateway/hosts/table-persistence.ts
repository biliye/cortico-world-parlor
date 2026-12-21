import { touchActivity } from '../db/activity.ts';
import { HostError } from '../http/host-error.ts';
import { jsonValue } from '../storage/json.ts';
import type { TableEngine } from '../../protocol/table-engine.ts';
import type { LiveTable, TableSeatRow } from './table-settlement.ts';
import { type TableReceipt, actionHash } from './table-support.ts';
import type { TableHostContext } from './table-host.ts';

export async function replayReceipt(this: TableHostContext, cooId: string, requestId: string | undefined, payload: unknown): Promise<TableReceipt | null> {
  if (!requestId) return null;
  const row = await this.db.prepare(
    'SELECT hash, receipt_json FROM action_receipts WHERE coo_id = ? AND request_id = ?',
  ).get(cooId, requestId) as { hash: string; receipt_json: unknown } | undefined;
  if (!row) return null;
  if (row.hash !== actionHash(payload)) {
    throw new HostError('conflict', '同一个 requestId 被用在了不同的动作上；换一个新的请求号');
  }
  return jsonValue<TableReceipt | null>(row.receipt_json, null);
}

export async function storeReceipt(this: TableHostContext,
  cooId: string,
  requestId: string | undefined,
  tableId: string | null,
  payload: unknown,
  receipt: TableReceipt,
  now: number,
): Promise<void> {
  await touchActivity(this.db, this.roomId, cooId, now);
  if (!requestId) return;
  // 幂等键靠主键挡第二次写；冲突就是要它抛，不做 ON CONFLICT 吞掉。
  await this.db.prepare(
    `INSERT INTO action_receipts(coo_id, request_id, room_id, table_id, hash, receipt_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    cooId, requestId, this.roomId, tableId, actionHash(payload), JSON.stringify(receipt), now,
  );
}

export async function finalization(this: TableHostContext, tableId: string): Promise<{ kind: string } | undefined> {
  const row = await this.db.prepare('SELECT kind FROM table_finalizations WHERE table_id = ?')
    .get(tableId) as { kind: string } | undefined;
  return row;
}

export async function insertBotSeats(this: TableHostContext, table: LiveTable, engine: TableEngine, now: number): Promise<void> {
  const view = engine.public() as { seats?: Array<{ id?: unknown; name?: unknown; bot?: unknown }> };
  let position = await this.nextPosition(table.id);
  for (const seat of view.seats ?? []) {
    if (seat.bot !== true || typeof seat.id !== 'string') continue;
    await this.db.prepare(
      `INSERT INTO table_seats(table_id, room_id, seat_id, coo_id, position, is_bot, joined_at)
       VALUES (?, ?, ?, NULL, ?, 1, ?)
       ON CONFLICT DO NOTHING`,
    ).run(table.id, this.roomId, seat.id, position, now);
    position += 1;
  }
}

export async function insertTableSeat(this: TableHostContext, tableId: string, seatId: string, cooId: string, position: number, isBot: boolean, now: number): Promise<void> {
  await this.db.prepare(
    `INSERT INTO table_seats(table_id, room_id, seat_id, coo_id, position, is_bot, joined_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (table_id, seat_id) DO UPDATE SET left_at = NULL, auto = 0`,
  ).run(tableId, this.roomId, seatId, cooId, position, isBot ? 1 : 0, now);
}

/** 这张桌当前还坐着几个人（含托管），用来在事件里写「几人几席」。 */
export async function seatCount(this: TableHostContext, tableId: string): Promise<number> {
  const row = await this.db.prepare(
    'SELECT COUNT(*) AS n FROM table_seats WHERE table_id = ? AND left_at IS NULL',
  ).get(tableId) as { n: number | string } | undefined;
  return Number(row?.n ?? 0);
}

export async function nextPosition(this: TableHostContext, tableId: string): Promise<number> {
  const row = await this.db.prepare(
    'SELECT COALESCE(MAX(position), -1) AS top FROM table_seats WHERE table_id = ?',
  ).get(tableId) as { top: number };
  return row.top + 1;
}

export async function markTableSeatLeft(this: TableHostContext, tableId: string, seatId: string, now: number): Promise<void> {
  await this.db.prepare(
    'UPDATE table_seats SET left_at = ? WHERE table_id = ? AND seat_id = ? AND left_at IS NULL',
  ).run(now, tableId, seatId);
}

export async function markTableSeatsLeft(this: TableHostContext, tableId: string, now: number): Promise<void> {
  await this.db.prepare('UPDATE table_seats SET left_at = ? WHERE table_id = ? AND left_at IS NULL')
    .run(now, tableId);
}

export async function tableSeatRows(this: TableHostContext, tableId: string): Promise<TableSeatRow[]> {
  return await this.db.prepare('SELECT * FROM table_seats WHERE table_id = ? ORDER BY position')
    .all(tableId) as unknown as TableSeatRow[];
}

export async function insertTableRow(this: TableHostContext, table: LiveTable, status: string, now: number, stateJson: string): Promise<void> {
  const epoch = await this.roomEpoch();
  await this.db.prepare(
    `INSERT INTO tables(id, room_id, room_epoch, game, status, host_seat_id, state_json,
       engine_version, turn_seq, revision, state_version, deadline_at, created_at, started_at,
       ended_at, end_reason, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
  ).run(
    table.id,
    this.roomId,
    epoch,
    table.game,
    status,
    table.hostSeatId,
    stateJson,
    `${table.game}/${table.engine.stateVersion}`,
    table.revision,
    table.engine.stateVersion,
    table.openDeadlineAt,
    now,
    now,
  );
}

export async function updateTableState(this: TableHostContext,
  tableId: string,
  engine: TableEngine,
  revision: number,
  stateJson: string,
  now: number,
  extra: { startedAt?: number; endedAt?: number },
): Promise<void> {
  await this.db.prepare(
    `UPDATE tables SET status = ?, state_json = ?, state_version = ?, engine_version = ?,
       revision = ?, turn_seq = ?, deadline_at = ?, updated_at = ?,
       started_at = COALESCE(?, started_at), ended_at = COALESCE(?, ended_at)
     WHERE id = ?`,
  ).run(
    engine.status,
    stateJson,
    engine.stateVersion,
    `${engine.game}/${engine.stateVersion}`,
    revision,
    revision,
    engine.status === 'open' ? now + this.openMs : this.deadlineOf(engine) ?? null,
    now,
    extra.startedAt ?? null,
    extra.endedAt ?? null,
    tableId,
  );
}

export async function updateTableRow(this: TableHostContext,
  tableId: string,
  status: string,
  now: number,
  extra: { startedAt?: number; endedAt?: number; endReason?: string } = {},
): Promise<void> {
  await this.db.prepare(
    `UPDATE tables SET status = ?, updated_at = ?,
       started_at = COALESCE(?, started_at),
       ended_at = COALESCE(?, ended_at),
       end_reason = COALESCE(?, end_reason)
     WHERE id = ?`,
  ).run(status, now, extra.startedAt ?? null, extra.endedAt ?? null, extra.endReason ?? null, tableId);
}

/** 健康心跳：只在开桌事务里写一次，避免「刚开桌就崩」被算成长停机。 */
export async function markHealthy(this: TableHostContext, now: number): Promise<void> {
  await this.db.prepare(
    `INSERT INTO meta(key, value) VALUES('last_healthy_at', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(now));
}

export async function insertActivePlayer(this: TableHostContext, cooId: string, tableId: string, now: number): Promise<void> {
  // 并发重复入桌靠主键抛错，由调用方回滚整笔事务；这里不加 ON CONFLICT。
  await this.db.prepare(
    `INSERT INTO active_table_players(coo_id, table_id, room_id, joined_at)
     VALUES (?, ?, ?, ?)`,
  ).run(cooId, tableId, this.roomId, now);
}

export async function removeActivePlayer(this: TableHostContext, cooId: string): Promise<void> {
  await this.db.prepare('DELETE FROM active_table_players WHERE coo_id = ?').run(cooId);
}

export async function clearActivePlayers(this: TableHostContext, tableId: string): Promise<void> {
  await this.db.prepare('DELETE FROM active_table_players WHERE table_id = ?').run(tableId);
}

export async function roomEpoch(this: TableHostContext): Promise<string> {
  const row = await this.db.prepare('SELECT epoch FROM rooms WHERE id = ?').get(this.roomId) as { epoch: string } | undefined;
  return row?.epoch ?? '';
}
