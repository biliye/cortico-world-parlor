import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { PARLOR } from '../../src/definition.ts';
import type { ParlorConfigSection } from '../../src/config.ts';
import { LocalHistory } from '../../src/local-history.ts';
import { IDENTITY_FILE, loadOrCreateIdentity } from '../../src/client/identity.ts';
import { DIVINATION_COINS_REQUEST, DIVINATION_REQUEST } from '../../src/protocol/divination-protocol.ts';
import { ParlorClient, ParlorHttpError } from '../../src/client/client.ts';
import { historySyncEvent, type HistorySyncEvent } from '../../src/protocol/history-sync.ts';
import type { ParentMailView } from '../../src/protocol/mail.ts';
import type { RoomEvent } from '../../src/protocol/protocol.ts';
import { FakeHost } from '../helpers/fake-host.ts';
import { toolForOperation } from '../helpers/tool-operations.ts';

const event = (seq: number): HistorySyncEvent => ({ seq, ts: seq, type: 'parlor.say', from: 'friend', text: `消息${seq}` });
const mail = (seq: number): ParentMailView => ({
  id: String(seq), seq, ts: seq, room: 'lobby', kind: 'whisper', fromName: '阿岚', fromMe: false, text: '私信' + seq,
});
let dir: string;
let world: ReturnType<typeof PARLOR.create> | undefined;
let ctx: ReturnType<typeof fakeWorldContext<ParlorConfigSection>>;
let source: Record<string, HistorySyncEvent[]>;
let receive: (event: RoomEvent) => void;

const idle = async () => {
  for (let i = 0; i < 100; i++) {
    const info = await world!.webUi!().invoke!('history', 'info', []) as { syncing: boolean };
    if (!info.syncing) return;
  }
  throw new Error('补档未完成');
};
const start = async () => { world = PARLOR.create(ctx); await world.start(new FakeHost()); await idle(); };
const tick = async () => { await vi.advanceTimersByTimeAsync(60_000); await idle(); };
const info = async () => world!.webUi!().invoke!('history', 'info', []) as Promise<{ count: number; error: string }>;

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'parlor-history-sync-'));
  ctx = fakeWorldContext(PARLOR, { scratchDir: dir });
  ctx.cfg.serverUrl = 'http://127.0.0.1:8790'; ctx.cfg.room = 'lobby'; ctx.cfg.seatName = '孩子';
  ctx.secret = key => ({ PARLOR_SEAT_TOKEN: 'seat-token', PARLOR_INVITE_CODE: 'inv' }[key] ?? '');
  vi.spyOn(ParlorClient.prototype, 'initializeIdentity').mockResolvedValue(true);
  vi.spyOn(ParlorClient.prototype, 'location').mockResolvedValue({ room: 'lobby', seat: null });
  vi.spyOn(ParlorClient.prototype, 'snapshot').mockResolvedValue({
    id: 'lobby', seat: { id: 'mine', name: '孩子', kind: 'pet', tier: 'full', joinedAt: 1 },
    seats: [], latest: 0, now: Date.now(), at: '', events: [], maxSeats: 30,
  });
  vi.spyOn(ParlorClient.prototype, 'stream').mockImplementation(async (_token, _since, callback, signal, _room, onOpen) => {
    receive = callback; onOpen?.();
    await new Promise<void>(resolve => { if (signal?.aborted) resolve(); else signal?.addEventListener('abort', () => resolve(), { once: true }); });
  });
  vi.spyOn(ParlorClient.prototype, 'messageHistory').mockResolvedValue({ items: [], seats: [{ id: 'old-mine', room: 'other' }] });
  vi.spyOn(ParlorClient.prototype, 'support').mockResolvedValue({ announcements: [] });
  source = { lobby: [], other: [] };
  vi.spyOn(ParlorClient.prototype, 'historySync').mockImplementation(async (room, after = 0, limit = 200) => {
    const remaining = source[room].filter(item => item.seq > after);
    return { events: remaining.slice(0, limit), more: remaining.length > limit };
  });
});

afterEach(async () => {
  await world?.stop(); world = undefined;
  vi.restoreAllMocks(); vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('本机档案增量补档', () => {
  it('不依赖原文模板，实时、轻量回放、信箱补收都保留通知类型', async () => {
    const { cooId } = loadOrCreateIdentity(join(ctx.dataDir, IDENTITY_FILE));
    const notice = (seq: number, action?: string) => ({
      ...event(seq), type: 'parlor.whisper', from: 'system',
      data: { mail: { seq, ts: seq, room: 'divination', action } },
    });
    source.lobby = [historySyncEvent(notice(1, DIVINATION_REQUEST))];
    await start();
    receive({ ...notice(2, DIVINATION_COINS_REQUEST), scope: { kind: 'seat', seatId: 'mine' } });
    receive({ ...notice(3), scope: { kind: 'seat', seatId: 'mine' } });
    vi.mocked(ParlorClient.prototype.messageHistory).mockResolvedValue({
      items: [{ ...mail(3), action: DIVINATION_REQUEST }], seats: [],
    });
    await tick();
    await world!.stop();
    const disk = new LocalHistory(ctx.dataDir, ctx.cfg.serverUrl, cooId);
    try {
      expect(disk.query().messages.map(m => m.text)).toEqual(['消息3', '消息2', '消息1']);
      expect(disk.query({}, true, 'mail').messages.map(m => m.text)).toEqual([
        expect.stringContaining('正在等解签'), expect.stringContaining('正在等解卦'), expect.stringContaining('正在等解签'),
      ]);
    } finally { disk.close(); }
  });

  it.each([false, true])('首次信箱失败仍落盘，席位恢复后无需重拉即可纠正方向（重启=%s）', async restart => {
    source.lobby = [
      { ...event(1), from: 'previous', data: { name: '孩子' } },
      { ...event(2), from: 'other-seat', data: { name: '孩子' } },
      { ...event(3), from: 'system', data: { actorSeatId: 'previous', actorName: '孩子' } },
    ];
    const mailbox = vi.mocked(ParlorClient.prototype.messageHistory);
    mailbox.mockRejectedValue(new ParlorHttpError(503, '暂时不可用'));
    await start();
    expect(await info()).toMatchObject({ count: 3, error: expect.stringContaining('暂时不可用') });
    await tick();
    expect((await info()).count).toBe(3);
    mailbox.mockResolvedValue({ items: [], seats: [
      { id: 'previous', room: 'lobby' }, { id: 'other-seat', room: 'other' },
    ] });
    const sync = vi.mocked(ParlorClient.prototype.historySync);
    sync.mockClear();
    // 清空上游正文，排除重新下载或回放带来的纠正。
    source.lobby = [];
    if (restart) { await world!.stop(); await start(); } else await tick();
    expect(sync.mock.calls.filter(([room]) => room === 'lobby')).toEqual([['lobby', 3]]);
    const query = (args: object) => world!.webUi!().invoke!('history', 'query', [args]);
    expect(await query({ conversation: true, direction: 'sent' })).toMatchObject({
      messages: [{ text: '消息3' }, { text: '消息1' }],
    });
    expect(await query({ direction: 'received' })).toMatchObject({ messages: [{ text: '消息2' }] });
  });

  it('完整启动快照里的厅名写入连接确认后的档案，不额外读取快照', async () => {
    vi.mocked(ParlorClient.prototype.snapshot).mockResolvedValueOnce({
      id: 'lobby', name: '月光茶室', seat: { id: 'mine', name: '孩子', kind: 'pet', tier: 'full', joinedAt: 1 },
      seats: [], latest: 0, now: Date.now(), at: '', events: [], maxSeats: 30,
    });
    await start();
    receive({ ...event(1), scope: { kind: 'room' } });
    expect(await info()).toMatchObject({ rooms: ['lobby'], roomNames: { lobby: '月光茶室' } });
    expect(ParlorClient.prototype.snapshot).toHaveBeenCalledTimes(1);
  });

  it('先调取旧厅回放再补齐历史席位，发言按发出筛选且保留调取回执', async () => {
    const mine = { ...event(7), from: 'old-mine', data: { name: '孩子' } };
    source.other = [mine, event(8)];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(ParlorClient.prototype.messageHistory).mockImplementationOnce(async () => {
      await pending;
      return { items: [], seats: [{ id: 'old-mine', room: 'other' }] };
    });
    vi.spyOn(ParlorClient.prototype, 'replayAsIdentity').mockResolvedValue({
      room: 'other', latest: 8, now: 10, at: '', retentionDays: 7, older: false,
      events: source.other.map(item => ({ ...item, at: '12:00' })),
    });
    world = PARLOR.create(ctx);
    try {
      await world.start(new FakeHost());
      const result = await toolForOperation(world, 'parlor_replay').handler({ room: 'other' }, {} as never);
      expect(result).toContain('消息7');
      expect(ParlorClient.prototype.historySync).not.toHaveBeenCalled();
    } finally { release(); }
    await idle();
    expect(ParlorClient.prototype.historySync).toHaveBeenCalledWith('other', 0);
    const query = (direction?: string) => world!.webUi!().invoke!('history', 'query',
      [{ conversation: true, room: 'other', direction, limit: 200 }]);
    expect(await query()).toMatchObject({ messages: [{ id: 'event:other:8' }, { id: 'event:other:7' }] });
    expect(await query('sent')).toMatchObject({ messages: [{ text: '消息7', direction: 'sent', delivery: 'lookup' }] });
    expect(await query('received')).toMatchObject({ messages: [{ text: '消息8', direction: 'received' }] });
  });

  it('首次跨页补齐；每厅独立游标，空轮询与重启不重下已有正文，实时消息去重', async () => {
    source.lobby = Array.from({ length: 205 }, (_, i) => event(i + 1)); source.other = [event(7)];
    await start();
    expect((await info()).count).toBe(206);
    expect(vi.mocked(ParlorClient.prototype.historySync).mock.calls).toEqual([['lobby', 0], ['lobby', 200], ['other', 0]]);
    vi.mocked(ParlorClient.prototype.historySync).mockClear();
    await tick();
    expect(vi.mocked(ParlorClient.prototype.historySync).mock.calls).toEqual([['lobby', 205], ['other', 7]]);
    source.lobby.push(event(206), event(207));
    receive({ ...event(207), scope: { kind: 'room' } });
    await tick();
    expect((await info()).count).toBe(208);
    await world!.stop(); vi.mocked(ParlorClient.prototype.historySync).mockClear(); await start();
    expect(vi.mocked(ParlorClient.prototype.historySync).mock.calls).toEqual([['lobby', 207], ['other', 7]]);
    expect((await info()).count).toBe(208);
  });

  it('第二页网络失败后从已落盘的第一页末尾续传，不跳过缺口', async () => {
    const sync = vi.mocked(ParlorClient.prototype.historySync);
    sync.mockResolvedValueOnce({ events: Array.from({ length: 200 }, (_, i) => event(i + 1)), more: true })
      .mockRejectedValueOnce(new ParlorHttpError(503, '稍后重试'));
    await start();
    expect((await info()).count).toBe(200); expect((await info()).error).toContain('稍后重试');
    source.lobby = [event(201), event(202)]; sync.mockClear(); await tick();
    expect(sync.mock.calls[0]).toEqual(['lobby', 200]);
    expect((await info()).count).toBe(202); expect((await info()).error).toBe('');
  });

  it('网关升级后用独立游标追回被旧游标跳过的信，重启后继续增量补档', async () => {
    let upgraded = false;
    let busy = false;
    let seqs = [2, 3];
    const sync = vi.mocked(ParlorClient.prototype.messageHistory).mockImplementation(async (_token, after = 0, stableAfter) => ({
      seats: [],
      ...(upgraded ? { stableCursor: true as const } : {}),
      ...(busy ? { deferred: true as const } : {}),
      items: busy ? [] : seqs.filter(seq => seq > (upgraded ? stableAfter ?? after : after)).map(mail),
    }));
    await start();
    expect((await info()).count).toBe(2);
    upgraded = true;
    seqs = [1, 2, 3, 4];
    busy = true;
    await tick();
    expect((await info()).count).toBe(2);
    expect((await info()).error).toContain('稍后自动补收');
    busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await idle();
    expect((await info()).count).toBe(4);
    expect((await info()).error).toBe('');
    expect(sync.mock.calls.map(([, after, stableAfter]) => [after, stableAfter])).toEqual([[0, 0], [3, 0], [3, 0]]);

    await world!.stop();
    await start();
    expect(sync.mock.lastCall?.slice(1)).toEqual([4, 4]);
    expect((await info()).count).toBe(4);
    upgraded = false;
    seqs.push(5);
    await tick();
    expect((await info()).count).toBe(5);
    upgraded = true;
    await tick();
    expect(sync.mock.lastCall?.slice(1)).toEqual([5, 4]);
    expect((await info()).count).toBe(5);
  });

  it('信箱退避只重试邮件，三个客厅和说书档案按原间隔补收', async () => {
    vi.mocked(ParlorClient.prototype.initializeIdentity).mockImplementation(async function (this: ParlorClient) {
      this.storySupported = true;
      return true;
    });
    vi.spyOn(ParlorClient.prototype, 'inbox').mockResolvedValue({});
    vi.spyOn(ParlorClient.prototype, 'storyNotice').mockResolvedValue({ now: 0, queued: false, readyUntil: null, round: null });
    const stories = vi.spyOn(ParlorClient.prototype, 'storyHistory').mockResolvedValue({ rounds: [], next: null });
    const rooms = vi.mocked(ParlorClient.prototype.historySync);
    source.third = [];
    let deferred = true;
    const sync = vi.mocked(ParlorClient.prototype.messageHistory).mockImplementation(async (_token, _after, stableAfter) => ({
      stableCursor: true,
      seats: [{ id: 'old-mine', room: 'other' }, { id: 'older-mine', room: 'third' }],
      ...(deferred ? { deferred: true as const } : {}),
      items: deferred || stableAfter === 1 ? [] : [mail(1)],
    }));

    await start();
    expect(rooms.mock.calls.map(([room]) => room)).toEqual(['lobby', 'other', 'third']);
    expect(stories).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await idle();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(rooms).toHaveBeenCalledTimes(3);
    expect(stories).toHaveBeenCalledTimes(1);

    deferred = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await idle();
    expect(sync).toHaveBeenCalledTimes(3);
    expect((await info()).count).toBe(1);
    await vi.advanceTimersByTimeAsync(57_000);
    await idle();
    expect(sync).toHaveBeenCalledTimes(4);
    expect(rooms).toHaveBeenCalledTimes(6);
    expect(stories).toHaveBeenCalledTimes(2);
  });

  it.each(['legacy', 'stable'])('信箱补档拒绝无效游标的整页，随后从原游标重试（%s）', async protocol => {
    const page = (seqs: number[]) => ({
      seats: [],
      ...(protocol === 'stable' ? { stableCursor: true as const } : {}),
      items: seqs.map(mail),
    });
    const sync = vi.mocked(ParlorClient.prototype.messageHistory).mockResolvedValue(page([1, 2]));
    await start();
    expect((await info()).count).toBe(2);

    sync.mockResolvedValue(page([3, 4]))
      .mockResolvedValueOnce(page([...Array.from({ length: 199 }, (_, i) => i + 3), 2]));
    await tick();
    expect((await info()).count).toBe(2);
    expect((await info()).error).toContain('无效的历史游标');
    const cursors = protocol === 'stable' ? [2, 2] : [2, 0];
    expect(sync.mock.calls.map(([, after, stableAfter]) => [after, stableAfter])).toEqual([[0, 0], cursors]);

    await tick();
    expect(sync.mock.lastCall?.slice(1)).toEqual(cursors);
    expect((await info()).count).toBe(4);
    expect((await info()).error).toBe('');
  });

  it('主动退厅后继续按身份补档，重启时不用入座即可续传', async () => {
    const seat = { id: 'mine', name: '孩子', kind: 'pet' as const, tier: 'full' as const, joinedAt: 1 };
    vi.spyOn(ParlorClient.prototype, 'location').mockResolvedValue({ room: 'lobby', seat });
    const leave = vi.spyOn(ParlorClient.prototype, 'leaveSeat').mockResolvedValue({ ok: true, left: true });
    const seqs = [1];
    const sync = vi.mocked(ParlorClient.prototype.messageHistory).mockImplementation(async (_token, _after, stableAfter = 0) => ({
      seats: [{ id: seat.id, room: 'lobby' }],
      stableCursor: true,
      items: seqs.filter(seq => seq > stableAfter).map(mail),
    }));
    await start();
    expect((await info()).count).toBe(1);
    const tool = world!.tools().find(item => item.name === 'parlor_room')!;
    expect(await tool.handler({ op: 'leave' }, {} as never)).toContain('已离开客厅');
    expect(leave).toHaveBeenCalledWith(seat.id);

    seqs.push(2);
    await tick();
    expect(sync.mock.lastCall).toEqual(['', 1, 1]);
    expect((await info()).count).toBe(2);

    await world!.stop();
    seqs.push(3);
    await start();
    expect(sync.mock.lastCall).toEqual(['', 2, 2]);
    expect((await info()).count).toBe(3);
    expect(ParlorClient.prototype.snapshot).toHaveBeenCalledTimes(1);
  });

  it('一页内写盘失败不推进该页游标，重试不会重复或漏消息', async () => {
    source.lobby = [event(1), event(2), event(3)];
    const append = LocalHistory.prototype.append;
    let fail = true;
    vi.spyOn(LocalHistory.prototype, 'append').mockImplementation(function (this: LocalHistory, message) {
      if (message.id === 'event:lobby:2' && fail) { fail = false; throw new Error('磁盘暂时不可写'); }
      return append.call(this, message);
    });
    await start();
    expect((await info()).count).toBe(1);
    vi.mocked(ParlorClient.prototype.historySync).mockClear(); await tick();
    expect(vi.mocked(ParlorClient.prototype.historySync).mock.calls[0]).toEqual(['lobby', 0]);
    expect((await info()).count).toBe(3);
  });

  it('旧网关404后兼容回放；暂时性500不切回高流量回放', async () => {
    const sync = vi.mocked(ParlorClient.prototype.historySync).mockRejectedValueOnce(new ParlorHttpError(500, '暂时故障'));
    const replay = vi.spyOn(ParlorClient.prototype, 'replayAsIdentity').mockResolvedValue({
      room: 'lobby', latest: 0, now: 1, at: '', retentionDays: 7, events: [], older: false,
    });
    await start(); expect(replay).not.toHaveBeenCalled();
    sync.mockRejectedValueOnce(new ParlorHttpError(404, '没有这个接口')); await tick();
    expect(replay).toHaveBeenCalledTimes(2);
    sync.mockClear(); await tick();
    expect(sync).not.toHaveBeenCalled(); expect(replay).toHaveBeenCalledTimes(4);
  });

  it('分页不前进时失败退出，不无限循环', async () => {
    vi.mocked(ParlorClient.prototype.historySync).mockResolvedValueOnce({ events: [], more: true });
    await start(); expect((await info()).error).toContain('分页没有前进');
  });

  it('轻量事件保留收发与私聊去重字段，剔除游戏数据；正文大小不随手牌副本增长', () => {
    const original = { ...event(1), data: {
      actorSeatId: 'old-mine', actorName: '我', name: '名称', to: '朋友',
      mail: { seq: 77, ts: 10, room: 'other', unused: '无关' },
      table: { speeches: '长篇发言'.repeat(20_000) }, cards: ['A'],
    } };
    const compact = historySyncEvent(original);
    expect(compact.data).toEqual({ actorSeatId: 'old-mine', actorName: '我', name: '名称', to: '朋友', mail: { seq: 77, ts: 10, room: 'other' } });
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(400);
    expect(Buffer.byteLength(JSON.stringify(original))).toBeGreaterThan(200_000);
  });
});
