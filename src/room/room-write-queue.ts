import type { Db } from './db.ts';
import { HostError } from './host-error.ts';

const MAX_ROOM_WRITES = 256;
const MAX_ROOM_WAIT_MS = 8_000;

interface RoomWrites {
  tail: Promise<void>;
  size: number;
}

const queues = new WeakMap<Db, Map<string, RoomWrites>>();
const roomBusy = (): HostError => new HostError('rate_limited', '客厅正在处理较多操作，请稍后重试');

/** 同厅的高频写操作在借连接前排队，锁序和写入完整性仍由 SQL 保证。 */
export async function withRoomWrites<T>(db: Db, roomIds: readonly string[], write: () => Promise<T>): Promise<T> {
  if (db.kind !== 'postgres' || db.isTransaction || roomIds.length === 0) return write();

  let queue = queues.get(db);
  if (!queue) {
    queue = new Map();
    queues.set(db, queue);
  }
  const ids = [...new Set(roomIds)];
  const preceding = ids.map(id => queue.get(id));
  if (preceding.some(entry => entry && entry.size >= MAX_ROOM_WRITES)) {
    throw roomBusy();
  }

  // 一次登记全部房间。相向换厅的两个操作共用同一个排队顺序。
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  const ready = Promise.all(preceding.map(entry => entry?.tail));
  const tail = ready.then(() => done);
  const reservations = ids.map((id, index) => {
    const entry = preceding[index] ?? { tail, size: 0 };
    entry.size += 1;
    entry.tail = tail;
    queue.set(id, entry);
    return { id, entry };
  });

  const finish = (): void => {
    for (const { id, entry } of reservations) {
      entry.size -= 1;
      if (entry.size === 0) queue.delete(id);
    }
    release();
  };

  if (preceding.some(Boolean)) {
    const startedWaiting = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<false>(resolve => {
      timer = setTimeout(resolve, MAX_ROOM_WAIT_MS, false);
      timer.unref?.();
    });
    const admitted = await Promise.race([ready.then(() => true), deadline]);
    clearTimeout(timer);
    if (!admitted || performance.now() - startedWaiting >= MAX_ROOM_WAIT_MS) {
      // 逾期操作原位退队，等轮到时再释放额度，避免单个行锁卡住后无限堆积队尾。
      void ready.then(finish);
      throw roomBusy();
    }
  }

  try {
    return await write();
  } finally {
    finish();
  }
}
