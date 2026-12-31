import { withTransaction } from '../db/db.ts';
import { lockRoomRow } from '../storage/locks.ts';
import type { TableEngine, TableEvent, TableStep } from '../../protocol/table-engine.ts';
import type { RoomEvent } from '../../protocol/protocol.ts';
import { settleTable, type LiveTable } from './table-settlement.ts';
import { serializeTableState } from './table-activity.ts';
import { AUTO_TICK_MS, OFFLINE_REMINDER_MS } from './table-support.ts';
import type { TableHostContext } from './table-host.ts';

/** 每秒由网关调用：开桌超时收起；牌局超时代打/结算；托管席位立刻代打。 */
export async function tick(this: TableHostContext): Promise<void> {
  for (const table of this.liveTables()) {
    if (table.frozen) continue;
    // 没到点的桌直接跳过：不 hydrate、不查库——这是「按需调度」省下来的主要开销。
    if (!this.tableDue(table, this.now())) continue;
    // 一轮 tick 对一张桌的推进与玩家动作互斥。
    const releaseTable = await this.lockTable(table.id);
    try {
    const now = this.now();
    if (table.engine.status === 'open') {
      if (now < table.openDeadlineAt) continue;
      await this.abort(table, 'timeout', `${table.engine.label}桌连续 ${Math.round(this.openMs / 60_000)} 分钟没有入座、退座或桌聊，已经收起来了。`);
      continue;
    }
    const draft = await this.draft(table);
    const turnId = this.turnOf(draft);
    let step: TableStep | null;
    try {
      step = turnId && table.autoSeats.has(turnId)
        ? draft.autoPlay(turnId, now)
        : draft.tick(now);
    } catch (error) {
      // 长局里一次代打抛错不能把客厅锁死：整桌作废，让人看得见。
      console.error('parlor: 牌桌超时代打失败', error);
      await this.abort(table, 'error', `${table.engine.label}桌推进出错，这局作废。`);
      continue;
    }
    if (!step) continue;
    await this.commitTick(table, draft, step, now);
    } finally {
      releaseTable();
    }
  }
}

/** 这张桌现在到点了吗；没到点的桌 tick 直接跳过。 */
export function tableDue(this: TableHostContext, table: LiveTable, now: number): boolean {
  if (table.engine.status === 'open') return now >= table.openDeadlineAt;
  // 托管席位要「轮到就代打」：tick 被叫到就跑；叫醒的节奏由 nextWakeAt 控制（每秒一拍）。
  if (table.autoSeats.size > 0) return true;
  const wake = table.engine.nextWakeAt;
  // 引擎没实现查询：退回每秒 tick，语义与以前完全一致。
  if (typeof wake !== 'function') return true;
  const at = wake.call(table.engine, now);
  return at === undefined || at <= now;
}

/**
 * 下一次需要推进这张客厅里任何一张桌的时刻。没有桌、或桌上的引擎都说不用再推进
 * 就是 undefined。只看内存里的引擎，不查库、不 hydrate。
 */
export function nextWakeAt(this: TableHostContext, now = this.now()): number | undefined {
  let next: number | undefined;
  for (const table of this.liveTables()) {
    if (table.frozen) continue;
    let at: number | undefined;
    if (table.engine.status === 'open') {
      at = table.openDeadlineAt;
    } else if (table.autoSeats.size > 0) {
      // 托管席位是「按拍代打」：给下一拍，绝不给「现在」，否则网关会空转。
      at = now + AUTO_TICK_MS;
    } else {
      const wake = table.engine.nextWakeAt;
      at = typeof wake === 'function' ? wake.call(table.engine, now) : now;
    }
    if (at === undefined) continue;
    if (next === undefined || at < next) next = at;
  }
  return next;
}

export async function commitTick(this: TableHostContext, table: LiveTable, draft: TableEngine, step: TableStep, now: number): Promise<void> {
  const revision = table.revision + 1;
  const stateJson = serializeTableState(draft, table.activityActions);
  await withTransaction(this.db, async () => {
    await lockRoomRow(this.db, this.roomId);
    await this.recordStep(table, draft, step, now);
    await this.updateTableState(table.id, draft, revision, stateJson, now, step.ended ? { endedAt: now } : {});
  });
  this.publishState(table, draft, revision, stateJson);
}

/** 把一步引擎结果写进事件流：公开事件 + 每个席位的私视图；结束时结算。 */
export async function recordStep(this: TableHostContext,
  table: LiveTable, engine: TableEngine, step: TableStep, now: number, activityActions = table.activityActions,
): Promise<void> {
  if (table.engine.offlineReminder) {
    const expired: string[] = [];
    for (const seatId of table.engine.seatIds()) {
      const previous = table.engine.offlineReminder(seatId);
      if (!previous) continue;
      const current = engine.offlineReminder?.(seatId);
      if (!current?.pending || current.windowId !== previous.windowId) {
        expired.push(`${table.id}/${previous.windowId}/${seatId}`);
      }
    }
    await this.mail.readTableReminders(this.roomId, expired, now);
  }
  let ended: TableEvent | undefined;
  for (const event of step.events) {
    await this.appendTableEvent(table, event, now);
    if (event.type === 'parlor.table.end') ended = event;
  }
  const writeTurn = async (seatId: string, decision: boolean): Promise<void> => {
    // 脚本陪练不是房间席位：它们的视图不进事件流。
    if (!(await this.seatById(seatId))) return;
    const revision = table.revision + 1;
    const notification = engine.turnNotification?.(seatId, table.id, revision, now);
    const view = notification?.view ?? engine.view(seatId) as Record<string, unknown> | null;
    const text = notification?.text ?? engine.privateText(seatId, now);
    if (!view || !text) return;
    await this.events.append(this.roomId, {
      type: 'parlor.table.turn',
      ts: now,
      from: 'system',
      scope: { kind: 'seat', seatId },
      text,
      data: {
        // recordStep 写的是本次提交后的引擎状态；通知与快照必须用同一版，
        // 否则 Coo 已被叫醒、后台快照还没返回时会拿上一手的 revision 出牌。
        table: { ...view, tableId: table.id, revision },
        tableId: table.id,
        game: engine.game,
        // decision:false = 只是桌面更新（队友交了刀票/发言），不当成新的行动请求；
        // World 侧据此跳过叫醒，只刷新快照。
        ...(decision ? {} : { decision: false }),
      },
    });
    // 决策唤醒才考虑离线提醒；正文不带任何角色/阵营/目标信息。
    const reminder = decision ? engine.offlineReminder?.(seatId) : undefined;
    if (reminder?.pending) await this.mailOfflineReminder(table, seatId, reminder.windowId);
  };
  for (const seatId of step.views) await writeTurn(seatId, true);
  for (const seatId of step.refreshViews ?? []) await writeTurn(seatId, false);
  if (ended) await settleTable(this.settlementDeps(), table, engine, ended, step.seatResults, now, activityActions);
}

/**
 * 决策窗口开始时，人不在的席位留一封无秘密的信：「你的牌桌需要操作」。
 * 幂等键带窗口号：同一窗口只提醒一次；在线判断用席位最近活跃时刻。
 */
export async function mailOfflineReminder(this: TableHostContext, table: LiveTable, seatId: string, windowId: string): Promise<void> {
  const seat = await this.seatById(seatId);
  if (!seat) return;
  const lastSeen = seat.lastSeenAt ?? 0;
  if (lastSeen > this.now() - OFFLINE_REMINDER_MS) return;
  try {
    await this.mail.appendOnce(`${table.id}/${windowId}/${seatId}`, {
      room: this.roomId,
      to: seat.cooId,
      kind: 'ledger',
      action: 'table',
      fromName: '客厅',
      text: '你的牌桌需要操作；回来看一眼（parlor_game_info {op:"state"}）。这封信不含任何身份或目标信息。',
    });
  } catch (error) {
    console.error('parlor: 牌桌离线提醒没写进信箱', error);
  }
}

export function appendTableEvent(this: TableHostContext, table: LiveTable, event: TableEvent, now: number): Promise<RoomEvent> {
  return this.events.append(this.roomId, {
    type: event.type,
    ts: now,
    from: 'system',
    scope: event.scope,
    text: event.text,
    ...(event.data ? { data: { ...event.data, tableId: table.id } } : { data: { tableId: table.id } }),
  });
}
