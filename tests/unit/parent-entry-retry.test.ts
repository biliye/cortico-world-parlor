import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 家长入场：`#key=` 一进页面就从地址栏抹掉（不进历史、不会被复制外发），
 * 但钥匙必须留在内存里。旧页在断网后还能用同一把钥匙重试；Vue 换过来时漏了这一步——
 * 第一次请求没到服务器，第二次就没有钥匙可用，只能让用户回扩展面板重新点一次。
 *
 * `#identity=…&state=…`（统一身份回跳）是同一类：票据同样要留到换到席位为止；
 * 但票据本身失效（401 / 403 / 回跳凭据对不上）时重试没有意义，要清掉并引导重新授权。
 */

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  parentPlay: vi.fn(),
  takeKeyFromHash: vi.fn(),
  beginGlobalEntry: vi.fn(),
  finishGlobalEntry: vi.fn(),
}));

vi.mock('../../web-src/api/client.ts', () => {
  class IdentityExpiredError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'IdentityExpiredError';
    }
  }
  return {
    api: mocks.api,
    scopedPath: (path: string) => path,
    takeKeyFromHash: mocks.takeKeyFromHash,
    beginGlobalEntry: mocks.beginGlobalEntry,
    finishGlobalEntry: mocks.finishGlobalEntry,
    parentPlay: mocks.parentPlay,
    IdentityExpiredError,
  };
});

vi.mock('../../web-src/stores/chat.ts', () => ({ noteChatEvent: vi.fn(), resetChatState: vi.fn() }));
vi.mock('../../web-src/stores/dm.ts', () => ({ noteWhisper: vi.fn(), resetDmState: vi.fn() }));
vi.mock('../../web-src/stores/mail.ts', () => ({ resetMailState: vi.fn() }));
vi.mock('../../web-src/stores/ui.ts', () => ({ showToast: vi.fn() }));
vi.mock('../../web-src/stores/session.ts', async () => {
  const { ref } = await import('vue');
  return {
    seat: ref(null), saveSeat: vi.fn(), clearSeat: vi.fn(), readStoredSeat: vi.fn(),
    adoptSeat: vi.fn(), currentRoom: () => '', STORE_KEY: 'parlor-play-v1',
  };
});
vi.mock('../../web-src/stores/view.ts', async () => {
  const { ref } = await import('vue');
  return { watchTableId: ref(''), backToRoom: vi.fn(), enterTable: vi.fn(), readView: vi.fn() };
});

let store: any;
let session: any;
let client: any;

beforeEach(async () => {
  vi.resetModules();
  for (const mock of Object.values(mocks)) mock.mockReset();
  vi.stubGlobal('location', { pathname: '/play', search: '', hash: '', reload: vi.fn(), assign: vi.fn() });
  // 真浏览器里 replaceState 会改地址栏；测试里手动同步，才能验证「地址栏抹掉后靠内存副本重试」。
  vi.stubGlobal('history', {
    state: null,
    replaceState: vi.fn(() => { (globalThis as any).location.hash = ''; }),
    pushState: vi.fn(),
  });
  vi.stubGlobal('performance', { getEntriesByType: () => [], getEntriesByName: () => [], clearMarks: vi.fn(), mark: vi.fn() });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  // 计算式 import 让 Node 侧 tsconfig 不把整套 DOM 源码纳入服务端类型检查。
  const sessionPath = '../../web-src/stores/session.ts';
  const storePath = '../../web-src/stores/parlor.ts';
  const clientPath = '../../web-src/api/client.ts';
  session = await import(sessionPath);
  store = await import(storePath);
  client = await import(clientPath);
  session.seat.value = null;
  session.readStoredSeat.mockImplementation(() => session.seat.value);
});

it.each(['matched', 'mismatched', 'legacy'])('网页入场的首屏回执 %s 保持席位与快照一致', async (kind) => {
  const seat = { room: 'room1', seatId: 's1', name: '玩家', token: 'web-fixture', cooId: 'c1', cooSecret: 'seat-only' };
  const snapshot = { id: 'room1', seat: { id: 's1', name: '玩家' }, now: Date.now(), latest: 5 };
  session.saveSeat.mockImplementation((next: typeof seat) => { session.seat.value = next; });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
  mocks.api.mockImplementation(async (path: string) => {
    if (path === '/v1/me/location') return { room: seat.room, seat: snapshot.seat };
    if (path === '/v1/room?limit=1') return snapshot;
    return { events: [] };
  });
  const initial = kind === 'legacy' ? undefined : {
    ...snapshot, seat: { ...snapshot.seat, id: kind === 'matched' ? 's1' : 'superseded' },
  };

  try {
    await expect(store.boot({ href: '/play?room=room1', seat, snapshot: initial })).resolves.toBe(true);
    expect(store.snapshot.value).toEqual(snapshot);
    const requests = mocks.api.mock.calls.map(([path]) => path).filter(path => !path.startsWith('/v1/replay'));
    expect(requests).toEqual(kind === 'matched' ? [] : ['/v1/me/location', '/v1/room?limit=1']);
    expect(performance.mark).toHaveBeenCalledWith('parlor:room-snapshot-ready');
  } finally {
    store.disconnect();
  }
});

describe('家长钥匙的重试', () => {
  it('第一次请求断网后，第二次仍然带着同一把钥匙去换席位', async () => {
    mocks.takeKeyFromHash.mockReturnValueOnce('key-1').mockReturnValue('');
    mocks.parentPlay.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(store.boot()).rejects.toThrow('fetch failed');
    expect(mocks.parentPlay).toHaveBeenCalledTimes(1);
    expect(mocks.parentPlay).toHaveBeenLastCalledWith('key-1', '');

    // 地址栏已经抹掉了，靠页内副本再试一次——这就是旧页有、Vue 漏掉的那一步。
    mocks.parentPlay.mockResolvedValueOnce({ globalEntry: 'https://identity.test/authorize', room: 'hall' });
    await expect(store.boot()).resolves.toBe(false);
    expect(mocks.parentPlay).toHaveBeenCalledTimes(2);
    expect(mocks.parentPlay).toHaveBeenLastCalledWith('key-1', '');
    expect(mocks.beginGlobalEntry).toHaveBeenCalledTimes(1);
  });

  it('换到席位之后清掉内存副本，不会拿旧钥匙再换一次', async () => {
    mocks.takeKeyFromHash.mockReturnValueOnce('key-2').mockReturnValue('');
    mocks.parentPlay.mockImplementationOnce(async () => {
      const next = { room: 'room1', seatId: 's1', name: '爸爸', token: 't1', cooId: 'c1', cooSecret: 'x' };
      session.seat.value = next;
      return { room: 'room1', seat: { id: 's1', name: '爸爸' }, token: 't1', identity: { cooId: 'c1', cooSecret: 'x' } };
    });
    mocks.api.mockImplementation(async (path: string) => {
      if (path.startsWith('/v1/me/location')) return { room: 'room1', seat: { id: 's1', name: '爸爸' } };
      if (path.startsWith('/v1/room')) return { id: 'room1', now: Date.now(), latest: 0, seats: [], online: [] };
      return { events: [] };
    });

    await expect(store.boot()).resolves.toBe(true);
    expect(mocks.parentPlay).toHaveBeenCalledTimes(1);

    await expect(store.boot()).resolves.toBe(true);
    expect(mocks.parentPlay).toHaveBeenCalledTimes(1);
  });

  it('改用邀请码入场后，不会拿失败过的钥匙再换一次身份', async () => {
    mocks.takeKeyFromHash.mockReturnValueOnce('key-3').mockReturnValue('');
    mocks.parentPlay.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(store.boot()).rejects.toThrow('fetch failed');
    expect(mocks.parentPlay).toHaveBeenCalledTimes(1);

    // 换一条路入场：席位由邀请码流程写进来，钥匙该退场了。
    session.seat.value = { room: 'room1', seatId: 's9', name: '客人', token: 't9', cooId: 'c9', cooSecret: 'y' };
    mocks.api.mockImplementation(async (path: string) => {
      if (path.startsWith('/v1/me/location')) return { room: 'room1', seat: { id: 's9', name: '客人' } };
      if (path.startsWith('/v1/room')) return { id: 'room1', now: Date.now(), latest: 0, seats: [], online: [] };
      return { events: [] };
    });

    await expect(store.boot()).resolves.toBe(true);
    expect(mocks.parentPlay).toHaveBeenCalledTimes(1);
  });
});

it.each(['家长钥匙', '统一身份票据'])('%s入场时满员直接显示大厅，不再请求旧客厅', async (method) => {
  const clientPath = '../../web-src/api/client.ts';
  const actual = await vi.importActual<any>(clientPath);
  const url = new URL('https://parlor.test/play?room=lobby&view=table&table=old-table');
  vi.stubGlobal('location', url);
  vi.stubGlobal('history', {
    state: null,
    replaceState: vi.fn((_state, _title, next: string | URL) => { url.href = new URL(next, url).href; }),
  });
  if (method === '家长钥匙') {
    url.hash = 'key=key-1';
    mocks.takeKeyFromHash.mockImplementationOnce(actual.takeKeyFromHash);
    mocks.parentPlay.mockImplementationOnce(actual.parentPlay);
  } else {
    url.hash = 'identity=ticket-1&state=nonce-1';
    vi.stubGlobal('sessionStorage', {
      getItem: () => JSON.stringify({ room: 'lobby', parent: true, state: 'nonce-1' }), removeItem: vi.fn(),
    });
    mocks.finishGlobalEntry.mockImplementationOnce(actual.finishGlobalEntry);
  }
  session.saveSeat.mockImplementation((next: unknown) => { session.seat.value = next; });
  const seat = { id: 'new-seat', name: '家长' };
  const identity = { cooId: 'parent', cooSecret: 'seat-only' };
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ room: 'hall', fallback: 'room_full', seat, identity, token: 'token' }));
  mocks.api.mockImplementation(async (path: string) => {
    if (path === '/v1/me/location') return { room: 'hall', seat };
    if (path.startsWith('/v1/room')) return { id: 'hall', now: Date.now(), latest: 0, seats: [], online: [] };
    return { events: [] };
  });
  await expect(store.boot()).resolves.toBe(true);
  expect(url.search).toBe('?room=hall');
  expect(url.hash).toBe('');
  expect(mocks.api.mock.calls.map(([path]) => path).some(path => path.includes('/switch'))).toBe(false);
});

describe('统一身份回跳票据的重试', () => {
  it('第一次请求断网后，第二次仍然用同一张票据', async () => {
    (globalThis as any).location.hash = '#identity=ticket-1&state=nonce-1';
    mocks.finishGlobalEntry.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(store.boot()).rejects.toThrow('fetch failed');
    expect(mocks.finishGlobalEntry).toHaveBeenCalledTimes(1);
    expect(mocks.finishGlobalEntry).toHaveBeenLastCalledWith('ticket-1', 'nonce-1');
    // 票据仍及时从地址栏抹掉；第二次只能靠页内副本。
    expect((globalThis as any).location.hash).toBe('');

    mocks.finishGlobalEntry.mockResolvedValueOnce(undefined);
    await expect(store.boot()).resolves.toBe(false);
    expect(mocks.finishGlobalEntry).toHaveBeenCalledTimes(2);
    expect(mocks.finishGlobalEntry).toHaveBeenLastCalledWith('ticket-1', 'nonce-1');
  });

  it('票据本身失效时清掉副本，不再发请求，并引导重新授权', async () => {
    (globalThis as any).location.hash = '#identity=ticket-2&state=nonce-2';
    mocks.finishGlobalEntry.mockRejectedValueOnce(
      new client.IdentityExpiredError('这次的身份票据已经失效，请回上一页重新点一次入场'),
    );

    await expect(store.boot()).rejects.toThrow('重新点一次入场');

    // 再点一次「再试一次」不会拿死票重发；加入页会直接看到上面那句提示。
    await expect(store.boot()).resolves.toBe(false);
    expect(mocks.finishGlobalEntry).toHaveBeenCalledTimes(1);
  });

  it('已有席位时票据失败不砸掉当前席位', async () => {
    session.seat.value = { room: 'room1', seatId: 's1', name: '爸爸', token: 't1', cooId: 'c1', cooSecret: 'x' };
    (globalThis as any).location.hash = '#identity=ticket-3&state=nonce-3';
    mocks.finishGlobalEntry.mockRejectedValueOnce(new TypeError('fetch failed'));
    mocks.api.mockImplementation(async (path: string) => {
      if (path.startsWith('/v1/me/location')) return { room: 'room1', seat: { id: 's1', name: '爸爸' } };
      if (path.startsWith('/v1/room')) return { id: 'room1', now: Date.now(), latest: 0, seats: [], online: [] };
      return { events: [] };
    });

    await expect(store.boot()).resolves.toBe(true);
    expect(mocks.finishGlobalEntry).toHaveBeenCalledTimes(1);
  });
});
