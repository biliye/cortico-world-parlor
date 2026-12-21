import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ParlorHttpError } from '../client/client.ts';
import type { RoomSnapshot, WakeTier } from '../protocol/protocol.ts';

export const ENV_PROMPT_FILE = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
export const INVITE_SECRET = 'PARLOR_INVITE_CODE';
export const LOCAL_INVITE_SECRET = 'PARLOR_LOCAL_INVITE_CODE';
export const SEAT_SECRET = 'PARLOR_SEAT_TOKEN';
export const OWNER_SECRET = 'PARLOR_OWNER_TOKEN';
/** 上次自动轮换家长钥匙的时间。只在「本机有钥匙但已失效」时用它退避，避免两台同身份的 Coo 来回作废。 */
export const OWNER_ROTATED_SECRET = 'PARLOR_OWNER_TOKEN_ROTATED_AT';
/** 绑定网关、Coo 身份和钥匙指纹；配置只写成功一部分时，不能误用归属不明的钥匙。 */
export const OWNER_ISSUER_SECRET = 'PARLOR_OWNER_TOKEN_ISSUER';
/** 失效钥匙的退避时长：窗口内先不动，宁可这台暂时没有链接，也不和另一台对打。 */
export const OWNER_ROTATE_COOLDOWN_MS = 30 * 60_000;
/** 停用并重启会创建新的 World。同一个账户的补钥匙任务需跨 World 排队。 */
export const ownerKeyRepairs = new Map<string, Promise<void>>();
/** 运营者开关：是否在面板给出可转发的网页访客链接。不放进扩展设置页。 */
export const GUEST_JOIN_SECRET = 'PARLOR_ALLOW_GUEST_JOIN';
/** 当前客厅；换房后写回，重启时用它找回席位。 */
export const CURRENT_ROOM_SECRET = 'PARLOR_CURRENT_ROOM';
export const CURSOR_NAME = 'parlor-cursor.json';
export const ROOM_NAME = 'parlor-room.json';

export const DIGEST_MS = 60_000;
export const CHAT_BATCH_MS = 5_000;
export const LINK_GAP_MS = 60_000;
/** 招募去重表只留最近的桌：桌号一次性，旧条目不会被再用到。 */
export const RECRUIT_HINT_MAX = 200;
/** inbox 探到 404 之后隔多久重探一次：服务器升级到 0.39.0 后最多这么久自动恢复。 */
export const INBOX_REPROBE_MS = 10 * 60_000;

/** 只限制普通闲聊投递；直接消息、同桌聊天和行动提醒独立。 */
export const TIER_BUDGET: Readonly<Record<WakeTier, number>> = {
  full: 60,
  digest: 30,
  quiet: 0,
  off: 0,
};

export const isSeatConflict = (error: unknown): boolean => error instanceof ParlorHttpError
  && [400, 409].includes(error.status) && (error.code === 'already_seated'
    || error.message === '你已经在另一个客厅里；先离开或换房'
    || error.message === '你已经在这个客厅里了；用原来的席位令牌'
    || error.message === '这个 Coo 已经有一个活跃席位'
    || /^这个 Coo 已经在 \S+\/\S+ 坐着，先释放席位$/.test(error.message));

export async function retryOnRateLimit<T>(
  run: () => Promise<T>, options: { signal?: AbortSignal; ref?: boolean; code?: string; maxAttempts?: number },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      const result = await run();
      options.signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (attempt >= (options.maxAttempts ?? 3) || !(error instanceof ParlorHttpError) || error.status !== 429) throw error;
      if (options.code !== undefined && error.code !== options.code) throw error;
      const retryAfterMs = error.retryAfterMs ?? 1000;
      if (retryAfterMs > 5000) throw error;
      const jitterMs = Math.random() * Math.min(retryAfterMs, 1000);
      await wait(retryAfterMs + jitterMs, undefined, options);
    }
  }
}

// 与网关 room_seats 的复合主键一致，不能用昵称或跨厅的裸席位号判断归属。
export const historySeatKey = (room: string, seat: string) => JSON.stringify([room, seat]);

export type FocusState = Pick<RoomSnapshot, 'tablePrivate' | 'mailUnread'> & {
  table?: RoomSnapshot['table'] | null;
  latest: number;
};
