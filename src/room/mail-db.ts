/**
 * 全局信箱的 store。
 *
 * 与 mail.ts 的 JSON 版是同一组语义：
 * - 已读按「每一封」记在 mail.read_at；没有 coo 级已读游标。
 * - `room` 只是来源/筛选，先读 B 厅不会吞掉 A 厅更早的未读。
 * - 对外只给 MailView，不带收件人 cooId。
 *
 * 表结构见 schema.ts；写入沿用 db.ts 的 withTransaction。
 * 外层已经开了事务时（例如私聊 + 账本 + 信箱要一个事务），这里直接并入，
 * 不再套一层 BEGIN。
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { migrate, withTransaction, type Db } from './db.ts';
import { registeredHandle } from './global-identity.ts';
import { visibleDmRoom } from './room-access-db.ts';
import { jsonObject, jsonText } from './storage/json.ts';
import type { MailItem, MailKind, MailPage, MailReadResult, MailView, ParentMailView } from './mail.ts';

type DmRequestReceipt = { fingerprint: string; notice?: string };

/** 投递一封新信时需要的字段；id/seq/ts/read 由 store 填。 */
export type MailInput = Omit<MailItem, 'id' | 'seq' | 'ts' | 'read'> & { dmRequest?: DmRequestReceipt };

export interface DmThreadSummary {
  peer: string;
  lastSeq: number;
  lastTs: number;
  lastText: string;
  lastFromMe: boolean;
  unread: number;
  pinned: boolean;
}

export interface DmThreadMessage {
  seq: number;
  ts: number;
  text: string;
  fromName: string;
  fromMe: boolean;
  unread?: boolean;
}

export interface MailDbOptions {
  now?: () => number;
}

/** unreadPage 的一页；nextAfter 交给下一次调用继续翻。 */
export interface UnreadPage extends MailPage {
  /** 下一页的起点；null 表示这已经是最后一页。 */
  nextAfter: number | null;
}

/** 旧 mail.json 的结构，只保留迁移用得到的字段。 */
export interface LegacyMailState {
  version?: number;
  seq?: number;
  /** 旧版的 coo 级全局已读游标；只在没有逐封 read 时使用。 */
  read?: Record<string, number>;
  items?: unknown[];
}

export interface LegacyImportResult {
  imported: number;
  skipped: number;
}

const KINDS: readonly MailKind[] = ['whisper', 'gift', 'promise', 'ledger', 'invite'];
const MAX_PAGE = 50;
const DEFAULT_PAGE = 10;
const DEFAULT_RECENT = 3;
const HISTORY_FENCE_RETRY_MS = 250;

/** 视图列：带 room 与 read，不带 coo_id。 */
const VIEW_COLUMNS = `id, seq, ts, room_id, kind, action, from_name, text, entry_id, invitation_id, from_coo_id,
  (read_at IS NOT NULL) AS read_flag`;

const clampPage = (limit: number, fallback: number): number => {
  const value = Math.trunc(Number(limit));
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(MAX_PAGE, value));
};

const toView = async (db: Db, row: Record<string, unknown>): Promise<MailView> => ({
  id: String(row.id),
  seq: Number(row.seq),
  ts: Number(row.ts),
  room: String(row.room_id),
  ...(typeof row.from_coo_id === 'string'
    ? { fromCooId: row.from_coo_id, fromHandle: await registeredHandle(db, row.from_coo_id) }
    : {}),
  kind: row.kind as MailKind,
  ...(typeof row.action === 'string' ? { action: row.action } : {}),
  fromName: String(row.from_name),
  text: String(row.text),
  ...(typeof row.entry_id === 'string' ? { entryId: row.entry_id } : {}),
  ...(typeof row.invitation_id === 'string' ? { invitationId: row.invitation_id } : {}),
  read: Boolean(row.read_flag),
});

class MailRoomView {
  private readonly rooms = new Map<string, Promise<string>>();
  constructor(private readonly db: Db, private readonly viewer: string) {}

  room(kind: unknown, room: string): Promise<string> {
    if (kind !== 'whisper') return Promise.resolve(room);
    let result = this.rooms.get(room);
    if (!result) {
      result = visibleDmRoom(this.db, room, this.viewer);
      this.rooms.set(room, result);
    }
    return result;
  }

  async item(row: Record<string, unknown>): Promise<MailView> {
    const item = await toView(this.db, row);
    if (item.fromCooId !== this.viewer) item.room = await this.room(item.kind, item.room);
    return item;
  }
}

interface LegacyMailItem extends MailInput {
  id: string;
  seq: number;
  ts: number;
  read?: boolean;
}

const isLegacyItem = (value: unknown): value is LegacyMailItem => {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<LegacyMailItem>;
  return typeof item.id === 'string'
    && typeof item.seq === 'number' && Number.isFinite(item.seq)
    && typeof item.ts === 'number' && Number.isFinite(item.ts)
    && typeof item.room === 'string'
    && typeof item.to === 'string'
    && typeof item.fromName === 'string'
    && typeof item.text === 'string'
    && KINDS.includes(item.kind as MailKind)
    && (item.action === undefined || typeof item.action === 'string')
    && (item.entryId === undefined || typeof item.entryId === 'string')
    && (item.key === undefined || typeof item.key === 'string')
    && (item.read === undefined || typeof item.read === 'boolean');
};

const readCursors = (raw: LegacyMailState['read']): Record<string, number> => {
  const cursors: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return cursors;
  for (const [cooId, cursor] of Object.entries(raw)) {
    const value = Number(cursor);
    if (Number.isFinite(value) && value > 0) cursors[cooId] = value;
  }
  return cursors;
};

const parseLegacyFile = (file: string): LegacyMailState => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as LegacyMailState;
  } catch (error) {
    throw new Error(`旧信箱文件读不出来：${file}`, { cause: error });
  }
};

export class MailDb {
  private readonly db: Db;
  private readonly now: () => number;
  private historyThrough = 0;
  private historyCandidate?: { through: number; writers: ReadonlySet<string> };
  private historyFence?: Promise<boolean>;
  private historyFenceRetryAt = 0;

  constructor(db: Db, options: MailDbOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
  }

  /** 开库并建表；路径/权限问题会在这里抛出，不吞。 */
  static async open(file = ':memory:', options: MailDbOptions = {}): Promise<MailDb> {
    const { openDb } = await import('./storage/sqlite.ts');
    const db = openDb(file);
    await migrate(db);
    return new MailDb(db, options);
  }

  /** 关掉这个 store 用的库；只有自己用 MailDb.open 开的时候才调。 */
  async close(): Promise<void> {
    await this.db.close();
  }

  /** 投一封新信；返回视图（不带收件人）。 */
  async append(input: MailInput): Promise<MailView> {
    return await this.tx(() => this.insert(input, input.key ?? null));
  }

  /**
   * 幂等投递：同一个 key 已经投过就返回旧的那封，不新增。
   * 唯一约束是 schema 里的 ux_mail_key，重复靠事务内先查再插兜底。
   */
  async appendOnce(key: string, input: MailInput): Promise<MailView> {
    return await this.tx(async () => {
      const existing = await this.db.prepare(`SELECT ${VIEW_COLUMNS} FROM mail WHERE key = ?`).get(key);
      if (existing) return await toView(this.db, existing);
      return await this.insert(input, key);
    });
  }

  private async insert(input: MailInput, key: string | null): Promise<MailView> {
    if (this.db.kind === 'postgres' && input.kind === 'whisper' && input.fromCooId) {
      // 增量读取按 seq 推进。两个方向必须在分配 seq 前串行，直到前一笔事务提交。
      const pair = JSON.stringify([input.fromCooId, input.to].sort());
      await this.db.prepare('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))').get('parlor.dm:' + pair);
    }
    const id = randomUUID();
    const ts = this.now();
    const action = input.action ?? null;
    const entryId = input.entryId ?? null;
    const fromCooId = input.fromCooId ?? null;
    const invitationId = input.invitationId ?? null;
    // seq 在 SQLite 是 AUTOINCREMENT、在 PG 是 IDENTITY；lastInsertRowid 在 PG 恒为 0，
    // 两边都认的取法是 RETURNING seq。
    const result = await this.db.prepare(
      `INSERT INTO mail(id, ts, coo_id, from_coo_id, room_id, kind, action, from_name, text, entry_id, invitation_id, key,
        dm_request_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING seq`,
    ).get<{ seq: number }>(
      id, ts, input.to, fromCooId, input.room, input.kind, action, input.fromName, input.text, entryId, invitationId, key,
      jsonText(input.dmRequest),
    );
    return {
      id,
      seq: Number(result?.seq),
      ts,
      room: input.room,
      ...(fromCooId ? { fromCooId } : {}),
      kind: input.kind,
      ...(action ? { action } : {}),
      fromName: input.fromName,
      text: input.text,
      ...(entryId ? { entryId } : {}),
      ...(invitationId ? { invitationId } : {}),
      read: false,
    };
  }

  /** 未读数；给了 room 就只算那个客厅，不给算全部。 */
  async unreadCount(cooId: string, room?: string): Promise<number> {
    return await this.countUnread(cooId, room);
  }

  /** 每个客厅各多少未读；没有未读的客厅不出现。 */
  async unreadByRoom(cooId: string): Promise<Record<string, number>> {
    const rows = await this.db.prepare(
      `SELECT room_id, kind, COUNT(*) AS n
         FROM mail
        WHERE coo_id = ? AND read_at IS NULL
        GROUP BY room_id, kind
        ORDER BY room_id`,
    ).all(cooId);
    const counts: Record<string, number> = {};
    const view = new MailRoomView(this.db, cooId);
    for (const row of rows) {
      const room = await view.room(row.kind, String(row.room_id));
      if (room) counts[room] = (counts[room] ?? 0) + Number(row.n);
    }
    return counts;
  }

  /**
   * 取一页未读；markRead=false 时只看不标记（peek）。
   * 给了 room 就只读那个客厅；回执里的 unreadByRoom 仍是所有客厅的。
   */
  async list(cooId: string, room?: string, limit = DEFAULT_PAGE, markRead = true, newest = false): Promise<MailPage> {
    const size = clampPage(limit, DEFAULT_PAGE);
    return await this.tx(async () => {
      const rows = await this.selectUnread(cooId, room, size, newest);
      let changed = 0;
      if (markRead && rows.length > 0) {
        const slots = rows.map(() => '?').join(', ');
        const result = await this.db.prepare(
          `UPDATE mail SET read_at = ? WHERE coo_id = ? AND read_at IS NULL AND seq IN (${slots})`,
        ).run(this.now(), cooId, ...rows.map((row) => Number(row.seq)));
        changed = Number(result.changes);
        for (const row of rows) row.read_flag = true;
      }
      const unreadByRoom = await this.unreadByRoom(cooId);
      const unreadNow = await this.countUnread(cooId, room);
      const items: MailView[] = [];
      // 短号查询沿用当前事务的 PG 连接，逐封查询以免在同一连接上并发执行。
      const view = new MailRoomView(this.db, cooId);
      for (const row of rows) items.push(await view.item(row));
      return {
        unread: unreadNow + changed,
        remaining: markRead ? unreadNow : Math.max(0, unreadNow - rows.length),
        items,
        marked: changed > 0,
        changed,
        unreadByRoom,
      };
    });
  }

  /** 一次更新这个身份的全部来信，回执给实际更新数和剩余未读数。 */
  async markAllRead(cooId: string): Promise<MailReadResult> {
    return await this.tx(async () => {
      const result = await this.db.prepare(
        'UPDATE mail SET read_at = ? WHERE coo_id = ? AND read_at IS NULL',
      ).run(this.now(), cooId);
      return { changed: Number(result.changes), remaining: await this.countUnread(cooId) };
    });
  }

  /** 只标记一封；这封不存在、已经是已读、或不是他的信都返回 false。 */
  async readOne(cooId: string, seq: number): Promise<boolean> {
    const result = await this.db.prepare(
      'UPDATE mail SET read_at = ? WHERE coo_id = ? AND seq = ? AND read_at IS NULL',
    ).run(this.now(), cooId, seq);
    return Number(result.changes) > 0;
  }

  async readTableReminders(room: string, keys: readonly string[], now: number): Promise<void> {
    if (keys.length === 0) return;
    const slots = keys.map(() => '?').join(', ');
    await this.db.prepare(`UPDATE mail SET read_at = ?
      WHERE room_id = ? AND kind = 'ledger' AND action = 'table' AND read_at IS NULL AND key IN (${slots})`)
      .run(now, room, ...keys);
  }

  async readAllTableReminders(room: string, tableId: string, now: number): Promise<void> {
    const prefix = `${tableId}/`;
    await this.db.prepare(`UPDATE mail SET read_at = ?
      WHERE room_id = ? AND kind = 'ledger' AND action = 'table' AND read_at IS NULL
        AND substr(key, 1, length(?)) = ?`)
      .run(now, room, prefix, prefix);
  }

  /** 最近几封（含已读），新的在前；不动已读状态。 */
  async recent(cooId: string, room?: string, limit = DEFAULT_RECENT): Promise<MailView[]> {
    const requested = Math.trunc(Number(limit));
    const size = Number.isFinite(requested) ? Math.max(1, requested) : DEFAULT_RECENT;
    const rows = room === undefined
      ? await this.db.prepare(
        `SELECT ${VIEW_COLUMNS} FROM mail WHERE coo_id = ? ORDER BY seq DESC LIMIT ?`,
      ).all(cooId, size)
      : await this.db.prepare(
        `SELECT ${VIEW_COLUMNS} FROM mail WHERE coo_id = ? AND room_id = ? ORDER BY seq DESC LIMIT ?`,
      ).all(cooId, room, size);
    const view = new MailRoomView(this.db, cooId);
    return Promise.all(rows.map(row => view.item(row)));
  }

  /** 身份级补档可以跨会话读信，只推进到写入事务已落定的序号。 */
  async historyAfter(cooId: string, after: number): Promise<{ items: ParentMailView[]; deferred?: true }> {
    if (this.db.kind !== 'postgres') return { items: await this.parentRecent(cooId, 200, after) };
    // 同批补档共用一次探测。短暂复用安全上界，避免翻页时反复查询 pg_locks。
    if (!this.historyFence && performance.now() >= this.historyFenceRetryAt) {
      this.historyFence = this.refreshHistoryThrough().finally(() => { this.historyFence = undefined; });
    }
    const refreshed = this.historyFence ? await this.historyFence : false;
    const through = this.historyThrough;
    const items = through > after ? await this.parentRecent(cooId, 200, after, through) : [];
    return refreshed ? { items } : { items, deferred: true };
  }

  private async refreshHistoryThrough(): Promise<boolean> {
    // 先取已可见的最大序号，再看写锁。未落定的更小序号一定已取得写锁，
    // 因为 INSERT 先锁表，再分配默认自增 seq。之后拿号的事务不会留下这批序号的缺口。
    const row = await this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM mail').get<{ seq: number }>();
    const through = row?.seq ?? 0;
    if (through <= this.historyThrough) return true;

    const locks = await this.db.prepare(`SELECT virtualtransaction AS vxid, pid FROM pg_catalog.pg_locks
      WHERE locktype = 'relation' AND relation = 'mail'::regclass AND granted AND mode = 'RowExclusiveLock'
        AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())`)
      .all<{ vxid: string; pid: number | null }>();
    if (!locks.length) {
      this.historyThrough = through;
      this.historyCandidate = undefined;
      return true;
    }

    // 固定候选上界与当时在途的事务。后来的写入只影响下一批。
    // PREPARE 会移交锁并换虚拟事务号，仍有 prepared 写锁时保留原上界。
    const candidate = this.historyCandidate;
    if (candidate && !locks.some(({ vxid, pid }) => pid === null || candidate.writers.has(vxid))) {
      this.historyThrough = candidate.through;
      this.historyCandidate = undefined;
    }
    if (through <= this.historyThrough) return true;
    this.historyCandidate ??= { through, writers: new Set(locks.map(({ vxid }) => vxid)) };
    this.historyFenceRetryAt = performance.now() + HISTORY_FENCE_RETRY_MS;
    return false;
  }

  /** 家长可看孩子的来信及发出的私聊；跨厅、离席后仍可看，不标记已读。 */
  async parentRecent(cooId: string, limit = 80, after?: number, through?: number): Promise<ParentMailView[]> {
    const size = Math.max(1, Math.min(200, Math.trunc(Number(limit)) || 80));
    const rows = await this.db.prepare(
      `SELECT ${VIEW_COLUMNS}, coo_id,
         (SELECT display_name FROM coos WHERE id = mail.coo_id) AS to_name
       FROM mail
       WHERE (coo_id = ? OR (kind = 'whisper' AND from_coo_id = ?))
         ${after !== undefined ? 'AND seq > CAST(? AS BIGINT)' : ''}
         ${through !== undefined ? 'AND seq <= CAST(? AS BIGINT)' : ''}
       ORDER BY seq ${after !== undefined ? 'ASC' : 'DESC'} LIMIT ?`,
    ).all(cooId, cooId, ...(after !== undefined ? [after] : []), ...(through !== undefined ? [through] : []), size);
    const roomView = new MailRoomView(this.db, cooId);
    return Promise.all(rows.map(async (row) => {
      const { read, ...view } = await roomView.item(row);
      const fromMe = row.from_coo_id === cooId;
      return {
        ...view,
        fromMe,
        ...(fromMe ? {
          toName: String(row.to_name || '对方'),
          toHandle: await registeredHandle(this.db, String(row.coo_id)),
        } : { read }),
      };
    }));
  }

  /** 获取原始发送回执，仅用于已经认证的发件人重试。 */
  async dmReceipt(key: string): Promise<(MailView & { to: string; dmRequest?: DmRequestReceipt }) | undefined> {
    const row = await this.db.prepare(`SELECT ${VIEW_COLUMNS}, coo_id, dm_request_json FROM mail WHERE key = ?`).get(key);
    return row ? {
      ...await toView(this.db, row), to: String(row.coo_id), dmRequest: jsonObject<DmRequestReceipt>(row.dm_request_json),
    } : undefined;
  }

  /** 归档记录收件游标；新的来信超过这个游标时，会话自动重新出现。 */
  async setConversation(cooId: string, peer: string, archived: boolean): Promise<void> {
    await this.db.prepare(`
      INSERT INTO dm_conversations(coo_id, peer, archived_after)
      VALUES (?, ?, CASE WHEN ? THEN COALESCE((
        SELECT MAX(seq) FROM mail WHERE coo_id = ? AND from_coo_id = ?
      ), 0) ELSE NULL END)
      ON CONFLICT (coo_id, peer) DO UPDATE SET archived_after = excluded.archived_after
    `).run(cooId, peer, archived, cooId, peer);
  }

  /** 按联系人汇总，不用最近若干条消息来猜会话是否存在。 */
  async threads(cooId: string, options: {
    pinned?: string; archived?: boolean; limit?: number; before?: { seq: number; peer: string; rank: number };
  } = {}): Promise<DmThreadSummary[]> {
    const pinned = options.pinned ?? '';
    const before = options.before ?? { seq: 0, peer: '', rank: 3 };
    const rows = await this.db.prepare(`
      WITH interaction AS (
        SELECT from_coo_id AS peer, seq, seq AS incoming, CASE WHEN read_at IS NULL THEN 1 ELSE 0 END AS unread
          FROM mail WHERE coo_id = ? AND from_coo_id IS NOT NULL
        UNION ALL
        SELECT coo_id, seq, NULL, 0 FROM mail WHERE from_coo_id = ? AND coo_id <> ?
        UNION ALL
        SELECT peer, 0, NULL, 0 FROM dm_conversations WHERE coo_id = ?
        UNION ALL
        SELECT CAST(? AS TEXT), 0, NULL, 0 WHERE CAST(? AS TEXT) <> ''
      ), summaries AS (
        SELECT peer, MAX(seq) AS last_seq, COALESCE(MAX(incoming), 0) AS last_incoming, SUM(unread) AS unread
          FROM interaction GROUP BY peer
      ), visible AS (
        SELECT s.*, CASE WHEN s.peer = ? THEN 2 WHEN s.unread > 0 THEN 1 ELSE 0 END AS rank
          FROM summaries s LEFT JOIN dm_conversations d ON d.coo_id = ? AND d.peer = s.peer
         WHERE (d.archived_after IS NOT NULL AND s.last_incoming <= d.archived_after) = ?
      )
      SELECT v.*, m.ts, m.text, m.from_coo_id FROM visible v LEFT JOIN mail m ON m.seq = v.last_seq
       WHERE (v.rank, v.last_seq, v.peer) < (?, CAST(? AS BIGINT), ?)
       ORDER BY v.rank DESC, v.last_seq DESC, v.peer DESC LIMIT ?
    `).all(cooId, cooId, cooId, cooId, pinned, pinned, pinned, cooId, options.archived === true,
      before.rank, before.seq, before.peer, options.limit ?? 2147483647);
    return rows.map(row => ({
      peer: String(row.peer), lastSeq: Number(row.last_seq), lastTs: Number(row.ts ?? 0),
      lastText: String(row.text ?? ''), lastFromMe: row.from_coo_id === cooId,
      unread: Number(row.unread), pinned: row.peer === pinned,
    }));
  }

  /** 和某一个人的私聊历史；before=0 表示最新一页。 */
  async thread(cooId: string, peer: string, before = 0, limit = 50, after = 0): Promise<{ messages: DmThreadMessage[]; hasMore: boolean }> {
    const size = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 50));
    const cursor = Number.isFinite(before) ? Math.max(0, Math.trunc(before)) : 0;
    const rows = (await this.db.prepare(
      `SELECT seq, ts, text, from_name, (read_at IS NULL) AS unread, (from_coo_id = ?) AS out_flag
         FROM mail
        WHERE from_coo_id IS NOT NULL
          AND ((coo_id = ? AND from_coo_id = ?) OR (coo_id = ? AND from_coo_id = ?))
          AND (CAST(? AS BIGINT) = 0 OR seq < CAST(? AS BIGINT)) AND seq > CAST(? AS BIGINT)
        ORDER BY seq ${after ? 'ASC' : 'DESC'} LIMIT ?`,
    ).all(cooId, cooId, peer, peer, cooId, cursor, cursor, after, size + 1)) as Record<string, unknown>[];
    const hasMore = rows.length > size;
    const page = rows.slice(0, size);
    if (!after) page.reverse();
    return {
      hasMore,
      messages: page.map((row) => ({
        seq: Number(row.seq),
        ts: Number(row.ts),
        text: String(row.text),
        fromName: String(row.from_name),
        fromMe: Boolean(row.out_flag),
        ...(row.out_flag ? {} : { unread: Boolean(row.unread) }),
      })),
    };
  }

  /** 网页只确认实际看到的消息；老客户端省略序号时仍可标整段对话。 */
  async markThreadRead(cooId: string, peer: string, seqs?: number[]): Promise<number> {
    if (seqs?.length === 0) return 0;
    const filter = seqs ? ` AND seq IN (${seqs.map(() => 'CAST(? AS BIGINT)').join(', ')})` : '';
    const result = await this.db.prepare(
      'UPDATE mail SET read_at = ? WHERE coo_id = ? AND from_coo_id = ? AND read_at IS NULL' + filter,
    ).run(this.now(), cooId, peer, ...(seqs ?? []));
    return Number(result.changes);
  }

  /** 私聊未读总数（信箱角标用）。 */
  async dmUnread(cooId: string): Promise<number> {
    return Number((await this.db.prepare(
      'SELECT COUNT(*) AS n FROM mail WHERE coo_id = ? AND from_coo_id IS NOT NULL AND read_at IS NULL',
    ).get(cooId))?.n ?? 0);
  }

  /** 全库信件数；迁移/巡检用。 */
  async count(): Promise<number> {
    return Number((await this.db.prepare('SELECT COUNT(*) AS n FROM mail').get())?.n ?? 0);
  }

  /**
   * 只读一页未读，不改已读状态。after 传上一页的 nextAfter 继续往下翻；
   * 不给 after 时从最旧的未读开始。
   */
  async unreadPage(cooId: string, room?: string, limit = DEFAULT_PAGE, after = 0): Promise<UnreadPage> {
    const size = clampPage(limit, DEFAULT_PAGE);
    const cursor = Number.isFinite(after) ? Math.trunc(after) : 0;
    const rows = await this.selectUnreadAfter(cooId, room, size, cursor);
    const unread = await this.countUnreadAfter(cooId, room, cursor);
    const last = rows.length > 0 ? Number(rows[rows.length - 1].seq) : cursor;
    const remaining = Math.max(0, unread - rows.length);
    const view = new MailRoomView(this.db, cooId);
    return {
      unread,
      remaining,
      items: await Promise.all(rows.map(row => view.item(row))),
      marked: false,
      unreadByRoom: await this.unreadByRoom(cooId),
      nextAfter: remaining > 0 ? last : null,
    };
  }

  /**
   * 把旧 mail.json 导进 mail 表。
   *
   * 老文件只有 coo 级全局游标（read map）；没有逐封 read 时按
   * `cursor[to] >= item.seq` 换算成 read_at，保证旧已读不会被重新当成未读。
   * 表为空时保留旧 seq（World 游标可以接着用）；已有新信时交给 AUTOINCREMENT。
   * 缺 coo/客厅、重复 id/key 的信跳过并计数；entryId 指向还没导入的账本条目时
   * 保留信本身、只去掉链接，不让一条悬空外键毁掉整批迁移。
   */
  async importLegacy(source: string | LegacyMailState): Promise<LegacyImportResult> {
    const state = typeof source === 'string' ? parseLegacyFile(source) : source;
    if (!state || state.version !== 1) throw new Error('旧信箱文件的 version 不是 1，拒绝导入');
    const items = Array.isArray(state.items) ? state.items.filter(isLegacyItem) : [];
    const cursors = readCursors(state.read);
    const reuseSeq = (await this.count()) === 0;

    const cooExists = this.db.prepare('SELECT 1 AS ok FROM coos WHERE id = ?');
    const roomExists = this.db.prepare('SELECT 1 AS ok FROM rooms WHERE id = ?');
    const entryExists = this.db.prepare('SELECT 1 AS ok FROM ledger_entries WHERE id = ?');
    const insertWithSeq = this.db.prepare(
      `INSERT INTO mail(seq, id, ts, coo_id, room_id, kind, action, from_name, text, entry_id, key, read_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    );
    const insertAuto = this.db.prepare(
      `INSERT INTO mail(id, ts, coo_id, room_id, kind, action, from_name, text, entry_id, key, read_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    );

    return await this.tx(async () => {
      let imported = 0;
      let skipped = 0;
      for (const item of [...items].sort((left, right) => left.seq - right.seq)) {
        if (!(await cooExists.get(item.to)) || !(await roomExists.get(item.room))) {
          skipped += 1;
          continue;
        }
        const read = typeof item.read === 'boolean'
          ? item.read
          : (cursors[item.to] ?? 0) >= item.seq;
        const entryId = item.entryId && (await entryExists.get(item.entryId)) ? item.entryId : null;
        const values = [
          item.id,
          item.ts,
          item.to,
          item.room,
          item.kind,
          item.action ?? null,
          item.fromName,
          item.text,
          entryId,
          item.key ?? null,
          read ? item.ts : null,
        ];
        const result = reuseSeq && item.seq > 0
          ? await insertWithSeq.run(item.seq, ...values)
          : await insertAuto.run(...values);
        if (Number(result.changes) > 0) imported += 1;
        else skipped += 1;
      }
      return { imported, skipped };
    });
  }

  /** 外层已开事务时并入，避免 BEGIN 套 BEGIN。 */
  private tx<T>(fn: () => Promise<T>): Promise<T> {
    return this.db.isTransaction ? fn() : withTransaction(this.db, fn);
  }

  private async countUnread(cooId: string, room?: string): Promise<number> {
    const row = room === undefined
      ? await this.db.prepare(
        'SELECT COUNT(*) AS n FROM mail WHERE coo_id = ? AND read_at IS NULL',
      ).get(cooId)
      : await this.db.prepare(
        'SELECT COUNT(*) AS n FROM mail WHERE coo_id = ? AND room_id = ? AND read_at IS NULL',
      ).get(cooId, room);
    return Number(row?.n ?? 0);
  }

  private async countUnreadAfter(cooId: string, room: string | undefined, after: number): Promise<number> {
    const row = room === undefined
      ? await this.db.prepare(
        'SELECT COUNT(*) AS n FROM mail WHERE coo_id = ? AND read_at IS NULL AND seq > ?',
      ).get(cooId, after)
      : await this.db.prepare(
        'SELECT COUNT(*) AS n FROM mail WHERE coo_id = ? AND room_id = ? AND read_at IS NULL AND seq > ?',
      ).get(cooId, room, after);
    return Number(row?.n ?? 0);
  }

  private async selectUnread(cooId: string, room: string | undefined, limit: number, newest: boolean): Promise<Record<string, unknown>[]> {
    const order = newest ? 'DESC' : 'ASC';
    return room === undefined
      ? await this.db.prepare(
        `SELECT ${VIEW_COLUMNS} FROM mail WHERE coo_id = ? AND read_at IS NULL ORDER BY seq ${order} LIMIT ?`,
      ).all(cooId, limit)
      : await this.db.prepare(
        `SELECT ${VIEW_COLUMNS} FROM mail WHERE coo_id = ? AND room_id = ? AND read_at IS NULL ORDER BY seq ${order} LIMIT ?`,
      ).all(cooId, room, limit);
  }

  private async selectUnreadAfter(
    cooId: string,
    room: string | undefined,
    limit: number,
    after: number,
  ): Promise<Record<string, unknown>[]> {
    return room === undefined
      ? await this.db.prepare(
        `SELECT ${VIEW_COLUMNS} FROM mail
          WHERE coo_id = ? AND read_at IS NULL AND seq > ?
          ORDER BY seq ASC LIMIT ?`,
      ).all(cooId, after, limit)
      : await this.db.prepare(
        `SELECT ${VIEW_COLUMNS} FROM mail
          WHERE coo_id = ? AND room_id = ? AND read_at IS NULL AND seq > ?
          ORDER BY seq ASC LIMIT ?`,
      ).all(cooId, room, after, limit);
  }
}
