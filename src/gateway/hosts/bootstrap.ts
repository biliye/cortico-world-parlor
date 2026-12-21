import { DIVINATION_NAME, DIVINATION_ROOM, isDivinationRoom } from '../../protocol/divination-protocol.ts';
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../db/db.ts';
import { HALL_CAPACITY } from '../storage/pg-schema.ts';
import { HttpError } from '../http/http.ts';
import { createRoom, getRoom, type RoomRow } from '../db/room-seat-db.ts';
import { lockCooRows } from '../storage/locks.ts';
import type { WorldServerContext } from '../world-server.ts';

export async function ensureDefaultRoom(this: WorldServerContext): Promise<void> {
  const system = 'system-owner';
  // INSERT OR IGNORE → 两种后端都认的 ON CONFLICT DO NOTHING。
  await this.db.prepare(
    'INSERT INTO coos(id, kind, display_name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
  ).run(system, 'system', '系统', this.now());
  if (!(await getRoom(this.db, this.defaultRoomId))) {
    await createRoom(this.db, {
      id: this.defaultRoomId,
      name: '默认客厅',
      ownerCooId: system,
      visibility: 'unlisted',
    }, this.now());
  }
  await this.ensureHall();
  this.divinationAvailable = await withTransaction(this.db, async () => {
    const topic = '家长每天可求签或摇铜钱，自家 Coo 回信解读。阁内可以看今日红榜。';
    const oldTopic = '家长每天可求签或摇铜钱，自家 Coo 回信解读。阁内可以看红榜、聊闲话。';
    await lockCooRows(this.db, [system]);
    const room = await getRoom(this.db, DIVINATION_ROOM);
    if (room) {
      const available = isDivinationRoom(room);
      if (!available) console.warn('parlor: 问卦阁未开放，保留占用房间编号的现有客厅', {
        room: room.id, nameMatches: room.name === DIVINATION_NAME, systemOwned: room.ownerCooId === system,
        visibility: room.visibility, archived: room.archivedAt !== null,
      });
      // 只替换既有系统房间的旧默认简介，保留自定义简介。
      if (available && room.topic === oldTopic) {
        await this.db.prepare('UPDATE rooms SET topic = ? WHERE id = ? AND topic = ?').run(topic, room.id, oldTopic);
      }
      return available;
    }
    await createRoom(this.db, {
      id: DIVINATION_ROOM, name: DIVINATION_NAME, ownerCooId: system, visibility: 'public',
      topic,
    }, this.now());
    return true;
  });
}

/** 大厅是特殊客厅（kind = 'hall'）：有席位、能说话，但不进目录、没有牌桌。 */
export async function ensureHall(this: WorldServerContext): Promise<RoomRow> {
  const existing = await this.db.prepare("SELECT id FROM rooms WHERE kind = 'hall' LIMIT 1").get() as { id: string } | undefined;
  if (existing) {
    const row = (await getRoom(this.db, existing.id))!;
    this.hallIdValue = row.id;
    return row;
  }
  const now = this.now();
  // 大厅靠 ux_rooms_hall 唯一：并发首访时后到的那条静默跳过，再把已有行读出来。
  await this.db.prepare(
    `INSERT INTO rooms(id, kind, name, owner_coo_id, visibility, capacity, topic, epoch, seq, created_at, last_active_at)
     VALUES (?, 'hall', ?, NULL, 'public', ?, ?, ?, 0, ?, ?)
     ON CONFLICT DO NOTHING`,
  ).run('hall', '大厅', HALL_CAPACITY, '所有客厅的入口：看谁在线、有哪些客厅、去哪串门。', randomUUID(), now, now);
  const row = (await getRoom(this.db, 'hall'))!;
  this.hallIdValue = row.id;
  return row;
}

export async function guestRoom(this: WorldServerContext): Promise<RoomRow> {
  const id = 'guest-play';
  const existing = await getRoom(this.db, id);
  const room = existing ?? await withTransaction(this.db, async () => {
    await lockCooRows(this.db, ['system-owner']);
    return await getRoom(this.db, id) ?? await createRoom(this.db, {
      id, name: '试玩客厅', ownerCooId: 'system-owner', visibility: 'public',
    }, this.now());
  });
  if (room.visibility !== 'public' || room.ownerCooId !== 'system-owner' || room.archivedAt !== null) {
    throw new HttpError(503, '试玩客厅暂不可用');
  }
  return room;
}
