import { expect, it, vi } from 'vitest';
import type { Db } from '../src/room/db.ts';
import { withRoomWrites } from '../src/room/room-write-queue.ts';

it('房间队列拒绝逾期操作，释放行锁后只执行仍在等的操作', async () => {
  vi.useFakeTimers();
  const db = { kind: 'postgres', isTransaction: false } as Db;
  let unlock!: () => void;
  const held = new Promise<void>(resolve => { unlock = resolve; });
  const first = withRoomWrites(db, ['a'], () => held);
  const expiredWrite = vi.fn(async () => 'expired');
  const expired = withRoomWrites(db, ['a', 'b'], expiredWrite);
  const rejection = expect(expired).rejects.toMatchObject({ code: 'rate_limited' });
  try {
    await vi.advanceTimersByTimeAsync(8_000);
    await rejection;
    const next = withRoomWrites(db, ['b'], async () => 'next');
    const last = withRoomWrites(db, ['a', 'b'], async () => 'last');
    unlock();
    const order: string[] = [];
    await Promise.all([first, next.then(value => order.push(value)), last.then(value => order.push(value))]);
    expect(order).toEqual(['next', 'last']);
    expect(expiredWrite).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    unlock();
    vi.useRealTimers();
  }
});
