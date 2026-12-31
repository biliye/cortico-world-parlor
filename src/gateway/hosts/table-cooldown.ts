import { serverClock } from '../../protocol/clock.ts';
import { tableCapacity } from '../../protocol/table-engine.ts';
import type { Db } from '../db/db.ts';
import { HostError } from '../http/host-error.ts';

const MINUTE = 60_000;
const LEVELS = [5, 15, 30];
const WINDOW_MS = 24 * 60 * MINUTE;
const MAX_COOLDOWN_MS = Math.max(...LEVELS) * MINUTE;

interface HostedTable {
  at: number;
  started: number;
  game: string;
  capacity: string | null;
  peak: string | null;
  intervals: [number, number][] | null;
}

/** 旧快照没有等人阶段的峰值。相邻区间按先离后入算，不能把轮换当成同时坐满。 */
function filled(row: HostedTable): boolean {
  const required = row.game === 'dice' ? 2 : row.game === 'werewolf'
    ? Number(row.capacity) || tableCapacity(row.game) : tableCapacity(row.game);
  if (!required) return false;
  if (row.peak != null) return Number(row.peak) >= required;
  const seats = row.intervals ?? [];
  // 桌主从开桌一直在座，双人局即使在同一毫秒收桌也算到过两人。
  if (required === 2) return seats.length >= 2;
  return seats.some(([at]) => seats.filter(([start, end]) => start <= at && at < end).length >= required);
}

/** 只在开桌或向外招募的事务里、锁住账户后检查。按最后一次作废固定窗口和截止，
 * 避免第 5 次空收触发后，较早的记录滑出十分钟窗口就立即解禁。 */
export async function checkTableCooldown(db: Db, cooId: string, now: number): Promise<void> {
  // 多取最长冷却期，避免冷却中最早一桌滑出查询窗口而提前解禁。
  const rows = await db.prepare(
    `SELECT COALESCE(t.ended_at, t.created_at) AS at, t.started_at IS NOT NULL AS started, t.game,
            t.state_json ->> 'seatCount' AS capacity, t.state_json ->> '_openPeak' AS peak,
            CASE WHEN t.started_at IS NULL AND t.state_json ->> '_openPeak' IS NULL THEN
              (SELECT jsonb_agg(jsonb_build_array(s.joined_at, COALESCE(s.left_at, t.ended_at)))
                 FROM table_seats s WHERE s.table_id = t.id AND s.is_bot = 0)
            END AS intervals
       FROM table_seats h JOIN tables t ON t.id = h.table_id
      WHERE h.coo_id = ? AND h.position = 0 AND t.status <> 'open'
        AND COALESCE(t.ended_at, t.created_at) > ?
        AND (t.started_at IS NOT NULL OR (t.status = 'abandoned' AND t.end_reason IN ('closed', 'timeout')))
      ORDER BY at DESC, t.created_at DESC, started DESC`,
  ).all<HostedTable>(cooId, now - WINDOW_MS - MAX_COOLDOWN_MS);
  if (!rows.length || rows[0].started) return;
  const last = Number(rows[0].at);
  if (last + MAX_COOLDOWN_MS <= now) return;
  let full = 0;
  let recent = 0;
  for (const [index, row] of rows.entries()) {
    if (row.started || last - row.at >= WINDOW_MS) break;
    if (index === full && filled(row)) full++;
    if (last - Number(row.at) < 10 * MINUTE) recent++;
  }
  const level = Math.min(2, Math.max(full - 3, recent - 5));
  if (level < 0) return;
  const until = last + LEVELS[level] * MINUTE;
  if (until <= now) return;
  const reason = full - 3 >= recent - 5 ? `连续 ${full} 次坐满未开局就收桌或超时` : `10 分钟内 ${recent} 次未开局就收桌或超时`;
  const seconds = Math.ceil((until - now) / 1000);
  throw new HostError('rate_limited',
    `${reason}，开桌和招募冷却至 ${serverClock(until)}（UTC+8），还剩 ${seconds} 秒。期间仍可加入别人开的桌。`,
    undefined, seconds);
}
