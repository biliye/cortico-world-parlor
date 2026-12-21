interface PgLikeError {
  code?: string;
}

export const errorCodeOf = (error: unknown): string | undefined => (
  (error as PgLikeError | undefined)?.code
);

/** 唯一键冲突。 */
export const isUniqueViolation = (error: unknown): boolean => errorCodeOf(error) === '23505';

/** 外键冲突（PG 23503）。 */
export const isForeignKeyViolation = (error: unknown): boolean => errorCodeOf(error) === '23503';

/** 序列化失败 / 死锁：整笔回滚后可以有限重试。 */
export const isRetryableTransactionError = (error: unknown): boolean => {
  const code = errorCodeOf(error);
  return code === '40001' || code === '40P01';
};
export { messageOf } from '../../protocol/error-message.ts';
