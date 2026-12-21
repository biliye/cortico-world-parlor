import type { IncomingMessage, ServerResponse } from 'node:http';
import { serveWebPlayerRoute } from './gateway-web-player.ts';
import { cookieOf, ROOM_SNAPSHOT_WAIT_MS, seatOfRow } from '../server-support.ts';
import type { WorldServerContext } from '../world-server.ts';

export function acquireRoomSnapshot(this: WorldServerContext): boolean {
  if (this.roomSnapshotsInFlight >= this.expensiveReadConcurrency) return false;
  this.roomSnapshotsInFlight++;
  return true;
}

export async function waitForRoomSnapshot(this: WorldServerContext, res: ServerResponse): Promise<boolean> {
  if (res.destroyed) return false;
  if (this.acquireRoomSnapshot()) return true;
  if (this.roomSnapshotWaiters.size >= this.expensiveReadConcurrency) return false;
  return new Promise(resolve => {
    const finish = (admitted: boolean): void => {
      clearTimeout(timer);
      res.off('close', cancel);
      this.roomSnapshotWaiters.delete(finish);
      resolve(admitted);
    };
    const cancel = (): void => finish(false);
    const timer = setTimeout(cancel, ROOM_SNAPSHOT_WAIT_MS);
    this.roomSnapshotWaiters.add(finish);
    res.once('close', cancel);
  });
}

export function releaseRoomSnapshot(this: WorldServerContext): void {
  const next = this.roomSnapshotWaiters.values().next().value;
  if (next) next(true);
  else this.roomSnapshotsInFlight--;
}

export async function tryWebEntryPreview<T>(this: WorldServerContext, read: () => Promise<T>): Promise<T | undefined> {
  if (this.webEntryPreviews >= 2 || !this.acquireRoomSnapshot()) return undefined;
  this.webEntryPreviews++;
  // 收到回执后可以补读。迟到的查询仍占用名额，避免高峰期累积更多查询。
  const reading = Promise.resolve().then(read).catch(() => undefined).finally(() => {
    this.webEntryPreviews--;
    this.releaseRoomSnapshot();
  });
  this.track(reading);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, 600, undefined); });
    return await Promise.race([reading, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function webPlayerRoute(this: WorldServerContext, req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<void> {
  await serveWebPlayerRoute(req, res, url, method, {
    db: this.db,
    coo: this.coo,
    webPlayers: this.webPlayers,
    registry: this.registry,
    identityAuthority: this.identityAuthority,
    audienceUrl: () => this.audienceUrl(),
    cookieOf,
    webCookie: (token, expiresAt) => this.webCookie(token, expiresAt),
    requireWebPost: (r) => this.requireWebPost(r),
    checkOperator: (r) => this.checkOperator(r),
    checkLoginIpRate: (r) => this.checkWebRate(this.webLoginIpRates, this.requestIpRateKey(r)),
    checkRedeemIpRate: (r) => this.checkWebRate(this.webRedeemIpRates, this.requestIpRateKey(r)),
    checkLoginNameRate: (name) => this.checkWebRate(this.webLoginNameRates, name),
    checkCredentialRate: (accountId) => this.checkWebRate(this.webCredentialRates, accountId),
    parentSession: (r) => this.parentSession(r),
    desktopParent: (r) => this.desktopParent(r),
    ensurePlayerCoo: (account, requested) => this.ensurePlayerCoo(account, requested),
    logoutWebPlayer: (cookie) => this.logoutWebPlayer(cookie),
    guestRoom: () => this.guestRoom(),
    ensureHall: () => this.ensureHall(),
    assertRoomEntry: (roomId, cooId) => this.assertRoomEntry(roomId, cooId),
    host: (roomId) => this.host(roomId),
    seatOfRow: (roomId, seat) => seatOfRow(this.db, roomId, seat),
    onlineSeatIds: (roomId) => this.sseHub.onlineSeatIds(roomId),
    tryEntryPreview: (read) => this.tryWebEntryPreview(read),
    markDirty: (roomId) => this.sseHub.markDirty(roomId),
    pokeClock: () => this.pokeClock(),
  });
}
