import type { IncomingMessage } from 'node:http';
import { GLOBAL_HEADER } from '../../protocol/identity-protocol.ts';
import { bearer, headerValue, HttpError } from '../http/http.ts';
import { isRoomOwner, roomEntryRefusal } from '../db/room-access-db.ts';
import { cookieOf } from '../server-support.ts';
import type { WorldServerContext } from '../world-server.ts';

/** 统一准入：初次加入、换房、家长下场、邀请跳转、重发令牌都先过这里。 */
export async function assertRoomEntry(this: WorldServerContext, roomId: string, cooId: string): Promise<void> {
  const refusal = await roomEntryRefusal(this.db, roomId, cooId);
  if (refusal) throw new HttpError(403, refusal);
}

/** 房主管理权限：房主本人（身份凭证或有效席位令牌）或该房主的家长管理会话。 */
export async function roomManager(this: WorldServerContext, req: IncomingMessage, roomId: string): Promise<string> {
  const cookie = cookieOf(req, 'parlor_parent');
  if (cookie) {
    const session = await this.coo.verifySession(cookie);
    if (session && await isRoomOwner(this.db, roomId, session.account.cooId)) {
      if (req.method === 'POST') this.requireWebPost(req);
      return session.account.cooId;
    }
    if (session && !bearer(req) && !headerValue(req, 'x-parlor-coo') && !headerValue(req, GLOBAL_HEADER)) {
      throw new HttpError(403, '只有房主的家长能管理这个客厅');
    }
  }
  const cooId = await this.cooOrSeat(req);
  if (cooId && await isRoomOwner(this.db, roomId, cooId)) return cooId;
  throw new HttpError(403, '只有房主（或房主的家长会话）能管理这个客厅');
}
