/**
 * 数据访问的门面。
 *
 * 迁移（建表）是异步的：开库只建连接，`migrate(db)` 才做 DDL，
 * 服务启动时必须先 await 完迁移再开始接请求。
 */

import type { Db } from '../storage/types.ts';

export type { Db, DbKind, PreparedStatement, RunResult, SqlParam } from '../storage/types.ts';
export { migrate } from '../storage/migrate.ts';

/**
 * 写事务：最外层使用 BEGIN，
 * 嵌套时用 SAVEPOINT。回调必须是异步的——事务里不要 await 网络、模型调用、
 * 文件或 SSE 写入，只做有界的计算和 SQL。
 */
export const withTransaction = <T>(db: Db, fn: () => Promise<T> | T): Promise<T> => (
  db.runInTransaction(() => Promise.resolve().then(fn))
);
