import { withTransaction } from '../db/db.ts';
import { lockRoomRow, lockTableRow } from '../storage/locks.ts';
import { HostError, StaleRevisionError } from '../http/host-error.ts';
import { gameById } from '../games/registry.ts';
import { XiangqiMoveError } from '../games/xiangqi-table.ts';
import { isUniqueViolation } from '../storage/errors.ts';
import type { TableStep } from '../../protocol/table-engine.ts';
import { isPoint } from '../../protocol/games/gomoku-rules.ts';
import type { RoomEvent } from '../../protocol/protocol.ts';
import { recordTableAction, serializeTableState } from './table-activity.ts';
import { refreshAfterConflict } from './table-restore.ts';
import { type TableReceipt, type TableActOptions, clampText, asHostError } from './table-support.ts';
import type { TableHostContext } from './table-host.ts';

export async function act(this: TableHostContext, cooId: string, action: unknown, options: TableActOptions = {}): Promise<TableReceipt> {
  const table = await this.requireMyTable(cooId, options.tableId);
  const releaseTable = await this.lockTable(table.id);
  let seatId: string | undefined;
  try {
  const seat = await this.requireSeat(cooId);
  seatId = seat.id;
  if (table.frozen) throw new HostError('conflict', '这张桌子恢复失败，已经被隔离开了');
  const requestId = options.requestId;
  const replay = await this.replayReceipt(cooId, requestId, {
    type: 'table_act', tableId: table.id, action,
  });
  if (replay) return replay;
  if (!requestId) {
    throw new HostError('invalid', '缺少 requestId：牌桌动作要带幂等键。请让 Coo 更新客厅扩展到最新版后再打牌');
  }
  // 并发策略按游戏注册：骰子/斗地主仍是整桌 revision 乐观锁；狼人杀是窗口制——
  // 同一窗口多人各自有动作槽，revision 只当参考，windowId 与槽位由引擎在
  // 事务内对「最新已提交快照」校验，先交的人不会把别人的票顶成 409。
  const definition = gameById(table.game);
  if (definition?.revisionMode !== 'window') {
    if (options.revision === undefined) {
      throw new HostError('invalid', '缺少牌桌版本。请刷新网页，或让 Coo 更新客厅扩展到最新版后再打牌');
    }
    const rejected = table.rejectedPlacement;
    if (options.revision !== table.revision || (rejected?.revision === table.revision
      && rejected.seatId === seat.id && isPoint(action) && rejected.row === action.row && rejected.col === action.col)) {
      throw new StaleRevisionError(table.id, table.revision);
    }
  }
  const now = this.now();
  const draft = await this.draft(table);
  let step: TableStep;
  try {
    step = draft.act(seat.id, action, now);
  } catch (error) {
    if (error instanceof XiangqiMoveError && error.alternative) {
      const { from, to } = error.alternative;
      throw new HostError('invalid', error.message, {
        table: table.id, revision: table.revision, deadline: error.deadline, action: 'move', params: { from, to },
      });
    }
    return asHostError(error);
  }
  const revision = table.revision + 1;
  const activityActions = recordTableAction(table.game, table.activityActions, seat.id, step.events);
  const stateJson = serializeTableState(draft, activityActions);
  const receipt: TableReceipt = { tableId: table.id, revision };
  if (draft.game === 'werewolf') {
    const own = draft.view(seat.id) as { windowId?: string; inspections?: NonNullable<TableReceipt['inspection']>[] } | null;
    receipt.windowId = own?.windowId;
    const move = action as { move?: string; target?: number };
    if (move.move === 'inspect' && move.target != null) receipt.inspection = own?.inspections?.at(-1);
  }
  const duplicateAct = await withTransaction(this.db, async () => {
    await lockRoomRow(this.db, this.roomId);
    // 库里的 revision 必须还是我们手里这一版；不一致说明有别的写者推进过。
    const revisionInDb = await lockTableRow(this.db, table.id);
    if (revisionInDb !== undefined && revisionInDb !== table.revision) {
      throw new StaleRevisionError(table.id, revisionInDb);
    }
    await this.recordStep(table, draft, step, now, activityActions);
    await this.updateTableState(table.id, draft, revision, stateJson, now, step.ended ? { endedAt: now } : {});
    await this.finishReceipt(receipt, draft);
    await this.storeReceipt(cooId, requestId, table.id, { type: 'table_act', tableId: table.id, action }, receipt, now);
  }).catch(async (error: unknown) => {
    // 并发重试撞到回执主键：这笔已经回滚，回读原回执返回给调用方。
    if (requestId && isUniqueViolation(error)) {
      const existing = await this.replayReceipt(cooId, requestId, { type: 'table_act', tableId: table.id, action });
      if (existing) return existing;
    }
    throw error;
  });
  if (duplicateAct) return duplicateAct;
  this.publishState(table, draft, revision, stateJson, { activityActions });
  return receipt;
  } catch (error) {
    if (error instanceof StaleRevisionError) {
      // 客户端与内存不一致时也要核对库，不能把旧宿主自己的版本当成最新版本。
      const previous = table.revision;
      const latest = await refreshAfterConflict(this, table);
      if (latest !== undefined) {
        if (latest > previous && table.game === 'gomoku' && seatId && isPoint(action)) {
          table.rejectedPlacement = { seatId, revision: latest, row: action.row, col: action.col };
        }
        throw new StaleRevisionError(table.id, latest);
      }
    }
    throw error;
  } finally {
    releaseTable();
  }
}

/** 桌内说话：只给那一刻坐在桌上的人（和回放）看。 */
export async function say(this: TableHostContext, cooId: string, text: string, tableId?: string, mentions: string[] = []): Promise<RoomEvent> {
  const table = await this.requireMyTable(cooId, tableId);
  const releaseTable = await this.lockTable(table.id);
  try {
    const seat = await this.requireSeat(cooId);
    if (table.engine.status === 'ended') throw new HostError('invalid', '这张桌子已经结束了，回客厅说吧');
    if (!table.engine.has(seat.id)) throw new HostError('invalid', '你不在这一桌，回客厅说吧');
    // 狼人杀进行中锁普通桌聊：发言次数/狼聊限制走游戏动作，不能从桌聊绕过去。
    if (table.engine.chatLocked?.()) {
      throw new HostError('conflict', `${table.engine.label}进行中，桌上的发言走游戏动作（发言机会只有一次），不能用普通桌聊`);
    }
    const body = clampText(text);
    const seats: string[] = [];
    for (const seatId of table.engine.seatIds()) {
      if (await this.seatById(seatId)) seats.push(seatId);
    }
    const now = this.now();
    return await withTransaction(this.db, async () => {
      const event = await this.events.append(this.roomId, {
        type: 'parlor.table.say',
        ts: now,
        from: seat.id,
        scope: { kind: 'table', tableId: table.id, seats },
        text: body,
        mentions: mentions.filter((id) => seats.includes(id)),
        data: { name: seat.name, tableId: table.id },
      });
      if (table.engine.status === 'open') {
        const deadline = now + this.openMs;
        await this.db.prepare('UPDATE tables SET deadline_at = ?, updated_at = ? WHERE id = ?').run(deadline, now, table.id);
        this.db.afterCommit(() => { table.openDeadlineAt = deadline; });
      }
      return event;
    });
  } finally { releaseTable(); }
}

// —— 移除/托管 ——

/**
 * 把这个人从这一房所有未结束的桌里标成托管：他的回合由脚本代打，
 * 结算仍算他一份，一人一桌的锁保留到结算。
 */
export async function markAuto(this: TableHostContext, cooId: string): Promise<string[]> {
  const seat = await this.seats.activeSeat(cooId);
  if (!seat) return [];
  const ids: string[] = [];
  for (const table of this.liveTables()) {
    if (!table.engine.has(seat.id)) continue;
    const updated = await this.db.prepare(
      'UPDATE table_seats SET auto = 1 WHERE table_id = ? AND seat_id = ? AND left_at IS NULL',
    ).run(table.id, seat.id);
    if (updated.changes > 0) {
      this.db.afterCommit(() => { table.autoSeats.add(seat.id); });
      ids.push(table.id);
    }
  }
  return ids;
}

/**
 * 运营命令：把一张隔离/卡住的桌作废并按开局明细退款（走与超时同一条事务）。
 * 返回 false = 这个客厅里没有这张桌（可能已经结束/在别的厅）。
 */
export async function voidTable(this: TableHostContext, tableId: string, note = '运营者处理'): Promise<boolean> {
  const table = this.tables.get(tableId);
  if (!table) return false;
  await this.abort(table, 'error', `${table.engine.label}桌由运营者作废：${note}。`);
  return true;
}
