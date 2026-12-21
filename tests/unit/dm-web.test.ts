import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The Node typecheck intentionally excludes DOM libraries; Vite handles the browser modules.
const sessionPath = '../../web-src/stores/session.ts';
const dmPath = '../../web-src/stores/dm.ts';
const apiPath = '../../web-src/api/client.ts';
const { ApiError } = await import(apiPath);
const { seat } = await import(sessionPath);
const dm = await import(dmPath);

const mocks = vi.hoisted(() => ({ api: vi.fn(), setMailUnread: vi.fn(), requestId: vi.fn() }));
vi.mock('../../web-src/api/client.ts', () => ({
  api: mocks.api,
  ApiError: class extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
}));
vi.mock('../../web-src/stores/mail.ts', () => ({ setUnread: mocks.setMailUnread }));
vi.mock('../../web-src/lib/request-id.ts', () => ({ newRequestId: mocks.requestId }));

const alice = 'coo-test-alice';
const bob = 'coo-test-bob';
const onSeat = (cooId: string, room: string) => ({ cooId, room, cooSecret: 'seat-only', token: room, seatId: room, name: cooId });
const history = (messages: object[]) => ({ messages, hasMore: false });

beforeEach(() => {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('document', { hidden: false });
  mocks.api.mockReset().mockImplementation(async (path: string) => path.startsWith('/v1/dm/threads?')
    ? { threads: [], unread: 0 } : history([]));
  mocks.setMailUnread.mockReset();
  mocks.requestId.mockReset().mockReturnValue('client-id-0001');
  seat.value = onSeat('coo-viewer-test', 'hall');
});

afterEach(() => {
  seat.value = null;
  vi.unstubAllGlobals();
});

describe('网页私聊状态', () => {
  it('自动补拉更新会话排序和角标时保留已展开的分页', async () => {
    const rows = Array.from({ length: 52 }, (_, index) => ({ peer: 'contact-' + index }));
    const first = rows.slice(0, 50);
    const more = rows.slice(50);
    mocks.api.mockResolvedValueOnce({ threads: first, unread: 0, next: 'page-2' });
    await dm.loadThreads();
    mocks.api.mockResolvedValueOnce({ threads: more, unread: 0, next: null });
    await dm.loadThreads(true);
    expect(dm.threads.value).toEqual(rows);

    const reordered = [rows[51], ...rows.slice(0, 51)];
    mocks.api.mockResolvedValueOnce({ threads: reordered, unread: 1, mailUnread: 2 });
    await dm.loadThreads();
    expect(mocks.api.mock.calls.map(([path]) => path)).toEqual([
      '/v1/dm/threads?limit=50',
      '/v1/dm/threads?limit=50&before=page-2',
      '/v1/dm/threads?limit=100',
    ]);
    expect(dm.threads.value).toEqual(reordered);
    expect(dm.nextThreadPage.value).toBeNull();
    expect(dm.unread.value).toBe(1);

    dm.showArchived(true);
    await dm.loadThreads();
    expect(mocks.api).toHaveBeenLastCalledWith('/v1/dm/threads?archived=1&limit=50');
  });

  it('补拉新消息期间仍可加载更早历史，失败后重试原方向', async () => {
    mocks.api.mockResolvedValueOnce({ messages: [{ seq: 10 }], hasMore: true });
    await dm.openThread(alice);
    let finish!: (reply: object) => void;
    mocks.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const refreshing = dm.loadMessages('newer');

    mocks.api.mockRejectedValueOnce(new Error('历史暂不可用'));
    await dm.loadMessages('earlier');
    expect(dm.earlierError.value).toBe('历史暂不可用');
    expect(dm.error.value).toBe('');
    mocks.api.mockResolvedValueOnce(history([{ seq: 9 }]));
    await dm.loadMessages('earlier');
    finish(history([{ seq: 11 }]));
    await refreshing;

    const threadPath = '/v1/dm?peer=' + alice + '&limit=60';
    expect(mocks.api.mock.calls.map(([path]) => path)).toEqual([
      threadPath, threadPath + '&after=10', threadPath + '&before=10', threadPath + '&before=10',
    ]);
    expect(dm.messages.value.map((message: { seq: number }) => message.seq)).toEqual([9, 10, 11]);
    expect(dm.earlierError.value).toBe('');
    expect(dm.hasEarlier.value).toBe(false);
  });

  it('空会话先插入本地发送回执时，向前翻页仍能补齐最新页前的消息', async () => {
    const threadPath = '/v1/dm?peer=' + alice + '&limit=60';
    await dm.openThread(alice);
    dm.draft.value = '第一条';
    mocks.api.mockResolvedValueOnce({ message: { seq: 1, fromMe: true, text: '第一条' } });
    await dm.submit();
    mocks.api.mockResolvedValueOnce({
      messages: Array.from({ length: 60 }, (_, index) => ({ seq: index + 3 })),
      hasMore: true,
    });
    await dm.loadMessages('newer');
    expect(dm.hasEarlier.value).toBe(true);
    mocks.api.mockImplementation(async (path: string) => path === threadPath + '&before=3'
      ? history([{ seq: 1, fromMe: true, text: '第一条' }, { seq: 2 }]) : history([]));
    await dm.loadMessages('earlier');
    expect(mocks.api).toHaveBeenLastCalledWith(threadPath + '&before=3');
    expect(dm.messages.value.map((message: { seq: number }) => message.seq))
      .toEqual(Array.from({ length: 62 }, (_, index) => index + 1));
    expect(dm.hasEarlier.value).toBe(false);
  });

  it('再次输入相同查询时，先前搜索的回执不会覆盖新结果', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    try {
      let finish!: (reply: object) => void;
      mocks.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      dm.setQuery('小鲸');
      await vi.advanceTimersByTimeAsync(250);
      dm.setQuery('小满');
      dm.setQuery('小鲸');
      mocks.api.mockResolvedValueOnce({ people: [{ cooId: bob }] });
      await vi.advanceTimersByTimeAsync(250);
      finish({ people: [{ cooId: alice }] });
      await Promise.resolve();
      expect(dm.people.value).toEqual([{ cooId: bob }]);
    } finally {
      dm.close();
      vi.useRealTimers();
    }
  });

  it('添加搜索结果的迟到回执不覆盖后来打开的会话', async () => {
    let finish!: (reply: object) => void;
    mocks.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const adding = dm.choosePerson({ cooId: alice });
    await dm.openThread(bob);
    finish({ ok: true });
    expect(await adding).toBe(false);
    expect(dm.peer.value?.cooId).toBe(bob);
    expect(mocks.api.mock.calls.map(([path]) => path)).not.toContain('/v1/dm?peer=' + alice + '&limit=60');
  });

  it('下一次补拉会重试失败的已读确认，即使没有收到新消息', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    try {
      dm.open.value = true;
      mocks.api.mockResolvedValueOnce(history([{ seq: 10, unread: true }]));
      await dm.openThread(alice);
      mocks.api.mockRejectedValueOnce(new ApiError('暂时失败', 503));
      await dm.acknowledge([10]);
      expect(dm.messages.value[0].unread).toBe(true);
      expect(mocks.api.mock.calls.filter(([path]) => path === '/v1/dm/read')).toHaveLength(1);

      mocks.api.mockImplementation(async (path: string) => path === '/v1/dm/read'
        ? { unread: 0, mailUnread: 2 }
        : path.startsWith('/v1/dm/threads?') ? { threads: [], unread: 0, mailUnread: 2 } : history([]));
      dm.noteWhisper();
      await vi.advanceTimersByTimeAsync(300);
      expect(mocks.api.mock.calls.filter(([path]) => path === '/v1/dm/read')
        .map(([, options]) => JSON.parse(options.body))).toEqual([
        { peer: alice, seqs: [10] }, { peer: alice, seqs: [10] },
      ]);
      expect(dm.messages.value[0].unread).toBe(false);
      expect(mocks.setMailUnread).toHaveBeenLastCalledWith(2);
    } finally {
      dm.close();
      vi.useRealTimers();
    }
  });

  it('实时通知没有到达时，打开的前台私聊会补拉消息和角标', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
    const page = { hidden: false };
    vi.stubGlobal('document', page);
    try {
      const old = { seq: 4, text: '之前的消息', unread: false };
      const missed = { seq: 5, text: '通知丢失的消息', unread: true };
      let stored = false;
      mocks.api.mockImplementation(async (path: string) => {
        if (path.startsWith('/v1/dm/threads?')) {
          return { threads: [], unread: stored ? 1 : 0, mailUnread: stored ? 2 : 1 };
        }
        if (path.includes('after=4')) return history(stored ? [missed] : []);
        return history([old]);
      });
      await dm.openThread(alice);
      dm.openWindow();
      await vi.advanceTimersByTimeAsync(0);
      mocks.api.mockClear();
      stored = true; // 模拟信箱已提交，SSE 未发出这封信。
      await vi.advanceTimersByTimeAsync(29_999);
      expect(mocks.api).not.toHaveBeenCalled();
      expect(dm.messages.value).toEqual([old]);

      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.api.mock.calls.map(([path]) => path)).toEqual([
        '/v1/dm/threads?limit=50',
        '/v1/dm?peer=' + alice + '&limit=60&after=4',
      ]);
      expect(dm.messages.value).toEqual([old, missed]);
      expect(dm.unread.value).toBe(1);
      expect(mocks.setMailUnread).toHaveBeenLastCalledWith(2);

      mocks.api.mockClear();
      page.hidden = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mocks.api).not.toHaveBeenCalled();
      page.hidden = false;
      dm.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.api).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      dm.close();
      vi.useRealTimers();
    }
  });

  it('历史拉取失败时不自动标已读，成功后只递交可见序号', async () => {
    mocks.api.mockRejectedValueOnce(new Error('断线'));
    await dm.openThread(alice);
    expect(dm.error.value).toBe('断线');
    expect(mocks.api).toHaveBeenCalledTimes(1);
    mocks.api.mockResolvedValueOnce(history([
      { seq: 10, unread: true }, { seq: 11, unread: true },
    ]));
    await dm.loadMessages();
    dm.open.value = true;
    mocks.api.mockResolvedValueOnce({ unread: 1, mailUnread: 2 });
    await dm.acknowledge([10]);
    expect(JSON.parse(mocks.api.mock.calls.find(([path]) => path === '/v1/dm/read')?.[1].body))
      .toEqual({ peer: alice, seqs: [10] });
    expect(dm.messages.value.map((item: { unread?: boolean }) => item.unread)).toEqual([false, true]);
    expect(mocks.setMailUnread).toHaveBeenLastCalledWith(2);
  });

  it('不同联系人草稿隔离，同身份换厅保留，换身份清除', async () => {
    await dm.openThread(alice);
    dm.draft.value = '给 Alice';
    await dm.openThread(bob);
    expect(dm.draft.value).toBe('');
    dm.draft.value = '给 Bob';
    seat.value = onSeat('coo-viewer-test', 'room2');
    expect(dm.peer.value?.cooId).toBe(bob);
    expect(dm.draft.value).toBe('给 Bob');
    await dm.openThread(alice);
    expect(dm.draft.value).toBe('给 Alice');
    seat.value = onSeat('coo-another-test', 'room2');
    await dm.openThread(alice);
    expect(dm.draft.value).toBe('');
  });

  it('发送中防重复提交，弱网重试复用原编号且保留新草稿', async () => {
    await dm.openThread(alice);
    dm.draft.value = '第一句';
    let fail!: (error: Error) => void;
    mocks.api.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const pending = dm.submit();
    await dm.submit();
    dm.draft.value = '后一句';
    fail(new TypeError('网络中断'));
    await pending;
    expect(dm.attempt.value?.state).toBe('uncertain');
    expect(mocks.api.mock.calls.filter(([path]) => path === '/v1/dm')).toHaveLength(1);

    mocks.api.mockResolvedValueOnce({ message: { seq: 12, fromMe: true, text: '第一句' } });
    await dm.submit(true);
    const requests = mocks.api.mock.calls.filter(([path]) => path === '/v1/dm')
      .map(([, options]) => JSON.parse(options.body));
    expect(requests).toEqual([
      { to: alice, text: '第一句', requestId: 'client-id-0001' },
      { to: alice, text: '第一句', requestId: 'client-id-0001' },
    ]);
    expect(dm.draft.value).toBe('后一句');
    expect(dm.attempt.value).toBeUndefined();
    expect(dm.messages.value.map((message: { seq: number }) => message.seq)).toEqual([12]);
  });

  it.each([
    { switchedAccount: false, scenario: '回到同一会话后立即显示已送达的消息' },
    { switchedAccount: true, scenario: '换账号后不会看到旧账号的发送回执' },
  ])('发送请求在途时，$scenario', async ({ switchedAccount }) => {
    await dm.openThread(alice);
    dm.draft.value = '正在发送';
    let finish!: (reply: object) => void;
    mocks.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = dm.submit();
    await dm.openThread(bob);
    if (switchedAccount) seat.value = onSeat('coo-another-test', 'hall');
    await dm.openThread(alice);
    expect(dm.messages.value).toEqual([]);
    expect(dm.sent.value).toBe(false);

    const message = { seq: 12, text: '正在发送', fromMe: true };
    finish({ message });
    await pending;
    expect(dm.messages.value).toEqual(switchedAccount ? [] : [message]);
    expect(dm.sent.value).toBe(!switchedAccount);
  });

  it('在途已读结束后提交下一屏及另一个会话的可见序号', async () => {
    dm.open.value = true;
    await dm.openThread(alice);
    let finish!: (reply: object) => void;
    const response = new Promise<object>(resolve => { finish = resolve; });
    const reads: Array<{ peer: string; seqs: number[] }> = [];
    mocks.api.mockImplementation(async (path: string, options?: { body: string }) => {
      if (path === '/v1/dm/read') {
        reads.push(JSON.parse(options!.body));
        if (reads.length === 1) return response;
        return { unread: 0, mailUnread: 0 };
      }
      return path.startsWith('/v1/dm/threads?') ? { threads: [], unread: 0 } : history([]);
    });
    const draining = dm.acknowledge([10]);
    void dm.acknowledge([10, 11]);
    await dm.openThread(bob);
    void dm.acknowledge([25]);
    expect(reads).toEqual([{ peer: alice, seqs: [10] }]);

    finish({ unread: 2, mailUnread: 3 });
    await draining;
    expect(reads).toEqual([
      { peer: alice, seqs: [10] },
      { peer: alice, seqs: [11] },
      { peer: bob, seqs: [25] },
    ]);
    expect(dm.unread.value).toBe(0);
    expect(mocks.setMailUnread).toHaveBeenLastCalledWith(0);
  });

  it('换账号时丢弃旧账号排队的已读和迟到回执', async () => {
    dm.open.value = true;
    await dm.openThread(alice);
    let finish!: (reply: object) => void;
    const response = new Promise<object>(resolve => { finish = resolve; });
    mocks.api.mockImplementationOnce(() => response);
    const draining = dm.acknowledge([10]);
    void dm.acknowledge([11]);
    seat.value = onSeat('coo-another-test', 'hall');
    finish({ unread: 50, mailUnread: 55 });
    await draining;
    expect(mocks.api.mock.calls.filter(([path]) => path === '/v1/dm/read')).toHaveLength(1);
    expect(dm.unread.value).toBe(0);
    expect(mocks.setMailUnread).not.toHaveBeenCalled();
  });

  it('放弃待确认发送后保留新草稿，可以继续发送', async () => {
    await dm.openThread(alice);
    dm.draft.value = '可能送达的消息';
    mocks.api.mockRejectedValueOnce(new TypeError('网络中断'));
    await dm.submit();
    dm.draft.value = '新的草稿';
    mocks.api.mockRejectedValueOnce(new ApiError('没有这个人', 404));
    await dm.submit(true);
    expect(dm.attempt.value?.state).toBe('uncertain');
    dm.abandonAttempt();
    expect(dm.attempt.value).toBeUndefined();
    expect(dm.draft.value).toBe('新的草稿');

    mocks.requestId.mockReturnValueOnce('client-id-0002');
    mocks.api.mockResolvedValueOnce({ message: { seq: 18, fromMe: true, text: '新的草稿' } });
    await dm.submit();
    const requests = mocks.api.mock.calls.filter(([path]) => path === '/v1/dm')
      .map(([, options]) => JSON.parse(options.body).requestId);
    expect(requests).toEqual(['client-id-0001', 'client-id-0001', 'client-id-0002']);
    expect(dm.sent.value).toBe(true);
  });

  it('大厅匹配重载后保留同身份的草稿和发送编号，换账号时清除', async () => {
    const contents = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => contents.get(key) ?? null,
      setItem: (key: string, value: string) => contents.set(key, value),
      removeItem: (key: string) => contents.delete(key),
    });
    await dm.openThread(alice);
    dm.draft.value = '可能已送达';
    mocks.api.mockRejectedValueOnce(new TypeError('断线'));
    await dm.submit();
    dm.draft.value = '继续聊';
    await dm.openThread(bob);
    dm.draft.value = '给 Bob';

    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'parlor-play-v1'
        ? JSON.stringify(onSeat('coo-viewer-test', 'matched-room')) : null,
    });
    vi.resetModules();
    const reloaded = await import(dmPath);
    const { seat: newSeat } = await import(sessionPath);
    expect(newSeat.value?.room).toBe('matched-room');
    await reloaded.openThread(alice);
    expect(reloaded.draft.value).toBe('继续聊');
    expect(reloaded.attempt.value).toMatchObject({ text: '可能已送达', requestId: 'client-id-0001', state: 'uncertain' });
    mocks.api.mockResolvedValueOnce({ message: { seq: 1, fromMe: true, text: '可能已送达' } });
    await reloaded.submit(true);
    const requests = mocks.api.mock.calls.filter(([path]) => path === '/v1/dm')
      .map(([, options]) => JSON.parse(options.body).requestId);
    expect(requests).toEqual(['client-id-0001', 'client-id-0001']);
    expect(reloaded.draft.value).toBe('继续聊');
    await reloaded.openThread(bob);
    expect(reloaded.draft.value).toBe('给 Bob');

    newSeat.value = onSeat('coo-another-test', 'matched-room');
    await reloaded.openThread(alice);
    expect(reloaded.draft.value).toBe('');
    expect(reloaded.attempt.value).toBeUndefined();
    expect(contents.size).toBe(0);
  });
});
