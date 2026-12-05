/** SSE 握手成功且回退超前游标时，响应头携带本次实际游标。 */
export const STREAM_SINCE_HEADER = 'x-parlor-stream-since';

export function rewoundStreamSince(header: string | null, requested: number): number | undefined {
  if (header === null || !/^\d+$/.test(header)) return undefined;
  const since = Number(header);
  return Number.isSafeInteger(since) && since < requested ? since : undefined;
}
