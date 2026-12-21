import { describe, expect, it } from 'vitest';
import { createClubStore } from '../../web-src/stores/club.ts';

describe('会馆界面偏好与草稿持久化', () => {
  it('不同客厅与牌桌草稿隔离，切换与重新装载仍可恢复', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    };
    const first = createClubStore(storage);
    const keys = ['a:hall:room', 'a:r1:room', 'a:r1:table:t1', 'a:r1:table:t2', 'b:r1:table:t1'];
    keys.forEach((key, index) => first.saveDraft(key, `草稿${index}`));
    first.data.chatOpen = false;
    first.data.mobileChatOpen = true;
    first.toggleFavorite('r1');

    const restored = createClubStore(storage);
    keys.forEach((key, index) => expect(restored.draft(key)).toBe(`草稿${index}`));
    expect(restored.data.chatOpen).toBe(false);
    expect(restored.data.mobileChatOpen).toBe(true);
    expect(restored.isFavorite('r1')).toBe(true);

    restored.saveDraft(keys[2]!, '');
    expect(restored.draft(keys[2]!)).toBe('');
    expect(restored.draft(keys[3]!)).toBe('草稿3');
  });

  it('存储损坏或被禁用时保留内存中的交互', () => {
    for (const bad of ['{', 'null', '7']) {
      const state = createClubStore({
        getItem: () => bad,
        setItem: () => { throw new Error('QuotaExceededError'); },
      });
      state.saveDraft('key', '一段话');
      state.data.chatOpen = false;
      expect(state.draft('key')).toBe('一段话');
      expect(state.data.chatOpen).toBe(false);
    }
  });
});
