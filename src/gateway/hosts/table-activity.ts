import { jsonObject } from '../storage/json.ts';
import type { TableEngine, TableEvent, TableSeatResult } from '../../protocol/table-engine.ts';

export type TableActivityActions = ReadonlyMap<string, number>;

function minimumActions(game: string): number {
  return game === 'gomoku' ? 3 : 1;
}

/** 活跃只认客户端实际提交并经引擎接受的动作，认输本身不算。 */
export function recordTableAction(
  game: string, previous: TableActivityActions | undefined, seatId: string, events: readonly TableEvent[],
): TableActivityActions | undefined {
  const count = previous?.get(seatId) ?? 0;
  if (count >= minimumActions(game) || events.some(event => event.type === 'parlor.table.resign')) return previous;
  if (game === 'go' && !events.some(event => event.type === 'parlor.table.action'
    && (event.data?.move as { point?: unknown } | undefined)?.point != null)) return previous;
  return new Map(previous).set(seatId, count + 1);
}

/** 同一份事务快照保留动作凭据，终局结算后只持久化有资格的玩家。 */
export function serializeTableState(engine: TableEngine, actions?: TableActivityActions): string {
  const state = engine.exportState();
  return JSON.stringify(actions?.size && engine.status !== 'ended'
    ? { ...state as Record<string, unknown>, _activityActions: Object.fromEntries(actions) }
    : state);
}

export function activityActionsFromState(snapshot: unknown): TableActivityActions | undefined {
  const actions = jsonObject(jsonObject(snapshot)?._activityActions);
  if (!actions) return undefined;
  return new Map(Object.entries(actions).filter(
    (entry): entry is [string, number] => Number.isInteger(entry[1]) && Number(entry[1]) > 0,
  ));
}

/** 等人阶段尚未补脚本。席位重入会复用同一行，故把实际同时在座的峰值随快照保存。 */
export function serializeOpenState(engine: TableEngine, previous?: { engine: TableEngine; stateJson: string }): string {
  // 旧快照没有峰值。恢复后第一步如果是退席，也要算上动作前的在座人数。
  const peak = Math.max(engine.seatIds().length, previous?.engine.seatIds().length ?? 0,
    Number(jsonObject(previous?.stateJson)?._openPeak ?? 0));
  return JSON.stringify({ ...engine.exportState() as object, _openPeak: peak });
}

export function engineTableState(state: unknown): unknown {
  const snapshot = jsonObject(state);
  if (!snapshot) return state;
  const { _activityActions, _openPeak, ...engineState } = snapshot;
  return engineState;
}

export function tableActivityPlayers(
  engine: TableEngine,
  seats: readonly { seat_id: string; coo_id: string | null; is_bot: number }[],
  results: readonly TableSeatResult[],
  actions: TableActivityActions,
): { cooId: string; team: string | null }[] {
  const participants = new Map<string, { cooId: string; team: string | null }>();
  const bySeatId = new Map(seats.map(seat => [seat.seat_id, seat]));
  const minimum = minimumActions(engine.game);
  for (const result of results) {
    const seat = bySeatId.get(result.seatId);
    if (!seat?.coo_id || seat.is_bot || (actions.get(seat.seat_id) ?? 0) < minimum) continue;
    if (engine.hasActivity?.(seat.seat_id) === false) continue;
    participants.set(seat.coo_id, { cooId: seat.coo_id, team: result.team ?? null });
  }
  const players = [...participants.values()];
  if (players.length < 2) return [];
  const firstTeam = players[0]!.team;
  return firstTeam === null || players.some(player => player.team !== firstTeam) ? players : [];
}
