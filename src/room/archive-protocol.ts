/** Narrow wire contract. Never forward an arbitrary local WebUI method or SQL filter. */
export const ARCHIVE_CAPABILITY = 'parent-archive-v1';
export const ARCHIVE_MAX_BYTES = 3 * 1024 * 1024;
export type ArchiveQuery =
  | { kind: 'chat' | 'mail' | 'activity'; before?: { ts: number; id: string }; search?: string; room?: string }
  | { kind: 'stories'; before?: { endedAt: number; id: string } }
  | { kind: 'story'; id: string }
  | { kind: 'image'; id: string; imageId: string };

export function archiveQuery(value: unknown): ArchiveQuery {
  const invalid = () => { throw new Error('档案查询参数无效'); };
  const str = (v: unknown): string =>
    typeof v === 'string' && v.length > 0 && v.length <= 256 ? v : invalid();
  const stamp = (v: unknown): number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : invalid();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const q = value as Record<string, unknown>;
  const { kind } = q;
  if (kind === 'story') return { kind, id: str(q.id) };
  if (kind === 'image') return { kind, id: str(q.id), imageId: str(q.imageId) };
  const b = q.before as Record<string, unknown> | undefined;
  if (kind === 'stories') return { kind, before: b ? { endedAt: stamp(b.endedAt), id: str(b.id) } : undefined };
  if (kind !== 'chat' && kind !== 'mail' && kind !== 'activity') return invalid();
  return {
    kind,
    before: b ? { ts: stamp(b.ts), id: str(b.id) } : undefined,
    room: q.room === undefined ? undefined : str(q.room),
    search: q.search === undefined ? undefined : str(q.search).slice(0, 200),
  };
}
