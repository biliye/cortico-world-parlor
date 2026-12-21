import type { Db } from './types.ts';
import type { PgDb } from './postgres.ts';
import { HALL_CAPACITY, MAX_USER_ROOM_CAPACITY, PG_MIGRATIONS, PG_SCHEMA_VERSION } from './pg-schema.ts';

/**
 * PostgreSQL 的建表/升级：拿一条专用连接 + advisory lock，按版本号逐段执行。
 * 比本程序新的库直接拒绝。
 */
export const migratePg = async (db: PgDb): Promise<void> => {
  await db.withClient(async (client) => {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', ['cortico-world-parlor-schema']);
    try {
      const reg = await client.query("SELECT to_regclass('public.meta') AS rel");
      const hasMeta = Boolean((reg.rows[0] as { rel?: string | null } | undefined)?.rel);
      let current = 0;
      if (hasMeta) {
        const row = await client.query("SELECT value FROM meta WHERE key = 'schema_version'");
        current = Number((row.rows[0] as { value?: string } | undefined)?.value ?? 0);
        if (Number.isFinite(current) && current > PG_SCHEMA_VERSION) {
          throw new Error(
            `这个 PostgreSQL 库是 schema ${current}，本程序只认到 ${PG_SCHEMA_VERSION}；`
            + '请换回能读新库的程序，或从备份恢复，不要用旧代码直接打开。',
          );
        }
      }

      for (const migration of PG_MIGRATIONS) {
        if (migration.version <= current) continue;
        await client.query('BEGIN');
        try {
          await client.query(migration.sql);
          await client.query(
            `INSERT INTO meta(key, value) VALUES ('schema_version', $1)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
            [String(migration.version)],
          );
          await client.query('COMMIT');
          current = migration.version;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      }

      // 启动时为旧大厅补齐容量。
      await client.query('UPDATE rooms SET capacity = $1 WHERE kind = $2 AND capacity < $1', [HALL_CAPACITY, 'hall']);

      await applyPgDataRules((sql, params) => client.query(sql, params));
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', ['cortico-world-parlor-schema']);
    }
  });
};

/**
 * 版本迁移之外的「数据兜底」：每次打开都对一遍，可重复执行。
 */
export const applyPgDataRules = async (
  query: (sql: string, params?: unknown[]) => Promise<unknown>,
): Promise<void> => {
  const global = await query("SELECT 1 FROM meta WHERE key = 'global_identity' AND value = '1'") as { rowCount?: number; rows?: unknown[] } | unknown[];
  const enabled = Array.isArray(global) ? global.length > 0 : Number((global as { rowCount?: number })?.rowCount ?? 0) > 0;
  if (enabled) {
    await query('DROP INDEX IF EXISTS ux_active_seat_name');
  } else {
    await query(
      'CREATE UNIQUE INDEX IF NOT EXISTS ux_active_seat_name ON room_seats(room_id, lower(name)) WHERE released_at IS NULL',
    );
  }
  await query('UPDATE rooms SET capacity = $1 WHERE kind = $2 AND capacity <> $1', [MAX_USER_ROOM_CAPACITY, 'room']);
  await query(
    "INSERT INTO meta(key, value) VALUES ('storage_mode', 'postgres') ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  );
  // 与 v11 迁移的兜底一致；正常库 0 行，可重复执行。
  await query("UPDATE support_announcements SET publish_id = 'legacy-' || id WHERE publish_id = ''");
};

export const migrate = (db: Db): Promise<void> => migratePg(db as PgDb);
