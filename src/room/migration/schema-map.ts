/**
 * SQLite → PostgreSQL 的表映射。
 *
 * 只描述「怎么搬」：顺序（外键依赖）、主键（分页与排序）、自增列（导入后校准序列）、
 * JSON 列（TEXT → JSONB）。列清单不在这里手抄一遍，而是从 PG 的 DDL 解析出来——
 * 两边 schema 一旦漂移，先在这里被拦下，不会悄悄漏列。
 */
import { PG_MIGRATIONS } from '../storage/pg-schema.ts';

export interface TableMap {
  name: string;
  /** 主键列；分页与「两边逐行比对」都按它排序。 */
  key: string[];
  /** PG 侧的自增列；导入后要 setval 到 MAX。 */
  identity?: string;
  /** SQLite 里是 TEXT、PG 里是 JSONB 的列。 */
  json?: string[];
}

/** 旧来源库可缺少升级后才新增的表；对应版本之后缺表则是损坏。 */
export const ADDED_TABLE_VERSIONS: Readonly<Record<string, number>> = {
  support_feedback: 7, support_announcements: 7,
  table_discovery: 8, table_entry_receipts: 8,
  news_items: 9, support_audit: 10,
  table_seat_results: 13,
  dm_conversations: 16,
};

/**
 * 搬运顺序：外键依赖从前到后。`ledger_entries` 的自引用（settle 指向 promise）
 * 靠 `ord` 升序自然满足——引用永远指向更早的条目。
 */
export const MIGRATION_TABLES: TableMap[] = [
  { name: 'meta', key: ['key'] },
  { name: 'coos', key: ['id'] },
  { name: 'accounts', key: ['id'] },
  { name: 'rooms', key: ['id'] },
  { name: 'room_members', key: ['room_id', 'coo_id'] },
  { name: 'room_seats', key: ['room_id', 'id'] },
  { name: 'account_sessions', key: ['id'] },
  { name: 'coo_sessions', key: ['coo_id'] },
  { name: 'events', key: ['room_id', 'seq'], json: ['scope_seats_json', 'mentions_json', 'data_json'] },
  { name: 'event_audience', key: ['room_id', 'seq', 'coo_id'] },
  {
    name: 'ledger_entries',
    key: ['ord'],
    identity: 'ord',
    json: ['data_json'],
  },
  { name: 'ledger_participants', key: ['entry_id', 'coo_id'] },
  { name: 'ledger_winners', key: ['entry_id', 'coo_id'] },
  { name: 'mail', key: ['seq'], identity: 'seq', json: ['dm_request_json'] },
  { name: 'dm_conversations', key: ['coo_id', 'peer'] },
  { name: 'tables', key: ['id'], json: ['state_json'] },
  { name: 'table_seats', key: ['table_id', 'seat_id'] },
  { name: 'active_table_players', key: ['coo_id'] },
  { name: 'action_receipts', key: ['coo_id', 'request_id'], json: ['receipt_json'] },
  { name: 'table_finalizations', key: ['table_id'], json: ['payload_json'] },
  { name: 'table_seat_results', key: ['table_id', 'seat_id'] },
  { name: 'room_access', key: ['room_id', 'coo_id'] },
  { name: 'room_invitations', key: ['id'] },
  { name: 'monopoly_requests', key: ['game_id', 'key'], json: ['receipt_json'] },
  { name: 'monopoly_pending', key: ['game_id'], json: ['action_json', 'dice_json'] },
  { name: 'monopoly_signups', key: ['room_id'], json: ['seats_json'] },
  {
    name: 'migration_runs',
    key: ['id'],
    json: ['source_hashes_json', 'counts_json', 'notes_json'],
  },
  { name: 'global_handles', key: ['coo_id'] },
  { name: 'identity_tickets', key: ['token_hash'] },
  { name: 'support_feedback', key: ['id'] },
  { name: 'support_announcements', key: ['id'] },
  { name: 'news_items', key: ['id'] },
  { name: 'support_audit', key: ['id'] },
  { name: 'table_discovery', key: ['table_id'] },
  { name: 'table_entry_receipts', key: ['coo_id', 'request_id'] },
];

/** 从 PG 的 DDL 里解析出每张表的列名，供「来源库列 === 目标库列」的比对用。 */
export const targetColumns = (): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  const sql = PG_MIGRATIONS.map(migration => migration.sql).join('\n');
  const blocks = sql
    .split(/CREATE TABLE IF NOT EXISTS /).slice(1);
  for (const block of blocks) {
    const name = /^([a-z_][a-z0-9_]*)/.exec(block)?.[1];
    if (!name) continue;
    const open = block.indexOf('(');
    const close = block.indexOf('\n);');
    if (open < 0 || close < 0) continue;
    const columns: string[] = [];
    for (const line of block.slice(open + 1, close).split('\n')) {
      // 只认「两个空格 + 列名 + 类型」的行；CHECK / PRIMARY KEY / FOREIGN KEY 都不是列。
      const match = /^ {2}([a-z_][a-z0-9_]*)\s+(?:TEXT|INTEGER|BIGINT|SMALLINT|JSONB)\b/.exec(line);
      if (match) columns.push(match[1]);
    }
    out.set(name, columns);
  }
  for (const [, table, column] of sql.matchAll(/ALTER TABLE (\w+) ADD COLUMN (?:IF NOT EXISTS )?(\w+)/g)) {
    const columns = out.get(table);
    if (columns && !columns.includes(column)) columns.push(column);
  }
  // 迁移之后的真实形状：已下线的表不出现，已下线的列不算目标列。
  for (const name of [...out.keys()]) {
    if (OBSOLETE_TABLES.has(name)) { out.delete(name); continue; }
    const drop = OBSOLETE_COLUMNS[name];
    if (drop?.length) out.set(name, (out.get(name) ?? []).filter((column) => !drop.includes(column)));
  }
  return out;
};

// These columns are added by the PG runtime migrations only. The import leaves their defaults in place.
const pgOnlyColumns: Readonly<Record<string, readonly string[]>> = {
  rooms: ['business_active_at', 'archive_reason'],
  room_seats: ['business_active_at', 'location_capable'],
  coo_sessions: ['return_room_id'],
  account_sessions: ['web_session_hash'],
};

export const addedSourceColumns: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  mail: { dm_request_json: 17 },
  table_discovery: { recruit_version: 9 },
  news_items: { updated_at: 10, revision: 10, publish_id: 11 },
  support_announcements: { updated_at: 10, revision: 10, publish_id: 12 },
};

export function sourceColumnMap(): Map<string, string[]> {
  const columns = targetColumns();
  for (const [table, excluded] of Object.entries(pgOnlyColumns)) {
    columns.set(table, (columns.get(table) ?? []).filter(column => !excluded.includes(column)));
  }
  return columns;
}

/** 表名 → 映射。 */
export const TABLE_BY_NAME = new Map(MIGRATION_TABLES.map((table) => [table.name, table]));

/**
 * 已经下线、不搬的表：老来源库（schema ≤ 8）里还留着，允许存在但不再复制、也不再核验。
 * 0.38.0 起没有任何余额，`ledger_transfers` 在 PG 侧由迁移 7 删除。
 */
export const OBSOLETE_TABLES: ReadonlySet<string> = new Set(['ledger_transfers']);

/**
 * 已经下线、但老来源库可能仍然保留的列。
 *
 * SQLite 侧故意不删 `tables.stake` / `ledger_entries.is_refill`（带索引的列 DROP 不稳），
 * PG 侧由迁移 7 删掉。两边就此不同步，所以比对与搬运都按这份清单把列排除掉：
 * 既不报「目标缺列」，也不把这两列塞进 INSERT。
 */
export const OBSOLETE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ledger_entries: ['is_refill'],
  tables: ['stake'],
};

/**
 * 逐行过滤：返回 true = 这一行不搬。
 *
 * `meta` 里有两行是**目标环境自己的**，不能照搬：
 * - `schema_version`：来源是 SQLite 的 6，目标必须留在 PG 的 1，否则新程序会以为
 *   这是一个「比它新」的库直接拒绝启动；
 * - `storage_mode`：由目标库的迁移自己写成 postgres。
 * 其余（`global_identity`、`last_healthy_at`、`invite` 之类）照搬。
 */
export const ROW_FILTERS: Record<string, (row: Record<string, unknown>) => boolean> = {
  meta: (row) => row.key === 'schema_version' || row.key === 'storage_mode' || row.key === 'promises_disabled',
};
