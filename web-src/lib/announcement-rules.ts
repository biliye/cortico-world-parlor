/** 公告提示的纯规则：哪一条值得弹、点过之后记什么。DOM 与网络都不在这里，方便单测。 */

export interface Announcement {
  id: string;
  text?: string;
  created_at?: string;
}

function timeOf(item: { created_at?: unknown } | null | undefined): number {
  const raw = item && typeof item.created_at === 'string' ? item.created_at : '';
  const time = Date.parse(raw);
  return Number.isFinite(time) ? time : 0;
}

/** 公告列表里挑一条「还没被点掉」的，新的优先。拿不到时间就按服务器给的顺序（服务器已按新到旧）。 */
export function pickAnnouncement(
  list: ReadonlyArray<Partial<Announcement> | null | undefined> | null | undefined,
  dismissed: readonly unknown[] | null | undefined,
): Announcement | null {
  if (!Array.isArray(list) || !list.length) return null;
  const skip = new Set(Array.isArray(dismissed) ? dismissed : []);
  const ordered = [...list].sort((left, right) => timeOf(right) - timeOf(left));
  const match = ordered.find(
    (item): item is Announcement => Boolean(item && typeof item.id === 'string' && !skip.has(item.id)),
  );
  return match ?? null;
}

/** 点过「知道了」记下这一条；只留最近 cap 条，别把 localStorage 撑大。 */
export function rememberDismissed(
  dismissed: readonly unknown[] | null | undefined,
  id: unknown,
  cap = 50,
): string[] {
  const list = Array.isArray(dismissed)
    ? dismissed.filter((entry): entry is string => typeof entry === 'string')
    : [];
  if (typeof id !== 'string' || !id || list.includes(id)) return list.slice(-cap);
  return [...list, id].slice(-cap);
}

/** 横幅只有一行，正文压成一句短的；标题里放全文。 */
export function excerpt(text: unknown, max = 46): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

export function pick(list: Announcement[], dismissed: string[]): Announcement | null {
  return pickAnnouncement(list, dismissed);
}

export function remember(list: string[], id: string, cap = 50): string[] {
  return rememberDismissed(list, id, cap);
}

export function excerptOf(text: unknown, max = 46): string {
  return excerpt(text, max);
}
