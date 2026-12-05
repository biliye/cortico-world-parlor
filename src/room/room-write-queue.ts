import type { Db } from './db.ts';
import { HostError } from './host-error.ts';

const MAX_ROOM_WRITES = 256;
const MAX_ROOM_WAIT_MS = 8_000;

type RoomWrite = () => void;

const queues = new WeakMap<Db, Map<string, RoomWrite[]>>();
const roomBusy = (): HostError => new HostError('rate_limited', '客厅正在处理较多操作，请稍后重试');

/** 同厅的高频写操作在借连接前排队，锁序和写入完整性仍由 SQL 保证。 */
export async function withRoomWrites<T>(db: Db, roomIds: readonly string[], write: () => Promise<T>): Promise<T> {
  if (db.kind !== 'postgres' || db.isTransaction || roomIds.length === 0) return write();

  let queue = queues.get(db);
  if (!queue) {
    queue = new Map();
    queues.set(db, queue);
  }
  const rooms = [...new Set(roomIds)].map(id => ({ id, pending: queue.get(id) ?? [] }));
  if (rooms.some(({ pending }) => pending.length >= MAX_ROOM_WRITES)) throw roomBusy();

  let admit!: () => void;
  const ready = new Promise<void>(resolve => { admit = resolve; });
  const isFirst = (): boolean => rooms.every(({ pending }) => pending[0] === notify);
  const notify = (): void => { if (isFirst()) admit(); };
  // 同步加入所有房间，只在各厅都轮到自己时借连接。
  for (const { id, pending } of rooms) {
    pending.push(notify);
    queue.set(id, pending);
  }

  try {
    if (!isFirst()) {
      const startedWaiting = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<false>(resolve => {
        timer = setTimeout(resolve, MAX_ROOM_WAIT_MS, false);
        timer.unref?.();
      });
      const admitted = await Promise.race([ready.then(() => true), deadline]);
      clearTimeout(timer);
      if (!admitted || performance.now() - startedWaiting >= MAX_ROOM_WAIT_MS) throw roomBusy();
    }
    return await write();
  } finally {
    // 超时和完成都直接摘除预约。只唤醒受影响的新队首，保留其他预约的顺序。
    const next = new Set<RoomWrite>();
    for (const { id, pending } of rooms) {
      const position = pending.indexOf(notify);
      pending.splice(position, 1);
      if (pending.length === 0) queue.delete(id);
      else if (position === 0) next.add(pending[0]);
    }
    for (const wake of next) wake();
  }
}
