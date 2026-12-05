import type { Db } from './db.ts';
import { HostError } from './host-error.ts';

const MAX_PENDING_WRITES = 256;
const MAX_WRITE_WAIT_MS = 8_000;
const ACCOUNT_CREATION = Symbol('account creation');

type WriteKey = string | symbol;
type WaitingWrite = () => void;

const queues = new WeakMap<Db, Map<WriteKey, WaitingWrite[]>>();

/** 同厅的高频写操作在借连接前排队，锁序和写入完整性仍由 SQL 保证。 */
export function withRoomWrites<T>(db: Db, roomIds: readonly string[], write: () => Promise<T>): Promise<T> {
  return withQueuedWrite(db, roomIds, '客厅正在处理较多操作，请稍后重试', write);
}

/** 新账号共享数据库容量锁，单独排队，避免每个等待者都借一条连接。 */
export function withAccountCreation<T>(db: Db, write: () => Promise<T>): Promise<T> {
  return withQueuedWrite(db, [ACCOUNT_CREATION], '家长账户创建请求较多，请稍后重试', write);
}

async function withQueuedWrite<T>(db: Db, keys: readonly WriteKey[], busyMessage: string, write: () => Promise<T>): Promise<T> {
  if (db.kind !== 'postgres' || db.isTransaction || keys.length === 0) return write();

  let queue = queues.get(db);
  if (!queue) {
    queue = new Map();
    queues.set(db, queue);
  }
  const entries = [...new Set(keys)].map(key => ({ key, pending: queue.get(key) ?? [] }));
  const busy = () => new HostError('rate_limited', busyMessage);
  if (entries.some(({ pending }) => pending.length >= MAX_PENDING_WRITES)) throw busy();

  let admit!: () => void;
  const ready = new Promise<void>(resolve => { admit = resolve; });
  const isFirst = (): boolean => entries.every(({ pending }) => pending[0] === notify);
  const notify = (): void => { if (isFirst()) admit(); };
  // 同步加入所有房间，只在各厅都轮到自己时借连接。
  for (const { key, pending } of entries) {
    pending.push(notify);
    queue.set(key, pending);
  }

  try {
    if (!isFirst()) {
      const startedWaiting = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<false>(resolve => {
        timer = setTimeout(resolve, MAX_WRITE_WAIT_MS, false);
        timer.unref?.();
      });
      const admitted = await Promise.race([ready.then(() => true), deadline]);
      clearTimeout(timer);
      if (!admitted || performance.now() - startedWaiting >= MAX_WRITE_WAIT_MS) throw busy();
    }
    return await write();
  } finally {
    // 超时和完成都直接摘除预约。只唤醒受影响的新队首，保留其他预约的顺序。
    const next = new Set<WaitingWrite>();
    for (const { key, pending } of entries) {
      const position = pending.indexOf(notify);
      pending.splice(position, 1);
      if (pending.length === 0) queue.delete(key);
      else if (position === 0) next.add(pending[0]);
    }
    for (const wake of next) wake();
  }
}
