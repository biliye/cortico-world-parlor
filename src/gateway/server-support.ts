import type { AccountHistoryQuery } from './db/personal-account.ts';
import type { ActivitySchedule } from './db/activity-hall-db.ts';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AccountCreationRateError, AccountLimitError } from './db/coo-account-db.ts';
import type { Db } from './db/db.ts';
import type { StorageKind } from './storage/open.ts';
import { GAME_RESPONSE_MAX_BYTES, type TableLogQuery } from '../protocol/table-engine.ts';
import { TABLE_REPLAY_LIMIT, type TableReplayQuery } from './hosts/table-replay.ts';
import { registeredHandle } from './http/global-identity.ts';
import { HostError } from './hosts/room-host.ts';
import { HttpError, json } from './http/http.ts';
import { RoomSeatError, activeSeats, type RoomRow } from './db/room-seat-db.ts';
import type { Seat, SeatKind, WakeTier } from '../protocol/protocol.ts';
import { StoryError } from './db/story-db.ts';

export interface WorldServerOptions {
  imageDir?: string;
  /** 独立运营钥匙；不是房主的 ownerKey，不配置则关闭运营写入口。 */
  operatorKey?: string;
  /** 服务端只支持 PostgreSQL。 */
  storage?: StorageKind;
  /** 已停用的旧参数；传入会报错，不会创建 SQLite。 */
  dbFile?: string;
  /** PostgreSQL 连接串；storage=postgres 时必填，缺了直接报错。 */
  databaseUrl?: string;
  /** 连接池上限（只对 PostgreSQL 生效）。 */
  poolMax?: number;
  /** 单条语句超时毫秒（只对 PostgreSQL 生效）。 */
  statementTimeoutMs?: number;
  /** self = 本机提供统一身份；URL = 信任该身份服务；省略保留旧协议。 */
  identityAuthority?: string;
  /** 反向代理后的公开源地址；临时通行证只能用于这个目标。 */
  publicUrl?: string;
  /** 信任回环连接的反代地址。默认在配置公开源时启用。 */
  trustLoopbackProxy?: boolean;
  host?: string;
  port?: number;
  defaultRoomId?: string;
  inviteCode?: string;
  /** 网页「用户名 + 邀请码」的访客入口；默认关。 */
  allowGuestJoin?: boolean;
  /** 真人席位离线多少小时后释放；默认 6，0 = 关。 */
  offlineReleaseHours?: number;
  /** 家长账户上限（应用层容量，不是库级约束）；默认 DEFAULT_ACCOUNT_LIMIT。 */
  accountLimit?: number;
  /** Coo 的 pet 席位离线多少小时后释放；默认 6，0 = 关。 */
  cooOfflineReleaseHours?: number;
  cooIdleMinutes?: number;
  roomArchiveHours?: number;
  /** 牌桌每手/每窗时限基准（staging/测试调短用；不传用各游戏默认）。 */
  tableTurnMs?: number;
  /** 闲置 RoomHost 缓存淘汰时长（毫秒）；默认 15 分钟，0 = 关。 */
  hostIdleEvictMs?: number;
  /** 活动厅第 0 期的收卷窗口。省略时展示筹备状态。 */
  activityPeriod?: ActivitySchedule;
  now?: () => number;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const RATE_KEY_CAPACITY = 4_000;
export const PUBLIC_RATE_OVERFLOW = { overflowBuckets: 1_024 };
export const GUEST_WRITE_PATHS = new Set(['/v1/table-entry', '/v1/support/feedback', '/v1/mail/read-all', '/v1/me/leave']);

export const PACKAGE_VERSION = ((): string => {
  try {
    const raw = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof raw.version === 'string' ? raw.version : '';
  } catch { return ''; }
})();

export function boundedGameJson(res: ServerResponse, body: unknown, tooLarge = '游戏查询结果超出大小限制；历史请缩小范围后分页查询'): void {
  if (Buffer.byteLength(JSON.stringify(body)) > GAME_RESPONSE_MAX_BYTES) {
    throw new HttpError(413, tooLarge);
  }
  json(res, 200, body);
}

export function gameLogQuery(params: URLSearchParams): TableLogQuery {
  const query: TableLogQuery = {
    review: ['true', '1'].includes(params.get('review') ?? ''),
    wolfChat: ['true', '1'].includes(params.get('wolfChat') ?? ''),
  };
  for (const key of ['day', 'seatNo', 'limit'] as const) {
    if (!params.has(key)) continue;
    const value = Number(params.get(key));
    if (!Number.isSafeInteger(value) || value < 1 || (key === 'limit' && value > 200)) {
      throw new HttpError(400, `${key} 要是正整数（limit ≤ 200）`);
    }
    query[key] = value;
  }
  const cursor = params.get('cursor');
  if (cursor !== null) {
    if (!cursor || cursor.length > 64) throw new HttpError(400, '历史游标无效');
    query.cursor = cursor;
  }
  return query;
}

export function tableReplayQuery(params: URLSearchParams, op: 'replay' | 'replayStep'): TableReplayQuery {
  const table = params.get('table')?.trim();
  if (params.has('table') && !table) throw new HttpError(400, 'table 要填桌号');
  const integer = (key: 'seq' | 'before' | 'limit', max: number): number | undefined => {
    if (!params.has(key)) return undefined;
    const value = Number(params.get(key));
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new HttpError(400, `${key} 要是 1 到 ${max} 的整数`);
    }
    return value;
  };
  if (op === 'replayStep') {
    const seq = integer('seq', 2_147_483_647);
    if (!table || seq === undefined || params.has('before') || params.has('limit')) {
      throw new HttpError(400, 'replayStep 请填写 table 和 seq');
    }
    return { table, seq, limit: 1 };
  }
  const before = integer('before', 2_147_483_647);
  if (params.has('seq') || (before !== undefined && !table)) {
    throw new HttpError(400, 'before 只用于有桌号的回放翻页，seq 只用于 replayStep');
  }
  return { table, before, limit: integer('limit', TABLE_REPLAY_LIMIT) ?? TABLE_REPLAY_LIMIT };
}

export const cookieOf = (req: IncomingMessage, name: string): string => {
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) {
      try { return decodeURIComponent(rest.join('=')); } catch { return ''; }
    }
  }
  return '';
};

export const statusOf = (error: unknown): number => {
  if (error instanceof HttpError || error instanceof StoryError) return error.status;
  if (error instanceof AccountCreationRateError) return 429;
  // 账户表满 = 服务端容量问题，回 503（可等房主扩容后再试），不要报成 500「服务端出错」。
  if (error instanceof AccountLimitError) return 503;
  if (error instanceof HostError) {
    if (error.code === 'rate_limited') return 429;
    if (error.code === 'not_found') return 404;
    if (error.code === 'gone') return 410;
    if (error.code === 'forbidden') return 403;
    if (error.code === 'conflict' || error.code === 'full' || error.code === 'already_seated') return 409;
    return 400;
  }
  if (error instanceof RoomSeatError) {
    if (error.code === 'room_not_found' || error.code === 'seat_not_found' || error.code === 'unknown_coo') return 404;
    if (error.code === 'room_full' || error.code === 'already_seated' || error.code === 'name_taken' || error.code === 'room_exists') return 409;
    return 400;
  }
  return 500;
};

/**
 * 时钟的兜底拍：就算所有客厅都说「没东西要推进」，最多睡这么久也要醒一次，
 * 兜住漏掉的 poke（比如别处直接改了库）。有牌局在跑时这一拍只是一次空扫：
 * 没到点的桌不进 hydrate、不查库，省下来的正是每桌每秒的那份开销。
 */
export const CLOCK_SAFETY_MS = 1_000;
/** 一张桌、一条承诺都没有时的空扫间隔：只是看一眼有没有新席位/新牌局。 */
export const CLOCK_IDLE_MS = 10_000;
/** 闲置客厅（无活跃席位、无未结束牌局、无 SSE）从 RoomHost 缓存中淘汰的默认等待时长。 */
export const HOST_IDLE_EVICT_MS = 15 * MINUTE_MS;
export const ROOM_SNAPSHOT_WAIT_MS = 200;

/** 个人历史的查询参数：会馆账号（/v1/me/history）与家长页（/v1/parent/history）共用一套解析。 */
export const historyQuery = (params: URLSearchParams): AccountHistoryQuery => {
  const q = Object.fromEntries(params);
  return {
    kind: (q.kind ?? 'games') as 'games' | 'gifts', game: q.game, room: q.room,
    ...Object.fromEntries(['from', 'until', 'before', 'limit']
      .filter(k => q[k] !== undefined).map(k => [k, Number(q[k])])),
  };
};

export const seatOfRow = async (db: Db, roomId: string, seat: {
  id: string; name: string; kind: SeatKind; tier: WakeTier; joinedAt: number; cooId: string;
}): Promise<Seat> => ({
  id: seat.id, name: seat.name, kind: seat.kind, tier: seat.tier, joinedAt: seat.joinedAt,
  handle: await registeredHandle(db, seat.cooId),
});

export const roomSummary = async (db: Db, room: RoomRow) => {
  const tables = await db.prepare(
    "SELECT game, COUNT(*) AS n FROM tables WHERE room_id = ? AND status IN ('open', 'bidding', 'playing') GROUP BY game ORDER BY game",
  ).all(room.id) as { game: string; n: number }[];
  return {
    id: room.id,
    kind: room.kind,
    name: room.name,
    topic: room.topic,
    visibility: room.visibility,
    capacity: room.capacity,
    seats: (await activeSeats(db, room.id)).filter((seat) => seat.kind !== 'observer').length,
    tableCount: tables.reduce((total, row) => total + Number(row.n), 0),
    games: tables.map(row => row.game),
    archived: room.archivedAt !== null,
    lastActiveAt: room.lastActiveAt,
  };
};

/** Only aggregate seats and tables for rooms this caller can see. */
export async function roomDirectory(db: Db, cooId: string | null, includeMine = false) {
  const rows = await db.prepare(`
    WITH visible_rooms AS (
      SELECT r.*, COALESCE(r.owner_coo_id = ?, FALSE) OR m.room_id IS NOT NULL AS mine
      FROM rooms r
      LEFT JOIN room_members m ON m.room_id = r.id AND m.coo_id = ? AND m.removed_at IS NULL
      WHERE r.kind = 'room' AND r.archived_at IS NULL
        AND (r.visibility = 'public' OR r.owner_coo_id = ? OR m.room_id IS NOT NULL)
    ), seats AS (
      SELECT s.room_id, COUNT(*) AS n
      FROM room_seats s JOIN visible_rooms r ON r.id = s.room_id
      WHERE s.released_at IS NULL AND s.kind <> 'observer' GROUP BY s.room_id
    ), room_tables AS (
      SELECT t.room_id, COUNT(*) AS n, array_agg(DISTINCT t.game ORDER BY t.game) AS games
      FROM tables t JOIN visible_rooms r ON r.id = t.room_id
      WHERE t.status IN ('open', 'bidding', 'playing') GROUP BY t.room_id
    )
    SELECT r.id, r.kind, r.name, r.topic, r.visibility, r.capacity, r.mine,
           r.last_active_at AS "lastActiveAt", COALESCE(s.n, 0) AS seats,
           COALESCE(t.n, 0) AS "tableCount", COALESCE(t.games, ARRAY[]::text[]) AS games
    FROM visible_rooms r LEFT JOIN seats s ON s.room_id = r.id LEFT JOIN room_tables t ON t.room_id = r.id
    ORDER BY r.last_active_at DESC, r.created_at DESC, r.id ASC
  `).all<Omit<Awaited<ReturnType<typeof roomSummary>>, 'archived'> & { mine: number }>(cooId, cooId, cooId);
  return rows.map(({ mine, ...room }) => ({ ...room, archived: false, ...(includeMine ? { mine: Boolean(mine) } : {}) }));
}
