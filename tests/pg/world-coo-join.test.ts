import { expect, it, vi } from 'vitest';
import { CooAccountDb } from '../../src/gateway/db/coo-account-db.ts';
import { activeSeatForCoo } from '../../src/gateway/db/room-seat-db.ts';
import * as writeQueue from '../../src/gateway/hosts/room-write-queue.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { pgServerStorage } from '../helpers/pg.ts';

it('大厅新 Coo 候位时尚未开户，旧客户端和主动来访绕过长队，取消不留席位', async () => {
  const app = await WorldServer.create({ ...(await pgServerStorage(':memory:')), port: 0, inviteCode: 'inv' });
  const waitingId = 'coo-join-queued';
  const cancelledId = 'coo-join-cancelled';
  const accounts = new CooAccountDb(app.dbHandle);
  const join = (id: string, body: Record<string, unknown>, signal?: AbortSignal) => fetch(`${app.url}/v1/rooms/${app.hallId}/join`, {
    method: 'POST', headers: {
      'content-type': 'application/json', 'x-parlor-invite': 'inv', 'x-parlor-coo': id,
      'x-parlor-coo-secret': `test-${id}-0123456789`,
    },
    body: JSON.stringify({ name: id, ...body }), signal,
  });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const occupying = writeQueue.withHallJoin(app.dbHandle, new AbortController().signal, () => held);
  const admission = vi.spyOn(writeQueue, 'withHallJoin');
  const cancellation = new AbortController();
  const pending: Promise<Response>[] = [];
  try {
    await app.listen();
    const waiting = join(waitingId, { waitForJoin: true });
    pending.push(waiting);
    await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(1));
    expect(await accounts.byCooId(waitingId)).toBeUndefined();
    expect(await activeSeatForCoo(app.dbHandle, waitingId)).toBeNull();
    const duplicate = await join(waitingId, { waitForJoin: true }, AbortSignal.timeout(2_000));
    expect(duplicate.status).toBe(429);
    expect(duplicate.headers.get('retry-after')).toBe('1');
    expect(await duplicate.json()).toMatchObject({ code: 'rate_limited' });

    const cancelled = join(cancelledId, { waitForJoin: true }, cancellation.signal);
    pending.push(cancelled);
    const cancelledFetch = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(2));
    cancellation.abort();
    await cancelledFetch;
    const cancelledQueue = admission.mock.results[1].value as Promise<void>;
    await expect(cancelledQueue).rejects.toMatchObject({ name: 'AbortError' });

    const legacyId = 'coo-join-legacy';
    for (const [id, request] of [[legacyId, {}], ['coo-join-visit', { waitForJoin: true, visit: true }]] as const) {
      const response = await join(id, request, AbortSignal.timeout(2_000));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ joinSeq: expect.any(Number), ownerKey: expect.any(String) });
    }
    const reissued = await join(legacyId, { waitForJoin: true }, AbortSignal.timeout(2_000));
    expect(reissued.status).toBe(200);
    expect(await reissued.json()).not.toHaveProperty('joinSeq');
    expect(admission).toHaveBeenCalledTimes(2);

    release();
    const admitted = await waiting;
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toMatchObject({ joinSeq: expect.any(Number), ownerKey: expect.any(String) });
    expect(await accounts.byCooId(cancelledId)).toBeUndefined();
    expect(await activeSeatForCoo(app.dbHandle, cancelledId)).toBeNull();
  } finally {
    release();
    cancellation.abort();
    await occupying;
    await Promise.allSettled(pending);
    admission.mockRestore();
    await app.close();
  }
});
