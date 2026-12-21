import type { Db } from './db.ts';
import { EventDb } from './event-db.ts';
import { REPLAY_RETENTION_MS, TABLE_SNAPSHOT_RETENTION_MS } from '../../protocol/replay.ts';
import { expireInvitations } from './room-access-db.ts';

const RECEIPT_RETENTION_MS = 24 * 60 * 60_000;

/** 每轮每种数据只处理一批，分开提交，积压留到后续时钟扫描。 */
export async function pruneGatewayData(db: Db, now: number): Promise<void> {
  const before = now - REPLAY_RETENTION_MS;
  const snapshotsBefore = now - TABLE_SNAPSHOT_RETENTION_MS;
  const events = new EventDb(db);
  const rooms = await db.prepare(
    'SELECT r.id FROM rooms r WHERE EXISTS (SELECT 1 FROM events e WHERE e.room_id = r.id)',
  ).all<{ id: string }>();
  for (const room of rooms) {
    try {
      await events.pruneTableTurns(room.id, snapshotsBefore, before);
      await events.prune(room.id, before);
    } catch (error) {
      console.error(`parlor: 清理事件失败（${room.id}）`, error);
    }
  }

  for (const table of ['action_receipts', 'table_entry_receipts']) {
    await db.prepare(
      `DELETE FROM ${table} WHERE (coo_id, request_id) IN (
         SELECT coo_id, request_id FROM ${table} WHERE created_at < ? ORDER BY created_at LIMIT 5000
       )`,
    ).run(now - RECEIPT_RETENTION_MS);
  }
  await db.prepare(
    `UPDATE tables SET state_json = NULL WHERE id IN (
       SELECT t.id FROM tables t LEFT JOIN table_finalizations f ON f.table_id = t.id
       WHERE t.state_json IS NOT NULL AND t.status IN ('ended','abandoned')
         AND COALESCE(f.at, t.ended_at) < ? ORDER BY COALESCE(f.at, t.ended_at), t.id LIMIT 5000
     )`,
  ).run(snapshotsBefore);
  await db.prepare(
    `DELETE FROM mail WHERE seq IN (
       SELECT seq FROM mail WHERE kind = 'ledger' AND action = 'table' AND read_at IS NOT NULL
         AND ts < ? ORDER BY ts LIMIT 5000
     )`,
  ).run(before);
  await expireInvitations(db, now);
  await db.prepare(
    `DELETE FROM room_invitations WHERE id IN (
       SELECT id FROM room_invitations WHERE status <> 'pending'
         AND COALESCE(handled_at, created_at) < ? ORDER BY COALESCE(handled_at, created_at), id LIMIT 5000
     )`,
  ).run(before);
}
