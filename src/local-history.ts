/** Coo 自有消息档案。独立于客厅服务器的 7 天回放，不自动清理。 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DIVINATION_COINS_REQUEST, DIVINATION_NAME, DIVINATION_REQUEST, DIVINATION_ROOM, parentDivinationText,
} from './room/divination-protocol.ts';
import type { StoryArchive, StoryCursor, StoryPage, StorySummary } from './room/story-protocol.ts';
// 与现有 SQLite 适配器一致，避免 Vite 5 把 node:sqlite 误识别成外部包。
const { DatabaseSync: NativeDatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

export interface HistoryMessage {
  id: string;
  ts: number;
  room: string;
  type: string;
  direction: 'sent' | 'received';
  sender: string;
  recipient: string;
  text: string;
  private?: boolean;
  delivery?: 'direct' | 'digest' | 'lookup' | null;
}

export interface HistoryQuery {
  from?: number;
  until?: number;
  room?: string;
  direction?: 'sent' | 'received';
  hidePresence?: boolean;
  conversation?: boolean;
  search?: string;
  before?: { ts: number; id: string };
  limit?: number;
}

export class LocalHistory {
  readonly file: string;
  readonly namespace: string;
  private db?: DatabaseSync;

  constructor(dataDir: string, server: string, cooId: string) {
    const namespace = createHash('sha256').update(JSON.stringify([server, cooId])).digest('hex').slice(0, 24);
    this.namespace = namespace;
    this.file = join(dataDir, 'parlor-history', namespace, 'messages.sqlite');
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const db = new NativeDatabaseSync(this.file);
    chmodSync(this.file, 0o600);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, room TEXT NOT NULL, type TEXT NOT NULL,
        direction TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
        text TEXT NOT NULL, private INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS history_time ON messages(ts DESC, id DESC);
      CREATE INDEX IF NOT EXISTS history_room_time ON messages(room, ts DESC, id DESC);
      CREATE TABLE IF NOT EXISTS receipts (message_id TEXT PRIMARY KEY, delivery TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mail_notices (message_id TEXT PRIMARY KEY, action TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_actors (message_id TEXT PRIMARY KEY, seat_key TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS room_names (room TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS story_images (
        round_id TEXT NOT NULL, image_id TEXT NOT NULL, data BLOB, retry_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(round_id, image_id)
      );
      CREATE INDEX IF NOT EXISTS pending_story_images ON story_images(retry_at) WHERE data IS NULL;
      CREATE TABLE IF NOT EXISTS progress (key TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stories (
        id TEXT PRIMARY KEY, ended_at INTEGER NOT NULL, summary TEXT NOT NULL, parts TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS local_story_time ON stories(ended_at DESC, id DESC);`);
    db.function('parent_mail_text', { deterministic: true }, (action, room, direction, sender, text) => {
      if (direction !== 'received') return text;
      // 旧档案没有 action。只认问卦阁寄来的旧模板，避免误改同名玩家的普通私聊。
      if (!action && room === DIVINATION_ROOM && sender === DIVINATION_NAME && typeof text === 'string'
        && text.startsWith('家长「') && text.includes('parlor_message')) {
        if (text.includes('」摇出了本卦「')) action = DIVINATION_COINS_REQUEST;
        else if (text.includes('」抽到了第 ')) action = DIVINATION_REQUEST;
      }
      return parentDivinationText(action) ?? text;
    });
    // 老版本只保留图文块。一次性登记旧插图，后续重试独立于正文游标。
    if (!db.prepare("SELECT 1 FROM progress WHERE key='images:v1'").get()) {
      db.exec(`BEGIN IMMEDIATE;
        INSERT OR IGNORE INTO story_images(round_id,image_id)
          SELECT s.id, json_extract(b.value,'$.imageId')
          FROM stories s, json_each(s.parts) p, json_each(p.value,'$.blocks') b
          WHERE json_extract(b.value,'$.type')='image';
        INSERT OR IGNORE INTO progress VALUES ('images:v1',1);
        COMMIT;`);
    }
    this.db = db;
    return db;
  }

  append(message: HistoryMessage & { pendingActor?: string; mailAction?: string }): void {
    if (!message.id || !Number.isSafeInteger(message.ts) || message.ts < 0) throw new Error('消息时间或编号无效');
    const { pendingActor, mailAction } = message;
    const notice = message.type === 'parlor.whisper' && parentDivinationText(mailAction) ? mailAction : undefined;
    const db = this.open();
    // 回放可能早于历史席位清单。补收确认本人发出后只修正方向，不能反向覆盖或重写正文。
    const insert = db.prepare(`INSERT INTO messages
      (id,ts,room,type,direction,sender,recipient,text,private) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET direction='sent'
      WHERE messages.direction='received' AND excluded.direction='sent'`);
    // 通知标记和待核对席位与正文一起落盘。补收也可以给已有记录补齐标记。
    const atomic = pendingActor || notice;
    if (atomic) db.exec('BEGIN IMMEDIATE');
    try {
      insert.run(message.id, message.ts, message.room, message.type, message.direction,
        message.sender, message.recipient, message.text, message.private ? 1 : 0);
      if (notice) db.prepare('INSERT OR IGNORE INTO mail_notices VALUES (?,?)').run(message.id, notice);
      if (pendingActor) db.prepare('INSERT OR IGNORE INTO pending_actors VALUES (?,?)').run(message.id, pendingActor);
      if (atomic) db.exec('COMMIT');
    } catch (error) {
      if (atomic) db.exec('ROLLBACK');
      throw error;
    }
  }

  reconcileActors(seats: ReadonlySet<string>): void {
    const db = this.open();
    if (!db.prepare('SELECT 1 FROM pending_actors LIMIT 1').get()) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE messages SET direction='sent' WHERE direction='received' AND id IN (
        SELECT message_id FROM pending_actors WHERE seat_key IN (SELECT value FROM json_each(?))
      )`).run(JSON.stringify([...seats]));
      db.exec('DELETE FROM pending_actors; COMMIT;');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  mark(ids: string[], delivery: NonNullable<HistoryMessage['delivery']>): void {
    const insert = this.open().prepare('INSERT OR IGNORE INTO receipts VALUES (?,?)');
    for (const id of ids) insert.run(id, delivery);
  }

  nameRoom(room: string, name?: string): void {
    if (name && name !== room) this.open().prepare('INSERT OR REPLACE INTO room_names VALUES (?,?)').run(room, name);
  }

  saveStory({ parts, ...round }: StoryArchive): void {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db.prepare('INSERT OR IGNORE INTO stories (id, ended_at, summary, parts) VALUES (?, ?, ?, ?)')
        .run(round.id, round.endedAt, JSON.stringify(round), JSON.stringify(parts));
      if (result.changes) {
        const add = db.prepare('INSERT OR IGNORE INTO story_images(round_id,image_id) VALUES (?,?)');
        for (const part of parts) for (const block of part.blocks ?? []) {
          if (block.type === 'image') add.run(round.id, block.imageId);
        }
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  pendingImages() {
    return this.open().prepare(`SELECT round_id AS round, image_id AS image FROM story_images
      WHERE data IS NULL AND retry_at<=? ORDER BY retry_at,rowid LIMIT 30`)
      .all(Date.now()) as { round: string; image: string }[];
  }

  image(round: string, image: string): Uint8Array | null {
    const row = this.open().prepare('SELECT data FROM story_images WHERE round_id=? AND image_id=?').get(round, image);
    if (!row) throw new Error('此档案没有该插图');
    return row.data as Uint8Array | null;
  }

  saveImage(round: string, image: string, data: Uint8Array | null, retryAt = 0): void {
    this.open().prepare('UPDATE story_images SET data=?,retry_at=? WHERE round_id=? AND image_id=? AND data IS NULL')
      .run(data, retryAt, round, image);
  }

  latestStory(): StoryCursor | undefined {
    return this.open().prepare('SELECT id, ended_at AS endedAt FROM stories ORDER BY ended_at DESC, id DESC LIMIT 1')
      .get() as StoryCursor | undefined;
  }

  story(id: string): StoryArchive {
    const row = this.open().prepare('SELECT summary, parts FROM stories WHERE id = ?').get(id);
    if (!row) throw new Error('这场说书尚未存到本机');
    return { ...JSON.parse(String(row.summary)), parts: JSON.parse(String(row.parts)) };
  }

  storyList(before?: StoryCursor): StoryPage {
    if (before && (!Number.isSafeInteger(before.endedAt) || typeof before.id !== 'string')) throw new Error('说书档案翻页位置无效');
    const filter = before ? 'WHERE ended_at < ? OR (ended_at = ? AND id < ?)' : '';
    const rows = this.open().prepare(`SELECT summary FROM stories ${filter} ORDER BY ended_at DESC, id DESC LIMIT 21`)
      .all(...(before ? [before.endedAt, before.endedAt, before.id] : []));
    const rounds = rows.slice(0, 20).map(row => JSON.parse(String(row.summary)) as StorySummary);
    const last = rounds.at(-1);
    return { rounds, next: rows.length > 20 && last ? { id: last.id, endedAt: last.endedAt } : null };
  }

  progress(key: string): number {
    return Number(this.open().prepare('SELECT seq FROM progress WHERE key=?').get(key)?.seq ?? 0);
  }

  advance(key: string, seq: number): void {
    this.open().prepare(`INSERT INTO progress(key,seq) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET seq=MAX(progress.seq,excluded.seq)`).run(key, seq);
  }

  query(input: HistoryQuery = {}, hidePrivate = false, scope?: 'chat' | 'mail' | 'activity') {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('查询条件无效');
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (scope === 'chat') clauses.push("type IN ('parlor.say','parlor.table.say')");
    if (scope === 'mail') clauses.push("type='parlor.whisper'");
    if (scope === 'activity') clauses.push("type IN ('parlor.say','parlor.table.say','parlor.joined','parlor.left','parlor.table.start','parlor.table.end')");
    for (const [key, op] of [['from', '>='], ['until', '<']] as const) {
      if (input[key] === undefined) continue;
      if (!Number.isSafeInteger(input[key]) || input[key]! < 0) throw new Error('查询时间无效');
      clauses.push(`ts ${op} ?`); values.push(input[key]!);
    }
    if (input.from !== undefined && input.until !== undefined && input.from >= input.until) throw new Error('结束时间须晚于开始时间');
    if (input.room !== undefined) {
      if (typeof input.room !== 'string') throw new Error('客厅无效');
      clauses.push('room=?'); values.push(input.room);
    }
    if (input.direction !== undefined) {
      if (!['sent', 'received'].includes(input.direction)) throw new Error('收发方向无效');
      clauses.push('direction=?'); values.push(input.direction);
    }
    if (input.conversation === true) clauses.push("(direction='sent' OR delivery IS NOT NULL)");
    if (input.search !== undefined) {
      if (typeof input.search !== 'string' || input.search.length > 200) throw new Error('搜索词无效');
      clauses.push('(instr(lower(sender),lower(?)) OR instr(lower(text),lower(?)) OR instr(lower(recipient),lower(?)))');
      values.push(input.search, input.search, input.search);
    }
    if (input.before !== undefined) {
      const cursor = input.before;
      if (!cursor || !Number.isSafeInteger(cursor.ts) || typeof cursor.id !== 'string') throw new Error('翻页位置无效');
      clauses.push('(ts < ? OR (ts = ? AND id < ?))'); values.push(cursor.ts, cursor.ts, cursor.id);
    }
    if (input.hidePresence === true) clauses.push("type NOT IN ('parlor.joined', 'parlor.left')");
    if (hidePrivate) clauses.push('private=0');
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(input.limit)) || 100));
    // 先投影家长可见的正文，再按关键词和游标选页。孩子本机查询仍读原文。
    const source = scope === 'mail' ? `(
      SELECT id,ts,room,type,direction,sender,recipient,private,
        parent_mail_text(action,room,direction,sender,text) AS text
      FROM messages LEFT JOIN mail_notices ON mail_notices.message_id=messages.id
    )` : 'messages';
    const rows = this.open().prepare(`SELECT m.*, delivery FROM ${source} AS m LEFT JOIN receipts ON message_id=id
      ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''} ORDER BY ts DESC,id DESC LIMIT ?`)
      .all(...values, limit + 1);
    const messages = rows.slice(0, limit).map(row => ({ ...row, private: Boolean(row.private) })) as unknown as HistoryMessage[];
    const last = messages.at(-1);
    return { messages, next: rows.length > limit && last ? { ts: last.ts, id: last.id } : null };
  }

  info() {
    const db = this.open();
    return {
      ...db.prepare('SELECT COUNT(*) AS count,MIN(ts) AS first,MAX(ts) AS last FROM messages').get(),
      rooms: db.prepare('SELECT room FROM messages GROUP BY room ORDER BY MAX(ts) DESC,room').all().map(row => row.room),
      roomNames: Object.fromEntries(db.prepare('SELECT room,name FROM room_names').all().map(row => [row.room, row.name])),
      pendingImages: db.prepare('SELECT count(*) AS n FROM story_images WHERE data IS NULL').get()!.n,
    };
  }

  close(): void { this.db?.close(); this.db = undefined; }
}
