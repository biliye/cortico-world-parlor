/**
 * 私密厅的准入与邀请。
 *
 * 三种可见性各是一个意思：
 * - public：公开目录，有平台身份就能进；
 * - unlisted：不进目录，但知道房间 id 的人照样能进（不列目录 ≠ 私密）；
 * - private：只有房主和 `room_access` 里 active 的人能进。
 *
 * 进过房间本身不产生授权（`room_members` 只是访问记录）；只有接受私密厅邀请
 * 才写 `room_access`。邀请 7 天过期；转发的 invitationId 不会把权限给别的账号。
 */
import { randomUUID } from 'node:crypto';
import { PRIVATE_ROOM_ENTRY_DENIED, type OwnedRoom } from '../../protocol/protocol.ts';
import type { Db } from './db.ts';
import { getRoom, type RoomRow } from './room-seat-db.ts';

/** 仅限所有者本人。成员身份不授予管理权，关闭后仍可查到并恢复。 */
export async function ownedRooms(db: Db, cooId: string, defaultRoomId: string): Promise<OwnedRoom[]> {
  return db.prepare(`SELECT r.id, r.name, r.visibility, r.archived_at AS "archivedAt",
      (SELECT COUNT(*) FROM room_seats s WHERE s.room_id = r.id
        AND s.released_at IS NULL AND s.kind <> 'observer') AS seats,
      (SELECT COUNT(*) FROM tables t WHERE t.room_id = r.id
        AND t.status IN ('open','bidding','playing')) AS "tableCount"
    FROM rooms r WHERE r.owner_coo_id = ? AND r.kind = 'room'
      AND r.owner_coo_id <> 'system-owner' AND r.id <> ?
    ORDER BY r.archived_at NULLS FIRST, r.created_at DESC, r.id`).all<OwnedRoom>(cooId, defaultRoomId);
}

/** 私信归收件人；发信地点仍遵循客厅的访问权限。 */
export async function visibleDmRoom(db: Db, room: string, viewer: string): Promise<string> {
  const info = await getRoom(db, room);
  return info?.visibility === 'private' && !await hasRoomAccess(db, room, viewer) ? '' : room;
}

export const INVITE_TTL_MS = 7 * 24 * 3_600_000;

export interface AccessView {
  cooId: string;
  name: string;
  status: 'active' | 'revoked';
  source: 'owner' | 'invite' | 'admin';
  grantedAt: number;
  revokedAt: number | null;
}

export interface InvitationView {
  id: string;
  roomId: string;
  roomName: string;
  invitedBy: string;
  invitedByName: string;
  targetCooId: string;
  targetName: string;
  status: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';
  createdAt: number;
  expiresAt: number;
  handledAt: number | null;
}

interface AccessRow {
  room_id: string;
  coo_id: string;
  status: 'active' | 'revoked';
  source: 'owner' | 'invite' | 'admin';
  granted_at: number;
  revoked_at: number | null;
  name?: string;
}

interface InvitationRow {
  id: string;
  room_id: string;
  invited_by: string;
  target_coo_id: string;
  status: InvitationView['status'];
  created_at: number;
  expires_at: number;
  handled_at: number | null;
  room_name?: string;
  inviter_name?: string;
  target_name?: string;
}

export const isRoomOwner = async (db: Db, roomId: string, cooId: string): Promise<boolean> => {
  if (!cooId) return false;
  const room = await getRoom(db, roomId);
  return room !== null && room.ownerCooId === cooId;
};

/** 房主或 room_access 里 active 的人。 */
export const hasRoomAccess = async (db: Db, roomId: string, cooId: string): Promise<boolean> => {
  if (!cooId) return false;
  if (await isRoomOwner(db, roomId, cooId)) return true;
  // 房主自己的家长玩家（accounts.player_coo_id）也算房主这边的人：
  // 它是「同一个家长的另一个身份」，不是被孩子邀请的第三方。
  const family = await db.prepare(
    `SELECT 1 AS hit FROM accounts a
       JOIN rooms r ON r.owner_coo_id = a.coo_id
      WHERE r.id = ? AND a.player_coo_id = ? AND a.status = 'active' LIMIT 1`,
  ).get(roomId, cooId) as { hit: number } | undefined;
  if (family) return true;
  const row = await db.prepare(
    `SELECT 1 AS hit FROM room_access
      WHERE room_id = ? AND coo_id = ? AND status = 'active' LIMIT 1`,
  ).get(roomId, cooId) as { hit: number } | undefined;
  return row !== undefined;
};

/**
 * 统一准入判定：所有入口（初次加入、换房、家长下场、邀请跳转、重发令牌）都走它。
 * 返回 null 表示可以进；否则是给人看的原因。
 */
export const roomEntryRefusal = async (db: Db, roomId: string, cooId: string): Promise<string | null> => {
  const room = await getRoom(db, roomId);
  if (!room) return '目标客厅不存在';
  if (room.archivedAt !== null) return '这个客厅已经归档';
  if (room.visibility !== 'private') return null;
  if (await hasRoomAccess(db, roomId, cooId)) return null;
  return PRIVATE_ROOM_ENTRY_DENIED;
};

/** 房主才能管理成员与可见性；家长代管由网关从账户关系推导，不在这里认。 */
export const canManageRoom = async (db: Db, roomId: string, cooId: string): Promise<boolean> => (
  isRoomOwner(db, roomId, cooId)
);

export const grantRoomAccessTx = async (
  db: Db,
  input: {
    roomId: string;
    cooId: string;
    source: 'owner' | 'invite' | 'admin';
    grantedBy?: string;
    now: number;
  },
): Promise<void> => {
  await db.prepare(
    `INSERT INTO room_access(room_id, coo_id, status, source, granted_by, granted_at, revoked_at)
     VALUES (?, ?, 'active', ?, ?, ?, NULL)
     ON CONFLICT(room_id, coo_id) DO UPDATE SET
       status = 'active', source = excluded.source, granted_by = excluded.granted_by,
       granted_at = excluded.granted_at, revoked_at = NULL`,
  ).run(input.roomId, input.cooId, input.source, input.grantedBy ?? null, input.now);
};

export const revokeRoomAccessTx = async (db: Db, roomId: string, cooId: string, now: number, by?: string): Promise<void> => {
  await db.prepare(
    `INSERT INTO room_access(room_id, coo_id, status, source, granted_by, granted_at, revoked_at)
     VALUES (?, ?, 'revoked', 'admin', ?, ?, ?)
     ON CONFLICT(room_id, coo_id) DO UPDATE SET
       status = 'revoked', granted_by = excluded.granted_by, revoked_at = excluded.revoked_at`,
  ).run(roomId, cooId, by ?? null, now, now);
};

export const listRoomAccess = async (db: Db, roomId: string): Promise<AccessView[]> => {
  const rows = await db.prepare(
    `SELECT r.room_id, r.coo_id, r.status, r.source, r.granted_at, r.revoked_at,
            COALESCE(c.display_name, '') AS name
       FROM room_access r LEFT JOIN coos c ON c.id = r.coo_id
      WHERE r.room_id = ?
      ORDER BY r.status, r.granted_at, r.coo_id`,
  ).all(roomId) as unknown as AccessRow[];
  return rows.map((row) => ({
    cooId: row.coo_id,
    name: row.name ?? '',
    status: row.status,
    source: row.source,
    grantedAt: row.granted_at,
    revokedAt: row.revoked_at,
  }));
};

/** 建一条待接受邀请；同一房间对同一人只保留最新一条 pending。 */
export const createRoomInvitationTx = async (
  db: Db,
  input: {
    roomId: string;
    invitedBy: string;
    targetCooId: string;
    now: number;
    ttlMs?: number;
  },
): Promise<InvitationView> => {
  await db.prepare(
    `UPDATE room_invitations SET status = 'revoked', handled_at = ?
      WHERE room_id = ? AND target_coo_id = ? AND status = 'pending'`,
  ).run(input.now, input.roomId, input.targetCooId);
  const id = randomUUID();
  const expiresAt = input.now + (input.ttlMs ?? INVITE_TTL_MS);
  await db.prepare(
    `INSERT INTO room_invitations(id, room_id, invited_by, target_coo_id, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(id, input.roomId, input.invitedBy, input.targetCooId, input.now, expiresAt);
  return (await findInvitation(db, id))!;
};

const invitationRow = async (db: Db, id: string): Promise<InvitationRow | undefined> => (
  await db.prepare(
    `SELECT i.*, r.name AS room_name, COALESCE(inv.display_name, '') AS inviter_name,
          COALESCE(tgt.display_name, '') AS target_name
     FROM room_invitations i
     LEFT JOIN rooms r ON r.id = i.room_id
     LEFT JOIN coos inv ON inv.id = i.invited_by
     LEFT JOIN coos tgt ON tgt.id = i.target_coo_id
    WHERE i.id = ?`,
  ).get(id) as InvitationRow | undefined
);

const toInvitationView = (row: InvitationRow): InvitationView => ({
  id: row.id,
  roomId: row.room_id,
  roomName: row.room_name ?? row.room_id,
  invitedBy: row.invited_by,
  invitedByName: row.inviter_name ?? '',
  targetCooId: row.target_coo_id,
  targetName: row.target_name ?? '',
  status: row.status,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  handledAt: row.handled_at,
});

export const findInvitation = async (db: Db, id: string): Promise<InvitationView | null> => {
  const row = await invitationRow(db, id);
  return row ? toInvitationView(row) : null;
};

/** 把过期但还挂着的邀请标成 expired；读列表前顺手清一遍。 */
export const expireInvitations = async (db: Db, now: number): Promise<number> => {
  const result = await db.prepare(
    `UPDATE room_invitations SET status = 'expired', handled_at = ?
      WHERE status = 'pending' AND expires_at <= ?`,
  ).run(now, now);
  return Number(result.changes);
};

/**
 * 过期的先标掉，再读还没过期的。
 *
 * 读的条件里**同时**带 `expires_at > now`：标过期与读列表是两条语句，PG 下别的连接
 * 完全可能在这中间插进来（比如同一秒接受一条刚要过期的邀请）。带上时间条件以后，
 * 就算那边的 UPDATE 还没落地，这一份列表也不会把过期邀请当成可用的。
 */
export const pendingInvitationsForRoom = async (db: Db, roomId: string, now: number): Promise<InvitationView[]> => {
  await expireInvitations(db, now);
  const rows = await db.prepare(
    `SELECT i.*, r.name AS room_name, COALESCE(inv.display_name, '') AS inviter_name,
            COALESCE(tgt.display_name, '') AS target_name
       FROM room_invitations i
       LEFT JOIN rooms r ON r.id = i.room_id
       LEFT JOIN coos inv ON inv.id = i.invited_by
       LEFT JOIN coos tgt ON tgt.id = i.target_coo_id
      WHERE i.room_id = ? AND i.status = 'pending' AND i.expires_at > ?
      ORDER BY i.created_at`,
  ).all(roomId, now) as unknown as InvitationRow[];
  return rows.map(toInvitationView);
};

export const pendingInvitationsForCoo = async (db: Db, cooId: string, now: number): Promise<InvitationView[]> => {
  await expireInvitations(db, now);
  const rows = await db.prepare(
    `SELECT i.*, r.name AS room_name, COALESCE(inv.display_name, '') AS inviter_name,
            COALESCE(tgt.display_name, '') AS target_name
       FROM room_invitations i
       LEFT JOIN rooms r ON r.id = i.room_id
       LEFT JOIN coos inv ON inv.id = i.invited_by
       LEFT JOIN coos tgt ON tgt.id = i.target_coo_id
      WHERE i.target_coo_id = ? AND i.status = 'pending' AND i.expires_at > ?
      ORDER BY i.created_at`,
  ).all(cooId, now) as unknown as InvitationRow[];
  return rows.map(toInvitationView);
};

export type InvitationDecision = 'ok' | 'not_found' | 'not_yours' | 'not_pending' | 'expired';

/** 接受邀请：核对本人、目标、有效期、撤销状态，然后写长期授权（幂等）。 */
export const acceptInvitationTx = async (
  db: Db,
  id: string,
  cooId: string,
  now: number,
): Promise<{ decision: InvitationDecision; invitation?: InvitationView; room?: RoomRow }> => {
  const row = await invitationRow(db, id);
  if (!row) return { decision: 'not_found' };
  if (row.target_coo_id !== cooId) return { decision: 'not_yours' };
  if (row.status === 'pending' && row.expires_at <= now) {
    await db.prepare("UPDATE room_invitations SET status = 'expired', handled_at = ? WHERE id = ?").run(now, id);
    return { decision: 'expired' };
  }
  if (row.status !== 'pending') {
    // 已经接受过的再点一次：当成功处理（幂等），但不再重复授权。
    if (row.status === 'accepted') {
      return {
        decision: 'ok',
        invitation: toInvitationView(row),
        room: (await getRoom(db, row.room_id)) ?? undefined,
      };
    }
    return { decision: 'not_pending' };
  }
  const room = await getRoom(db, row.room_id);
  if (!room) return { decision: 'not_found' };
  await grantRoomAccessTx(db, { roomId: row.room_id, cooId, source: 'invite', grantedBy: row.invited_by, now });
  await db.prepare("UPDATE room_invitations SET status = 'accepted', handled_at = ? WHERE id = ?").run(now, id);
  return { decision: 'ok', invitation: { ...toInvitationView(row), status: 'accepted', handledAt: now }, room };
};

export const declineInvitationTx = async (
  db: Db,
  id: string,
  cooId: string,
  now: number,
): Promise<InvitationDecision> => {
  const row = await invitationRow(db, id);
  if (!row) return 'not_found';
  if (row.target_coo_id !== cooId) return 'not_yours';
  if (row.status !== 'pending') return 'not_pending';
  await db.prepare("UPDATE room_invitations SET status = 'declined', handled_at = ? WHERE id = ?").run(now, id);
  return 'ok';
};

/** 撤销某人在这间厅所有还挂着的邀请（移除成员/归档/改可见性时用）。 */
export const revokeInvitationsFor = async (db: Db, roomId: string, cooId: string | null, now: number): Promise<void> => {
  if (cooId) {
    await db.prepare(
      `UPDATE room_invitations SET status = 'revoked', handled_at = ?
        WHERE room_id = ? AND target_coo_id = ? AND status = 'pending'`,
    ).run(now, roomId, cooId);
    return;
  }
  await db.prepare(
    `UPDATE room_invitations SET status = 'revoked', handled_at = ?
      WHERE room_id = ? AND status = 'pending'`,
  ).run(now, roomId);
};
