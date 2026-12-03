import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The Node typecheck intentionally excludes DOM libraries; Vite handles the browser modules.
const sessionPath = '../web-src/stores/session.ts';
const dmPath = '../web-src/stores/dm.ts';
const { seat } = await import(sessionPath);
const dm = await import(dmPath);

const mocks = vi.hoisted(() => ({ api: vi.fn(), setMailUnread: vi.fn() }));
vi.mock('../web-src/api/client.ts', () => ({
  api: mocks.api,
  ApiError: class extends Error { status = 400; },
}));
vi.mock('../web-src/stores/mail.ts', () => ({ setUnread: mocks.setMailUnread }));
vi.mock('../web-src/stores/parlor.ts', () => ({ newRequestId: () => 'client-id-0001' }));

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
  seat.value = onSeat('coo-viewer-test', 'hall');
});

afterEach(() => {
  seat.value = null;
  vi.unstubAllGlobals();
});

describe('网页私聊状态', () => {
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
});
