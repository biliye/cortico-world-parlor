import { expect, it, vi } from 'vitest';
import type { Db } from '../src/room/db.ts';
import { withRoomWrites } from '../src/room/room-write-queue.ts';

it('跨厅预约超时后，空闲厅按原顺序放行，原厅仍在等待', async () => {
  vi.useFakeTimers();
  const db = { kind: 'postgres', isTransaction: false } as Db;
  let unlock!: () => void;
  const held = new Promise<void>(resolve => { unlock = resolve; });
  const first = withRoomWrites(db, ['a'], () => held);
  const expiredWrite = vi.fn(async () => 'expired');
  const expired = withRoomWrites(db, ['a', 'b'], expiredWrite);
  const rejection = expect(expired).rejects.toMatchObject({ code: 'rate_limited' });
  const order: string[] = [];
  try {
    await vi.advanceTimersByTimeAsync(4_000);
    const waiting = withRoomWrites(db, ['b'], async () => { order.push('waiting'); });
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(4_000);
    await rejection;
    const next = withRoomWrites(db, ['b'], async () => { order.push('next'); });
    const last = withRoomWrites(db, ['b', 'a'], async () => { order.push('last'); });
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['waiting', 'next']);
    await Promise.all([waiting, next]);
    unlock();
    await Promise.all([first, last]);
    expect(order).toEqual(['waiting', 'next', 'last']);
    expect(expiredWrite).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    unlock();
    vi.useRealTimers();
  }
});
