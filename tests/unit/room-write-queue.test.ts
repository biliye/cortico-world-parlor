import { expect, it, vi } from 'vitest';
import type { Db } from '../../src/gateway/db/db.ts';
import { withHallJoin, withRoomWrites } from '../../src/gateway/hosts/room-write-queue.ts';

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

it('大厅候位有独立上限，及时取消与超时都不会进入入座操作', async () => {
  vi.useFakeTimers();
  const db = { kind: 'postgres', isTransaction: false } as Db;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const occupying = withHallJoin(db, new AbortController().signal, () => held);
  const controllers = Array.from({ length: 256 }, () => new AbortController());
  const join = vi.fn(async () => {});
  const waiting = Promise.allSettled(controllers.map(({ signal }) => withHallJoin(db, signal, join)));
  try {
    await expect(withHallJoin(db, new AbortController().signal, join)).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(withRoomWrites(db, ['hall'], async () => 'ordinary write')).resolves.toBe('ordinary write');
    controllers[0].abort();
    await vi.advanceTimersByTimeAsync(0);
    const next = withHallJoin(db, new AbortController().signal, join);
    const nextRejected = expect(next).rejects.toMatchObject({ code: 'rate_limited' });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(vi.getTimerCount()).toBe(256);
    await vi.advanceTimersByTimeAsync(47_000);
    const [first, ...rest] = await waiting;
    expect(first).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
    expect(rest.every(result => result.status === 'rejected' && result.reason?.code === 'rate_limited')).toBe(true);
    await nextRejected;
    expect(join).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    release();
    await occupying;
    await withHallJoin(db, new AbortController().signal, join);
    expect(join).toHaveBeenCalledOnce();
  } finally {
    controllers.forEach(controller => controller.abort());
    release();
    await occupying;
    vi.useRealTimers();
  }
});
