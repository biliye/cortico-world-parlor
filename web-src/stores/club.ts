/** 浏览器自己的偏好：聊天开合、收藏与草稿（沿用 parlor-club-v1 存储键）。 */
import { reactive } from 'vue';

const NAMESPACE = 'parlor-club-v1';

export interface ClubData {
  chatOpen: boolean;
  mobileChatOpen: boolean;
  favorites: string[];
  drafts: Record<string, string>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadClubData(storage: StorageLike | null = defaultStorage()): ClubData {
  try {
    const raw = storage?.getItem(NAMESPACE);
    const parsed: unknown = JSON.parse(raw || '{}');
    const saved = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    const drafts: Record<string, string> = {};
    if (saved.drafts && typeof saved.drafts === 'object' && !Array.isArray(saved.drafts)) {
      for (const [key, value] of Object.entries(saved.drafts as Record<string, unknown>)) {
        if (typeof value === 'string') drafts[key] = value;
      }
    }
    return {
      chatOpen: saved.chatOpen !== false,
      mobileChatOpen: saved.mobileChatOpen === true,
      favorites: Array.isArray(saved.favorites) ? saved.favorites.filter((id): id is string => typeof id === 'string') : [],
      drafts,
    };
  } catch {
    return { chatOpen: true, mobileChatOpen: false, favorites: [], drafts: {} };
  }
}

export function createClubStore(storage: StorageLike | null = defaultStorage()) {
  const data = reactive<ClubData>(loadClubData(storage));

  function persist(): void {
    try {
      storage?.setItem(NAMESPACE, JSON.stringify({ ...data }));
    } catch {
      /* 存不了就只在内存里用 */
    }
  }

  function isFavorite(id: string): boolean {
    return data.favorites.includes(id);
  }

  function toggleFavorite(id: string): void {
    data.favorites = isFavorite(id)
      ? data.favorites.filter((value) => value !== id)
      : [...data.favorites, id];
    persist();
  }

  function draft(key: string): string {
    return typeof data.drafts[key] === 'string' ? data.drafts[key] : '';
  }

  function saveDraft(key: string, text: string): void {
    if (text) data.drafts[key] = String(text).slice(0, 400);
    else delete data.drafts[key];
    persist();
  }

  return { data, persist, isFavorite, toggleFavorite, draft, saveDraft };
}

const defaultStore = createClubStore();

export const club = defaultStore.data;
export const persistClub = defaultStore.persist;
export const isFavorite = defaultStore.isFavorite;
export const toggleFavorite = defaultStore.toggleFavorite;
export const draft = defaultStore.draft;
export const saveDraft = defaultStore.saveDraft;
