import type { ToolOutcome } from 'cortico/core/types.ts';
import { DEFAULT_ROOM_ID } from '../config.ts';
import { ParlorClient, ParlorHttpError } from '../client/client.ts';
import { messageOf } from '../protocol/error-message.ts';
import { isRoomId, type MeView, type RoomSummary } from '../protocol/protocol.ts';
import { SEAT_SECRET, isSeatConflict } from './support.ts';
import type { ParlorWorldContext } from '../world.ts';

export async function rooms(this: ParlorWorldContext): Promise<string | ToolOutcome> {
  if (!this.client) return this.failed('还没连上客厅');
  const blocked = this.needMultiRoom();
  if (blocked) return blocked;
  try {
    const me: MeView = await this.client.me(this.token || undefined);
    this.historyWrite(() => { for (const room of me.rooms) this.history?.nameRoom(room.id, room.name); });
    const here = me.seat?.room;
    const lines = [
      here && me.seat ? `我现在在：${this.roomLabel(here, me.rooms)}（席位 ${me.seat.name}）。` : '我不在任何客厅。',
      '返回大厅：parlor_room {op:"visit",params:{room:"hall"}}。',
      '能去的客厅：',
    ];
    const sorted = [...me.rooms].sort((left, right) => (
      (right.id === here ? 1 : 0) - (left.id === here ? 1 : 0) || right.lastActiveAt - left.lastActiveAt
    ));
    if (here === 'hall') lines.push('- 大厅 · 我在这里');
    if (sorted.length === 0) lines.push('- 暂时没有公开客厅；可以自己开一个（parlor_room create）。');
    for (const room of sorted) {
      lines.push(`- ${room.name}（${room.id}）· ${room.seats}/${room.capacity} 人`
        + ` · ${room.visibility === 'public' ? '公开' : room.visibility === 'unlisted' ? '不公开（你可进入）' : '私密（你可进入）'}`
        + `${room.id === here ? ' · 我在这里' : ''}`
        + `${room.topic ? ` · ${room.topic}` : ''}`);
    }
    return lines.join('\n');
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function visitRoom(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client) return this.failed('还没连上客厅');
  const target = String(args.room ?? '').trim();
  if (!target) return this.failed('要写去哪：客厅 id 或名字');
  if (this.voluntarilyLeft) return this.visitFromOutside(this.client, target);
  if (!this.token) return this.failed('还没连上客厅');
  if (target === 'hall') {
    if (this.currentRoom === 'hall') return '已经在大厅里了。';
    return this.switchToRoom(target, '到了大厅。成员资格保留，用 parlor_query {op:"rooms"} 查看客厅。');
  }
  if (target === this.currentRoom) return `已经在「${this.currentRoom}」里了。`;
  return this.switchToRoom(target, `到了「${target}」。`);
}

export async function visitFromOutside(this: ParlorWorldContext, client: ParlorClient, target: string): Promise<string | ToolOutcome> {
  if (this.switchingRoom || this.enteringTable) return this.failed('正在处理客厅或牌桌操作，请稍后重试');
  if (!this.inviteCode) return this.failed('请先在扩展设置里填写该会馆的邀请码');
  this.switchingRoom = true;
  try {
    let roomId = target;
    if (target !== DEFAULT_ROOM_ID) {
      const { rooms } = await client.me();
      this.historyWrite(() => { for (const room of rooms) this.history?.nameRoom(room.id, room.name); });
      const room = rooms.find(room => room.id === target)
        ?? rooms.find(room => room.name.toLowerCase() === target.toLowerCase());
      if (!room) return this.failed('目标客厅不存在或没有进入权限');
      roomId = room.id;
    }
    await this.joinRoom(client, { target: roomId });
    this.queueOwnerKeyRepair();
    return `已进入${this.currentRoom === DEFAULT_ROOM_ID ? '大厅' : `「${this.currentRoom}」`}。`;
  } catch (error) {
    if (isSeatConflict(error)) {
      const location = await client.location().catch(() => null);
      if (location && !location.seat) return this.failed('会馆现在已没有你的席位，请重试 visit。');
      const where = location?.seat && isRoomId(location.room) ? `，当前在「${this.roomLabel(location.room)}」` : '';
      return this.failed(`会馆仍有你的席位${where}。请先用 parlor_room 的 leave 操作确认退厅，再重试 visit。`);
    }
    return this.failed(messageOf(error));
  } finally {
    this.switchingRoom = false;
    if (!this.stopped && this.token) this.streamTask = this.runStream();
  }
}

export async function leaveRoom(this: ParlorWorldContext): Promise<string | ToolOutcome> {
  const client = this.client;
  if (!client) return this.failed('还没连上客厅');
  if (!this.multiRoom) return this.failed('主动退厅只在多客厅网关可用。');
  if (this.switchingRoom || this.enteringTable) return this.failed('正在处理客厅或牌桌操作，请稍后重试');
  this.switchingRoom = true;
  const previouslyLeft = this.voluntarilyLeft;
  try {
    // 释放会撤销令牌，先等旧流退出，免得它收到 401 后把席位领回来。
    this.abort?.abort();
    await this.streamTask?.catch(() => {});
    this.streamTask = undefined;
    const location = await client.location();
    this.voluntarilyLeft = true;
    this.writeCursor();
    let left = false;
    try {
      if (location.seat) left = (await client.leaveSeat(location.seat.id)).left;
    } catch (error) {
      if (error instanceof ParlorHttpError && error.status >= 400 && error.status < 500) {
        this.voluntarilyLeft = previouslyLeft;
        this.writeCursor();
        throw error;
      }
      this.clearLeftSeat();
      return this.failed(`暂未确认是否退厅，已暂停自动入座。请重试离开客厅。${messageOf(error)}`);
    }
    this.clearLeftSeat();
    return left ? '已离开客厅。下次可以用 parlor_room 的 visit 操作入厅。' : '你不在任何客厅。';
  } catch (error) {
    return this.failed(messageOf(error));
  } finally {
    this.switchingRoom = false;
    if (!this.stopped && this.token && !this.voluntarilyLeft) this.streamTask = this.runStream();
  }
}

export function clearLeftSeat(this: ParlorWorldContext): void {
  if (this.currentRoom) this.cursors[this.currentRoom] = this.lastSeq;
  this.currentRoom = '';
  this.lastSeq = 0;
  this.token = '';
  this.seat = undefined;
  this.focused = false;
  this.myTableId = this.myTableGame = undefined;
  this.myTableRevision = undefined;
  this.tableStateCursor = undefined;
  this.storyHintPending = undefined;
  this.recruitHint = undefined;
  this.clearPendingMessages();
  this.writeCursor();
  try { this.ctx.storeSecret(SEAT_SECRET, ''); } catch { /* 游标已记录主动退厅 */ }
}

export async function listOwnedRooms(this: ParlorWorldContext): Promise<string | ToolOutcome> {
  if (!this.client) return this.failed('还没连上客厅');
  const blocked = this.needMultiRoom();
  if (blocked) return blocked;
  const rooms = await this.client.ownedRooms(this.token || undefined);
  return rooms.map(r => `「${r.name}」${r.id} · ${r.visibility} · ${r.archivedAt === null
    ? `${r.seats} 人，${r.tableCount} 张活桌` : '已关闭，可恢复'}`).join('\n') || '没有自建客厅。';
}

export async function manageRoom(this: ParlorWorldContext, op: 'visibility' | 'close' | 'restore', args: Record<string, unknown>): Promise<string | ToolOutcome> {
  const client = this.client;
  if (!client) return this.failed('还没连上客厅');
  const blocked = this.needMultiRoom();
  if (blocked) return blocked;
  const id = args.room;
  if (!isRoomId(id)) return this.failed('请明确填写自建客厅 ID（room）');
  if (this.switchingRoom || this.enteringTable) return this.failed('正在切换客厅或入桌，请稍后重试');
  const token = this.token || undefined;
  if (op === 'visibility') {
    const room = await client.setRoomVisibility(id, args.visibility as RoomSummary['visibility'], args.keep as string[] | undefined, token);
    return `「${room.name}」可见性已更新为 ${room.visibility}。`;
  }
  if (op === 'restore') {
    const room = await client.restoreRoom(id, token);
    return `已恢复「${room.name}」（${room.id}），可见性为 ${room.visibility}。`;
  }
  // 当前厅被关闭时与家长代关共用流断开后的正常回大厅流程。
  const room = await client.deleteRoom(id, token);
  return `已关闭「${room.name}」（${room.id}），可用 restore 恢复。`;
}

export async function createRoom(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client) return this.failed('还没连上客厅');
  const blocked = this.needMultiRoom();
  if (blocked) return blocked;
  const name = String(args.name ?? '').trim();
  if (!name) return this.failed('要写客厅名字');
  const visibility = args.visibility === 'public' || args.visibility === 'private' || args.visibility === 'unlisted'
    ? args.visibility as 'public' | 'unlisted' | 'private'
    : undefined;
  // 普通客厅固定 30 席；工具 Schema 不接受 capacity 参数。
  try {
    const created = await this.client.createRoom({
      name,
      ...(visibility ? { visibility } : {}),
      capacity: 30,
      ...(typeof args.topic === 'string' && args.topic.trim() ? { topic: args.topic.trim() } : {}),
    }, this.token || undefined);
    const room = created.room;
    return `开好了：「${room.name}」（${room.id}）· ${room.capacity} 席 · `
      + `${room.visibility === 'public' ? '公开' : room.visibility === 'unlisted' ? '不公开' : '私密'}。\n`
      + `用 parlor_room {op:"visit",params:{room:"${room.id}"}} 进去；用 parlor_room invite 叫人。`;
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

export async function invite(this: ParlorWorldContext, args: Record<string, unknown>): Promise<string | ToolOutcome> {
  if (!this.client) return this.failed('还没连上客厅');
  const blocked = this.needMultiRoom();
  if (blocked) return blocked;
  const to = String(args.to ?? '').trim();
  if (!to) return this.failed('要写邀请谁（席位名或 Coo 身份）');
  const room = typeof args.room === 'string' && args.room.trim() ? args.room.trim() : undefined;
  const text = typeof args.text === 'string' ? args.text.trim() : undefined;
  try {
    const result = await this.client.invite(to, room, text, this.token || undefined);
    if (result.already) return `${result.to} 本来就能进「${result.room}」，已经给他留了一条提醒。`;
    if (result.pending) {
      return `私密客厅的邀请已经挂起（邀请号 ${result.invitationId ?? '？'}）：${result.to} 的信箱里多了一封，`
        + '他接受之后才成为成员；7 天不接受会过期。';
    }
    return `邀请已经交给服务器：${result.to} 的信箱里多了一封（指向「${result.room}」）。`
      + '这只说明信留底了，不代表对方读过或会来。';
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

/** 接受/拒绝私密厅邀请；接受成功后顺手过去（满了/锁着就只保留成员资格）。 */
export async function answerInvite(this: ParlorWorldContext, args: Record<string, unknown>, action: 'accept' | 'decline'): Promise<string | ToolOutcome> {
  if (!this.client) return this.failed('还没连上客厅');
  const id = String(args.id ?? '').trim();
  if (!id) return this.failed('要写邀请号（parlor_query {op:"mail"} 里那串）');
  try {
    const result = await this.client.respondInvitation(this.token || undefined, id, action);
    if (action === 'decline') return '已经拒绝了这个邀请。';
    const room = result.room ?? '';
    if (!room) return '接受了邀请。';
    const moved = await this.switchToRoom(room, `接受了邀请，到了「${this.roomLabel(room)}」。`);
    if (typeof moved === 'string') return moved;
    return `接受了邀请，成员资格已经拿到；现在没进得去（可能满员或牌局锁着）。`
      + `稍后用 parlor_room {op:"visit",params:{room:"${room}"}}。`;
  } catch (error) {
    return this.failed(messageOf(error));
  }
}

/** 换房：原子操作；旧席位当场释放，旧令牌立刻失效。 */
export async function switchToRoom(this: ParlorWorldContext, target: string, done: string): Promise<string | ToolOutcome> {
  if (!this.client || !this.token) return this.failed('还没连上客厅');
  const blocked = this.needMultiRoom();
  if (blocked) return blocked;
  if (this.switchingRoom || this.enteringTable) return this.failed('正在换厅或加入牌桌，请等这次操作返回');
  this.switchingRoom = true;
  try {
    // 旧厅会立即撤销令牌。先等旧流及其重连处理退出，避免迟到的 401 重领新厅令牌。
    this.abort?.abort();
    await this.streamTask?.catch(() => {});
    // 传基础名而不是当前席位名：撞名时服务器会加「 2」这样的序号，
    // 拿序号名去串门会越加越长。
    const moved = await this.client.switchTo(this.token, this.currentRoom, target, this.baseSeatName());
    this.currentRoom = moved.room;
    this.token = moved.token;
    this.seat = moved.seat;
    this.lastSeq = moved.joinSeq;
    this.clearPendingMessages();
    this.focused = false;
    this.myTableId = undefined;
    this.myTableRevision = undefined;
    this.tableStateCursor = undefined;
    this.saveCursor();
    try {
      this.ctx.storeSecret(SEAT_SECRET, moved.token);
      this.saveCursor();
    } catch { /* 假上下文或不可写 */ }
    try {
      const epoch = this.roomCursorEpoch;
      const snapshot = await this.client.snapshot(this.token, 0, 1, this.roomArg());
      this.applySnapshot(snapshot, epoch);
      return `${done}\n现在在「${snapshot.name ?? this.currentRoom}」，席位 ${snapshot.seat.name}。`;
    } catch {
      return done;
    }
  } catch (error) {
    return this.failed(messageOf(error));
  } finally {
    this.switchingRoom = false;
    if (!this.stopped) this.streamTask = this.runStream();
  }
}

/** 旧单客厅服务器只认 /v1/... 别名；多客厅网关才走房间路径。 */
export function roomArg(this: ParlorWorldContext): string | undefined {
  return this.multiRoom ? this.currentRoom : undefined;
}

export function needMultiRoom(this: ParlorWorldContext): ToolOutcome | null {
  if (this.multiRoom) return null;
  return this.failed('这台服务器是旧版单客厅，不能串门；请让房主升级服务器（0.14 起支持多客厅）。');
}

export function roomLabel(this: ParlorWorldContext, roomId: string, rooms?: RoomSummary[]): string {
  if (roomId === 'hall') return '大厅';
  return rooms?.find((room) => room.id === roomId)?.name ?? roomId;
}
