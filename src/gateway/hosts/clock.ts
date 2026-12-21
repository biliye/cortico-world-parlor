import { withTransaction } from '../db/db.ts';
import { seatsForOfflineRelease } from '../db/room-seat-db.ts';
import { lockCooRows } from '../storage/locks.ts';
import { CLOCK_SAFETY_MS, CLOCK_IDLE_MS } from '../server-support.ts';
import type { WorldServerContext } from '../world-server.ts';

/**
 * 启动恢复：所有还有未结束牌局的客厅都要先建出 host（恢复在 RoomHost.create 里做），
 * 不能等某个房间第一次被访问才恢复。
 */
export async function recoverOpenTables(this: WorldServerContext): Promise<void> {
  const rows = await this.db.prepare(
    `SELECT DISTINCT room_id FROM tables WHERE status IN ('open','bidding','playing')`,
  ).all() as { room_id: string }[];
  for (const row of rows) {
    try {
      await this.host(row.room_id);
    } catch (error) {
      console.error(`parlor: 客厅 ${row.room_id} 的牌桌恢复失败`, error);
    }
  }
}

/**
 * 健康心跳：写进去本身就是一次数据库可用性检查。
 * 只有存在未结束牌局时才需要（它只用来算停机时长）。
 */
export async function heartbeat(this: WorldServerContext, force = false): Promise<void> {
  const now = this.now();
  if (!force && now - this.lastHeartbeatAt < 5_000) return;
  const live = await this.db.prepare(
    `SELECT 1 AS hit FROM tables WHERE status IN ('open','bidding','playing') LIMIT 1`,
  ).get() as { hit: number } | undefined;
  if (!force && !live) return;
  await this.db.prepare(
    `INSERT INTO meta(key, value) VALUES('last_healthy_at', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(now));
  this.lastHeartbeatAt = now;
}

/**
 * 睡到下一次需要推进的时刻。同一时刻已经有更早的定时器就不动它；
 * 运行期 poke 进来的更早时刻会把这一觉叫醒。
 */
export function scheduleClock(this: WorldServerContext, at: number): void {
  if (this.closing) return;
  if (this.clockTimer && this.clockAt <= at) return;
  if (this.clockTimer) clearTimeout(this.clockTimer);
  this.clockAt = at;
  this.clockTimer = setTimeout(() => {
    this.clockTimer = undefined;
    this.clockAt = 0;
    void this.tickClock().catch((error) => { console.error('parlor: 客厅时钟出错', error); });
  }, Math.max(0, at - this.now()));
  this.clockTimer.unref?.();
}

/**
 * 有事刚提交（出牌、开桌、承诺）：让时钟马上重算一次。
 * 错过这一下也不会错—错误只是多睡一会儿，兜底扫描会补上。
 */
export function pokeClock(this: WorldServerContext): void {
  this.scheduleClock(this.now());
}

/**
 * 一次时钟推进：牌桌超时、承诺到期、余额补给。
 * 没人访问的客厅也要走到：先按「有活跃席位 / 有到期承诺 / 有未结束牌局」把 host 建出来。
 * 跑完按各客厅给出的下一拍重新睡；没东西要推进就睡到兜底扫描。
 */
export async function tickClock(this: WorldServerContext): Promise<void> {
  if (this.closing) return;
  // 上一轮还没跑完（库慢）就跳过这一轮，但要把下一拍排上，别把链断了。
  if (this.clocking) {
    this.scheduleClock(this.now() + 50);
    return;
  }
  this.clocking = true;
  const now = this.now();
  let next: number | undefined;
  let hasTables = false;
  try {
    const storyNext = await this.story.tick();
    await this.releaseEndedWebSeats(now);
    if (storyNext !== undefined) next = Math.min(storyNext, now + CLOCK_IDLE_MS);
    const occupied = await this.db.prepare(
      'SELECT DISTINCT room_id FROM room_seats WHERE released_at IS NULL',
    ).all() as { room_id: string }[];
    // 席位可能都走了，但牌局还挂着：这些客厅也得继续推进。
    const tables = await this.db.prepare(
      "SELECT DISTINCT room_id FROM tables WHERE status IN ('open','bidding','playing')",
    ).all() as { room_id: string }[];
    hasTables = tables.length > 0;
    for (const row of [...occupied, ...tables]) await this.host(row.room_id);
    const needed = new Set([...occupied, ...tables].map(row => row.room_id));
    for (const [id, host] of this.hosts) {
      if (!needed.has(id) && !this.sseHub.hasRoom(id)) continue;
      try { await host.tickClock(); } catch (error) {
        console.error('parlor: 客厅时钟出错', error);
      }
      try {
        const at = await host.nextWakeAt(now);
        if (at !== undefined && (next === undefined || at < next)) next = at;
      } catch (error) {
        console.error('parlor: 客厅下一次推进时刻算不出来', error);
      }
    }
    await this.evictIdleHosts(now, needed);
    if (now - this.lastPrune >= 3_600_000) {
      this.lastPrune = now;
      await this.webPlayers.pruneSessions(now);
      await this.coo.pruneSessions(now);
      await this.db.prepare('DELETE FROM parent_login_codes WHERE expires_at<=?').run(now);
      await this.pruneEvents(now);
    }
  } catch (error) {
    console.error('parlor: 时钟扫描失败', error);
  } finally {
    this.clocking = false;
  }
  // 运行期间有人 poke 过就一直排着更早的一拍，别再往后推。
  if (this.clockTimer) return;
  // 有牌局/承诺：一拍一秒（与旧的每秒 tick 同节奏，但没到点的桌不 hydrate）；
  // 什么都没有：十秒空扫一次，等席位或牌局出现。
  const at = next !== undefined
    ? Math.max(now + 50, hasTables ? Math.min(next, now + CLOCK_SAFETY_MS) : next)
    : now + CLOCK_IDLE_MS;
  this.scheduleClock(at);
}

/**
 * 席位离线超过阈值就释放：真人按 offlineReleaseHours，Coo 的 pet 席位按 cooOfflineReleaseHours。
 * 「在线」以 SSE 连接为准：还有一条连着就不动；牌桌锁着也不动（等这局结束）。
 * 返回这次释放了几个，方便测试和运维日志。
 */
export async function runLifecycle(this: WorldServerContext, now = this.now()) { return this.lifecycle.sweep(now); }

export async function releaseEndedWebSeats(this: WorldServerContext, now = this.now(), player?: string): Promise<void> {
  for (const seat of await this.webPlayers.endedSeats(now, player)) {
    const host = await this.host(seat.room_id);
    await withTransaction(this.db, async () => {
      await lockCooRows(this.db, [seat.coo_id]);
      const current = await host.seatOf(seat.coo_id);
      if (!current || current.tokenHash !== seat.token_hash) return;
      if (seat.guest) await host.markTableAuto(seat.coo_id);
      else if (await host.tableLock(seat.coo_id)) return;
      await host.remove(seat.coo_id, now, seat.guest ? 'guest_expired' : 'web_session_ended');
    });
  }
}

export async function logoutWebPlayer(this: WorldServerContext, cookie: string): Promise<void> {
  const player = await this.webPlayers.logout(cookie);
  if (!player) return;
  this.pokeClock();
  await this.releaseEndedWebSeats(this.now(), player);
}

export async function releaseOfflineSeats(this: WorldServerContext, now = this.now()): Promise<number> {
  const sweeps = [
    { kind: 'human' as const, ms: this.offlineReleaseMs },
    { kind: 'pet' as const, ms: this.cooOfflineReleaseMs },
  ].filter((sweep) => sweep.ms > 0);
  if (sweeps.length === 0) return 0;
  const online = this.sseHub.onlineCooIds();
  let released = 0;
  for (const sweep of sweeps) {
    const cutoff = now - sweep.ms;
    for (const seat of await seatsForOfflineRelease(this.db, sweep.kind)) {
      if (online.has(seat.cooId)) continue;
      if (seat.lastSeenAt > cutoff) continue;
      try {
        if (await (await this.host(seat.roomId)).releaseOffline(seat.cooId, seat.id, cutoff, now)) released += 1;
      } catch { /* 这间房暂时有问题就跳过，下一轮再试 */ }
    }
  }
  return released;
}
