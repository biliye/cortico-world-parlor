import { createHash } from 'node:crypto';
import type { Db } from '../db/db.ts';
import { HostError } from '../http/host-error.ts';
import { TableError, type TableStatus } from '../../protocol/table-engine.ts';
import type { RoomEvent } from '../../protocol/protocol.ts';
import type { SeatRow } from '../db/room-seat-db.ts';

export const OPEN_MS = 30 * 60_000;
/** 托管席位（Coo 掉线/被移出）由脚本代打的节拍：一秒一拍，与旧的每秒 tick 一致。 */
export const AUTO_TICK_MS = 1_000;
export const MAX_TABLE_TEXT = 400;
/** 一房同时未结束的桌数上限（30 人分 10 桌斗地主）。 */
export const MAX_LIVE_TABLES = 10;
/** 停机超过这么久，已开局的桌作废（只留一条 refund 终态）。 */
export const MAX_DOWNTIME_MS = 30 * 60_000;
/** 恢复后给真人的最短重连时间。 */
export const MIN_HUMAN_RESUME_MS = 10_000;
/** 结束的桌子在内存里留几张给「刚打完」的页面看。 */
export const KEEP_ENDED = 3;
/** 席位最近活跃晚于这个阈值才算「在线」；离线决策留无秘密的提醒信。 */
export const OFFLINE_REMINDER_MS = 90_000;

export interface TableHostOptions {
  db: Db;
  roomId: string;
  /** 仅在事件所在事务提交成功后通知网关推送。 */
  onCommit?: (roomId: string) => void;
  onTableResult?: (game: string) => void;
  now?: () => number;
  /** 每手时限（测试里调短）。 */
  turnMs?: number;
  /** 等人桌连续多久没有入座、退座或桌聊才收起。 */
  openMs?: number;
  /**
   * 启动恢复的基准：最后一次「服务还在正常推进」的时刻。
   * 没有值就用这些桌子自己的 updated_at 当基准（等同于「刚刚还在」）。
   */
  recovery?: { lastHealthyAt?: number; maxDowntimeMs?: number; minHumanMs?: number };
  /** 先手座位随机源（0 ≤ 值 < max）；生产不传，测试传固定值。 */
  randomSeat?: (max: number) => number;
}

export interface TableSeatLookup {
  /** 这个 coo 在这个客厅的活跃席位；不在厅里返回 null。 */
  activeSeat(cooId: string): Promise<SeatRow | null>;
  /** 客厅里所有活跃席位。 */
  seats(): Promise<SeatRow[]>;
}

export interface TableReceipt {
  tableId: string;
  revision: number;
  seq?: number;
  ts?: number;
  at?: string;
  deadline?: number;
  deadlineAt?: string;
  turn?: string;
  seats?: string[];
  text?: string;
  windowId?: string;
  inspection?: { day: number; target: number; result: 'wolf' | 'good' };
}

export interface StartReceipt extends TableReceipt {
  seats: string[];
}

export interface TableOpenResult {
  tableId: string;
  event: RoomEvent;
  receipt: TableReceipt;
}

export interface TableLeaveResult {
  event: RoomEvent;
  closed: boolean;
  receipt: TableReceipt;
}

export interface TableJoinResult {
  event: RoomEvent;
  tableId: string;
  receipt: TableReceipt;
}

/** 「再来一局」的结果：`created` 说明这是新开的桌，`joined` 说明本次真的坐下了。 */
export interface TableRematchResult {
  tableId: string;
  game: string;
  joined: boolean;
  created: boolean;
  receipt: TableReceipt;
}

export interface TableLockInfo {
  tableId: string;
  game: string;
  label: string;
  status: TableStatus;
  hostSeatId: string;
}

export interface TableActOptions {
  tableId?: string;
  /** 动作基于哪一版桌面；对不上就是视图过期。 */
  revision?: number;
  /** 客户端生成的幂等键；重试必须复用。 */
  requestId?: string;
}

export const clampText = (value: unknown): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new HostError('invalid', '消息不能为空');
  if (text.length > MAX_TABLE_TEXT) throw new HostError('invalid', `一句话最多 ${MAX_TABLE_TEXT} 个字`);
  return text;
};

export const statusLabel = (status: TableStatus): string => ({
  open: '还没开局', bidding: '叫地主中', playing: '进行中', ended: '已经结束',
} as Record<TableStatus, string>)[status] ?? status;

/** 引擎错误 → 网关错误码。 */
export const asHostError = (error: unknown): never => {
  if (error instanceof HostError) throw error;
  if (error instanceof TableError) {
    if (error.code === 'rate_limited') throw new HostError('rate_limited', error.message);
    const code = error.code === 'not_seated' || error.code === 'not_host' || error.code === 'not_turn'
      ? 'forbidden'
      : error.code === 'full' || error.code === 'seated' || error.code === 'expired' ? 'conflict'
        : 'invalid';
    throw new HostError(code, error.message);
  }
  throw error;
};

export const isLive = (status: TableStatus): boolean => status === 'open' || status === 'bidding' || status === 'playing';

export const actionHash = (value: unknown): string => createHash('sha256')
  .update(JSON.stringify(value))
  .digest('hex');
