import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function mount() {
  const source = readFileSync(new URL('../../src/web/local-history.js', import.meta.url), 'utf8')
    .replace("import bundle from './bundle';", '');
  const fetch = vi.fn(async (_url: URL, _opts: RequestInit) => ({ ok: true, json: async () => ({ messages: [] }) }));
  const reader = { mount: vi.fn() };
  const window = { addEventListener: vi.fn() };
  const root = {};
  runInNewContext(source, {
    bundle: { panels: { history: reader } }, window,
    document: { getElementById: (id: string) => id === 'archive' ? root : {} },
    location: { href: 'http://localhost/api/webui/providers/world%3Aparlor/panels/history/page' },
    URL, AbortController, fetch,
  });
  return { ctx: reader.mount.mock.calls[0][0], fetch, window, root };
}

// 日期、翻页、Unicode 导出、纯文本与重试由两个入口实际共用的 history-panel.test.ts 覆盖。
describe('独立阅读页', () => {
  it('挂载同一面板，保留同源路径和完整查询，限制为档案只读方法', async () => {
    const { ctx, root, fetch } = mount();
    expect(ctx.root).toBe(root);
    const query = { conversation: true, search: '小满 & 茶', before: { ts: 1, id: 'a' } };
    await ctx.invoke('query', [query]);
    const [url, options] = fetch.mock.calls[0];
    expect(url.pathname).toBe('/api/webui/providers/world%3Aparlor/panels/history/query');
    expect(options).toMatchObject({ credentials: 'same-origin', cache: 'no-store' });
    expect(JSON.parse(url.searchParams.get('args')!)).toEqual([query]);
    await expect(ctx.invoke('account')).rejects.toThrow('不支持');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('可查插图，错误可见，真正离开后取消请求并释放资源', async () => {
    const { ctx, window, fetch } = mount();
    fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ error: '图片不可用' }) } as any);
    await expect(ctx.invoke('stories', [{ id: 'a', imageId: 'b' }])).rejects.toThrow('图片不可用');
    const dispose = vi.fn(); ctx.own({ dispose });
    const leave = window.addEventListener.mock.calls[0][1];
    leave({ persisted: true }); expect(ctx.signal.aborted).toBe(false);
    leave({ persisted: false }); expect(ctx.signal.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
