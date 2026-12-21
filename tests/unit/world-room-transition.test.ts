import { toolForOperation } from '../helpers/tool-operations.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import type { ParlorConfigSection } from '../../src/config.ts';
import { PARLOR } from '../../src/definition.ts';
import { ParlorClient, ParlorHttpError } from '../../src/client/client.ts';
import type { RoomSnapshot, Seat, SelfTableState, SwitchResponse } from '../../src/protocol/protocol.ts';
import type { TableEntryResult } from '../../src/protocol/table-discovery-protocol.ts';
import { FakeHost } from '../helpers/fake-host.ts';

type StreamArgs = Parameters<ParlorClient['stream']>;
let streams: Array<{ args: StreamArgs; reject: (error: Error) => void }>;
let scratch: string;
let dataDir: string;
let config: ParlorConfigSection;
let world: ReturnType<typeof PARLOR.create>;
let host: FakeHost;
let secrets: Record<string, string>;
const oldSeat: Seat = { id: 'old-seat', name: '小满', kind: 'pet', tier: 'full', joinedAt: 1 };
const newSeat: Seat = { ...oldSeat, id: 'new-seat' };
const snap = (room: string, seat: Seat): RoomSnapshot => ({
  id: room, seat, seats: [seat], latest: 10, now: Date.now(), at: '测试时刻', events: [], maxSeats: 30,
});
const moved: SwitchResponse = { ok: true, room: 'target', seat: newSeat, token: 'new-token', leaveSeq: 10, joinSeq: 10 };
const entered: TableEntryResult = {
  ok: true, matched: true, room: moved.room, roomName: '打牌厅', seat: newSeat, token: moved.token,
  tableId: 't-gomoku', revision: 7, seq: 11, joinSeq: moved.joinSeq,
};
const tableLink = '/play?room=target&view=table&table=t-gomoku';
const readGatewaySnapshot = ParlorClient.prototype.snapshot;
const snapshotBusy = (retryAfter = '0') => new ParlorHttpError(429, '客厅快照请求较多，请稍后重试', 'rate_limited', retryAfter);
const tableState: SelfTableState = {
  ok: true, seat: oldSeat, seq: 10,
  table: { id: 'my-table', game: 'ddz', status: 'playing', host: oldSeat.id, label: '斗地主', text: '桌面', revision: 7 },
  tablePrivate: { seat: oldSeat.id, tableId: 'my-table', game: 'ddz', revision: 7, text: '我的手牌' },
  mailUnread: 2,
};
const supportSelfTable = () => vi.mocked(ParlorClient.prototype.initializeIdentity)
  .mockImplementationOnce(async function(this: ParlorClient) {
    this.selfTableSupported = true;
    return true;
  });
const call = async (name: string, args: Record<string, unknown>) => {
  const result = await toolForOperation(world, name)!.handler(args, {} as ToolCallContext);
  return typeof result === 'string' ? result : result.text;
};

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'parlor-room-transition-'));
  streams = [];
  secrets = { PARLOR_SEAT_TOKEN: 'old-token', PARLOR_INVITE_CODE: 'inv' };
  const ctx = fakeWorldContext(PARLOR, { scratchDir: scratch });
  dataDir = ctx.dataDir;
  config = ctx.cfg;
  ctx.cfg.serverUrl = 'http://127.0.0.1:8790';
  ctx.cfg.room = 'lobby';
  ctx.cfg.seatName = oldSeat.name;
  ctx.secret = name => secrets[name] ?? '';
  ctx.storeSecret = (name, value) => { secrets[name] = value; };
  vi.spyOn(ParlorClient.prototype, 'initializeIdentity').mockResolvedValue(true);
  vi.spyOn(ParlorClient.prototype, 'location').mockImplementation(async token => ({
    room: token === 'old-token' ? 'lobby' : 'target',
    seat: token === 'old-token' ? oldSeat : newSeat,
  }));
  vi.spyOn(ParlorClient.prototype, 'snapshot').mockImplementation(async (_token, _since, _limit, room) =>
    snap(room ?? 'lobby', room === 'target' ? newSeat : oldSeat));
  vi.spyOn(ParlorClient.prototype, 'switchTo').mockResolvedValue(moved);
  vi.spyOn(ParlorClient.prototype, 'stream').mockImplementation(async (...args) => {
    await new Promise<void>((resolve, reject) => {
      streams.push({ args, reject });
      const abort = () => reject(new ParlorHttpError(401, '旧厅令牌已失效'));
      if (args[3]?.aborted) abort();
      else args[3]?.addEventListener('abort', abort, { once: true });
    });
  });
  world = PARLOR.create(ctx);
  host = new FakeHost();
});

afterEach(async () => {
  await world?.stop();
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

describe('启动首屏快照', () => {
  it.each([
    { room: 'hall', capable: true, saved: undefined, waitForJoin: true, attempts: 3 },
    { room: 'hall', capable: false, saved: undefined, waitForJoin: undefined, attempts: 8 },
    { room: 'lobby', capable: true, saved: 'hall', waitForJoin: undefined, attempts: 8 },
  ])('配置为 $room、网关能力 $capable 时使用 $attempts 次入座预算', async ({
    room, capable, saved, waitForJoin, attempts,
  }) => {
    config.room = room;
    delete secrets.PARLOR_SEAT_TOKEN;
    if (saved) secrets.PARLOR_CURRENT_ROOM = saved;
    if (capable) supportSelfTable();
    const busy = new ParlorHttpError(429, '入座请求较多，请稍后重试', 'rate_limited', '0');
    const joinRoom = vi.spyOn(ParlorClient.prototype, 'join').mockRejectedValue(busy);

    await expect(world.start(host)).rejects.toBe(busy);

    expect(joinRoom).toHaveBeenCalledTimes(attempts);
    expect(joinRoom.mock.calls.every(([, body, target, signal]) =>
      body.waitForJoin === waitForJoin && target === (saved ?? room) && signal instanceof AbortSignal)).toBe(true);
    expect(streams).toHaveLength(0);
  });

  it('HTTP 长候位为 80 秒，普通入座仍为 15 秒', async () => {
    const client = new ParlorClient('http://127.0.0.1:8790');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ ...moved, ownerToken: '', maxSeats: 30 }));

    await client.join('inv', { name: oldSeat.name, waitForJoin: true }, 'hall', new AbortController().signal);
    await client.join('inv', { name: oldSeat.name }, 'lobby');

    expect(timeout.mock.calls).toEqual([[80_000], [15_000]]);
  });

  it('新入座遇到网关队列 429，按 Retry-After 加抖动补发原请求', async () => {
    supportSelfTable();
    delete secrets.PARLOR_SEAT_TOKEN;
    vi.spyOn(Math, 'random').mockReturnValue(0.3);
    vi.spyOn(ParlorClient.prototype, 'selfTable')
      .mockResolvedValue({ ok: true, seat: newSeat, seq: moved.joinSeq, table: null, tablePrivate: null });
    const realFetch = globalThis.fetch;
    const requests: { sentAt: number; body: RequestInit['body'] }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (new URL(String(input)).pathname !== '/v1/rooms/lobby/join') return realFetch(input, options);
      requests.push({ sentAt: performance.now(), body: options?.body });
      if (requests.length === 1) {
        return Response.json({ code: 'rate_limited', error: '入座请求较多，请稍后重试' },
          { status: 429, headers: { 'Retry-After': '1' } });
      }
      return Response.json({ ...moved, ownerToken: '', maxSeats: 30 });
    });

    await world.start(host);

    expect(requests).toHaveLength(2);
    expect(requests[1].body).toBe(requests[0].body);
    expect(requests[1].sentAt - requests[0].sentAt).toBeGreaterThanOrEqual(1250);
    expect(secrets.PARLOR_SEAT_TOKEN).toBe(moved.token);
    expect(streams[0].args.slice(0, 2)).toEqual([moved.token, moved.joinSeq]);
  });

  it.each([undefined, 'identity_quota'])('入座的其他 429（%s）不重试', async code => {
    delete secrets.PARLOR_SEAT_TOKEN;
    const quota = new ParlorHttpError(429, '身份请求太频繁', code, '0');
    const joinRoom = vi.spyOn(ParlorClient.prototype, 'join').mockRejectedValue(quota);

    await expect(world.start(host)).rejects.toBe(quota);

    expect(joinRoom).toHaveBeenCalledOnce();
    expect(secrets.PARLOR_SEAT_TOKEN).toBeUndefined();
    expect(streams).toHaveLength(0);
  });

  it('停用取消入座重试，并将中止信号传给 HTTP 请求', async () => {
    config.room = 'hall';
    supportSelfTable();
    delete secrets.PARLOR_SEAT_TOKEN;
    const realFetch = globalThis.fetch;
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (new URL(String(input)).pathname !== '/v1/rooms/hall/join') return realFetch(input, options);
      signals.push(options?.signal);
      return Response.json({ code: 'rate_limited', error: '入座请求较多，请稍后重试' },
        { status: 429, headers: { 'Retry-After': '5' } });
    });
    const starting = expect(world.start(host)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(signals).toHaveLength(1));

    await world.stop();
    await starting;

    expect(signals[0]?.aborted).toBe(true);
    expect(signals).toHaveLength(1);
    expect(secrets.PARLOR_SEAT_TOKEN).toBeUndefined();
    expect(streams).toHaveLength(0);
  });

  it('新席按回执直接接流并显示未读，不查完整快照或桌况', async () => {
    supportSelfTable();
    delete secrets.PARLOR_SEAT_TOKEN;
    vi.spyOn(ParlorClient.prototype, 'join').mockResolvedValue({ ...moved, ownerToken: '', maxSeats: 30, mailUnread: 2 });
    const fullSnapshot = vi.mocked(ParlorClient.prototype.snapshot).mockRejectedValue(snapshotBusy());
    const read = vi.spyOn(ParlorClient.prototype, 'selfTable');

    await world.start(host);

    expect(secrets.PARLOR_SEAT_TOKEN).toBe(moved.token);
    expect(streams.map(({ args }) => [args[0], args[1], args[4]])).toEqual([[moved.token, moved.joinSeq, moved.room]]);
    expect(fullSnapshot).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(host.events.find(event => event.type === 'parlor.started')?.text).toContain('2 封未读');
    for (const seq of [11, 12]) {
      streams[0].args[2]({ seq, ts: Date.now(), type: 'parlor.say', from: 'friend', mentions: [newSeat.id],
        scope: { kind: 'room' }, text: `@小满 第 ${seq} 条消息` });
      await vi.waitFor(() => expect(host.events.some(event => event.text.includes(`第 ${seq} 条消息`))).toBe(true));
    }
  });

  it.each([[6, 6], [2000, 10]])('轻量恢复先确认专注，保存的游标 %s 以 %s 续接', async (saved, expected) => {
    supportSelfTable();
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'parlor-cursor.json'), JSON.stringify({
      version: 3, server: 'http://127.0.0.1:8790', current: 'lobby', rooms: { lobby: saved },
    }));
    const read = vi.spyOn(ParlorClient.prototype, 'selfTable').mockResolvedValue(tableState);
    const joinRoom = vi.spyOn(ParlorClient.prototype, 'join');

    await world.start(host);

    expect(read).toHaveBeenCalledWith('old-token', 'lobby', expect.any(AbortSignal), true);
    expect(ParlorClient.prototype.snapshot).not.toHaveBeenCalled();
    expect(joinRoom).not.toHaveBeenCalled();
    expect(streams.map(({ args }) => [args[0], args[1], args[4]])).toEqual([['old-token', expected, 'lobby']]);
    expect((await world.envPromptVars())?.['parlor.focus']).toBe('专注牌桌');
    expect(host.events.find(event => event.type === 'parlor.started')?.text).toContain('2 封未读');
  });

  it('滚动升级遇到旧桌况回包时沿用兼容快照', async () => {
    supportSelfTable();
    const realFetch = globalThis.fetch;
    const fetchRequest = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname !== '/v1/rooms/lobby/table') return realFetch(input, options);
      expect(url.searchParams.get('view')).toBe('self');
      expect(url.searchParams.get('includeMail')).toBe('1');
      expect(new Headers(options?.headers).get('authorization')).toBe('Bearer old-token');
      return Response.json({ ok: true, tables: [], table: null, tablePrivate: null });
    });

    await world.start(host);

    expect(fetchRequest.mock.calls.some(([input]) => String(input).includes('/table?'))).toBe(true);
    expect(ParlorClient.prototype.snapshot).toHaveBeenCalledOnce();
    expect(streams.map(({ args }) => [args[0], args[1], args[4]])).toEqual([['old-token', 10, 'lobby']]);
  });

  it('失效令牌沿用原席位续发时，用新令牌轻量恢复桌况', async () => {
    supportSelfTable();
    const read = vi.spyOn(ParlorClient.prototype, 'selfTable')
      .mockRejectedValueOnce(new ParlorHttpError(401, '席位令牌已经失效'))
      .mockResolvedValue(tableState);
    const joinRoom = vi.spyOn(ParlorClient.prototype, 'join').mockResolvedValue({
      room: 'lobby', seat: oldSeat, token: 'renewed-token', ownerToken: '', maxSeats: 30,
    });

    await world.start(host);

    expect(joinRoom).toHaveBeenCalledOnce();
    expect(read.mock.calls.map(([token, room]) => [token, room])).toEqual([
      ['old-token', 'lobby'], ['renewed-token', 'lobby'],
    ]);
    expect(ParlorClient.prototype.snapshot).not.toHaveBeenCalled();
    expect(secrets.PARLOR_SEAT_TOKEN).toBe('renewed-token');
    expect(streams.map(({ args }) => [args[0], args[1], args[4]])).toEqual([['renewed-token', 10, 'lobby']]);
    expect((await world.envPromptVars())?.['parlor.focus']).toBe('专注牌桌');
  });

  it('沿用原席位的启动快照遇到一次 429 后继续连接 SSE', async () => {
    const read = vi.mocked(ParlorClient.prototype.snapshot).mockRejectedValueOnce(snapshotBusy());
    const join = vi.spyOn(ParlorClient.prototype, 'join');

    await world.start(host);

    expect(read.mock.calls.map(([token, , , room]) => [token, room])).toEqual([
      ['old-token', 'lobby'], ['old-token', 'lobby'],
    ]);
    expect(join).not.toHaveBeenCalled();
    expect(secrets.PARLOR_SEAT_TOKEN).toBe('old-token');
    expect(streams.map(({ args }) => [args[0], args[1], args[4]])).toEqual([['old-token', 10, 'lobby']]);
  });

  it('停用会取消启动快照的 Retry-After 等待', async () => {
    const read = vi.mocked(ParlorClient.prototype.snapshot).mockRejectedValueOnce(snapshotBusy('5'));
    const starting = expect(world.start(host)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());

    await world.stop();
    await starting;

    expect(read).toHaveBeenCalledOnce();
    expect(streams).toHaveLength(0);
  });

  it.each([401, 404])('旧席位快照返回 %s 后重入座，新令牌的快照可对 429 补读', async status => {
    const read = vi.mocked(ParlorClient.prototype.snapshot)
      .mockRejectedValueOnce(new ParlorHttpError(status, '旧席位不可用'))
      .mockRejectedValueOnce(snapshotBusy());
    const join = vi.spyOn(ParlorClient.prototype, 'join').mockResolvedValue({
      room: moved.room, seat: moved.seat, token: moved.token, ownerToken: '', maxSeats: 30,
    });

    await world.start(host);

    expect(join).toHaveBeenCalledOnce();
    expect(read.mock.calls.map(([token, , , room]) => [token, room])).toEqual([
      ['old-token', 'lobby'], ['new-token', 'target'], ['new-token', 'target'],
    ]);
    expect(secrets.PARLOR_SEAT_TOKEN).toBe('new-token');
    expect(streams.map(({ args }) => [args[0], args[4]])).toEqual([['new-token', 'target']]);
  });
});

describe('轻量桌况补读', () => {
  it('SSE 回退立即重读本人桌况，忽略仍在途的旧轻量回包', async () => {
    supportSelfTable();
    const read = vi.spyOn(ParlorClient.prototype, 'selfTable').mockResolvedValueOnce(tableState);
    let finishOldRead!: (state: SelfTableState) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
      .mockResolvedValue({ ...tableState, seq: 3, table: null, tablePrivate: null });
    await world.start(host);
    const [, , receive, , , open] = streams[0].args;
    receive({ seq: 11, ts: Date.now(), type: 'parlor.table.action', from: 'system', text: '行动',
      scope: { kind: 'room' }, data: { tableId: 'my-table' } });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    open?.(3);
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
      expect((await world.envPromptVars())?.['parlor.focus']).not.toBe('专注牌桌');
    } finally {
      finishOldRead({ ...tableState, seq: 11 });
    }
    await new Promise(resolve => setImmediate(resolve));
    expect((await world.envPromptVars())?.['parlor.focus']).not.toBe('专注牌桌');
    expect(ParlorClient.prototype.snapshot).not.toHaveBeenCalled();
  });

  it('开局后轻量读取本人桌况，让下一步动作使用最新版本', async () => {
    supportSelfTable();
    const read = vi.spyOn(ParlorClient.prototype, 'selfTable')
      .mockResolvedValueOnce(tableState)
      .mockResolvedValue({ ...tableState, seq: 11, tablePrivate: { ...tableState.tablePrivate!, revision: 8 } });
    const action = vi.spyOn(ParlorClient.prototype, 'action').mockResolvedValue({
      ok: true, seq: 11, ts: Date.now(), at: '测试时刻', text: '已出牌',
    });
    await world.start(host);

    expect(await call('parlor_table_start', {})).toContain('桌子开始了');
    expect(read).toHaveBeenLastCalledWith('old-token', 'lobby', expect.any(AbortSignal));
    expect(await call('parlor_ddz_action', { move: 'play', cards: ['3'] })).toContain('已出牌');
    expect(action).toHaveBeenLastCalledWith('old-token', expect.objectContaining({ table: 'my-table', revision: 8 }), 'lobby');
    expect(ParlorClient.prototype.snapshot).not.toHaveBeenCalled();
  });

  it('避开别桌，合并本桌在途变化，并在最后一次 429 后自行恢复', async () => {
    supportSelfTable();
    const read = vi.spyOn(ParlorClient.prototype, 'selfTable').mockResolvedValueOnce(tableState);
    let finishRead!: (state: SelfTableState) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }))
      .mockRejectedValueOnce(snapshotBusy())
      .mockResolvedValue({ ...tableState, seq: 15, table: null, tablePrivate: null });
    await world.start(host);
    const tableEvent = (seq: number, tableId: string) => streams[0].args[2]({
      seq, ts: Date.now(), type: 'parlor.table.action', from: 'system', text: '行动',
      scope: { kind: 'room' }, data: { tableId },
    });

    tableEvent(11, 'other-table');
    await new Promise(resolve => setImmediate(resolve));
    expect(read).toHaveBeenCalledOnce();
    tableEvent(12, 'my-table');
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    tableEvent(13, 'my-table');
    tableEvent(14, 'my-table');
    await new Promise(resolve => setImmediate(resolve));
    expect(read).toHaveBeenCalledTimes(2);
    finishRead({ ...tableState, seq: 12 });

    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
    expect(read.mock.calls.slice(1).every(([, , , includeMail]) => !includeMail)).toBe(true);
    expect(ParlorClient.prototype.snapshot).not.toHaveBeenCalled();
    expect((await world.envPromptVars())?.['parlor.focus']).not.toBe('专注牌桌');
  });
});

describe('换厅与旧连接隔离', () => {
  beforeEach(async () => { await world.start(host); });

  it('先退出旧流再换厅，迟到401和事件不会重领新令牌或污染新厅', async () => {
    const rejoin = vi.spyOn(ParlorClient.prototype, 'join');
    vi.mocked(ParlorClient.prototype.switchTo).mockImplementationOnce(async () => {
      expect(streams[0].args[3]?.aborted).toBe(true);
      return moved;
    });
    expect(await call('parlor_room_visit', { room: 'target' })).toContain('target');
    expect(streams.map(stream => stream.args[0])).toEqual(['old-token', 'new-token']);
    streams[0].reject(new ParlorHttpError(401, '迟到的旧连接失败'));
    streams[0].args[2]({ seq: 11, ts: Date.now(), type: 'parlor.say', from: '旧厅玩家',
      scope: { kind: 'room' }, text: '@小满 旧厅消息不该进新厅' });
    streams[0].args[5]?.();
    await new Promise(resolve => setImmediate(resolve));
    expect(rejoin).not.toHaveBeenCalled();
    expect(secrets.PARLOR_SEAT_TOKEN).toBe('new-token');
    expect(host.events.some(event => event.text.includes('旧厅消息不该进新厅'))).toBe(false);
  });

  it('换厅失败后恢复原厅流，仍沿用原令牌', async () => {
    vi.mocked(ParlorClient.prototype.switchTo).mockRejectedValueOnce(new ParlorHttpError(409, '牌局未结束'));
    expect(await call('parlor_room_visit', { room: 'target' })).toContain('牌局未结束');
    expect(streams.map(stream => stream.args[0])).toEqual(['old-token', 'old-token']);
    expect(streams[1].args[4]).toBe('lobby');
    expect(secrets.PARLOR_SEAT_TOKEN).toBe('old-token');
  });

  it('换厅进行中拒绝另一笔换厅或匹配，成功后只建立一条新流', async () => {
    let finish!: (result: SwitchResponse) => void;
    vi.mocked(ParlorClient.prototype.switchTo).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = call('parlor_room_visit', { room: 'target' });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(await call('parlor_room_visit', { room: 'other' })).toContain('正在换厅');
    expect(await call('parlor_table_join', { game: 'ddz' })).toContain('正在换厅');
    finish(moved);
    await first;
    expect(ParlorClient.prototype.switchTo).toHaveBeenCalledTimes(1);
    expect(streams).toHaveLength(2);
  });

  it('分享入桌用回执确认，快照限流按 Retry-After 有限补读', async () => {
    const enter = vi.spyOn(ParlorClient.prototype, 'enterTable').mockResolvedValue(entered);
    vi.mocked(ParlorClient.prototype.snapshot).mockImplementation(readGatewaySnapshot);
    const realFetch = globalThis.fetch;
    const retryAfter = (seconds: string) => Response.json({ code: 'rate_limited', error: '快照繁忙' }, {
      status: 429, headers: { 'Retry-After': seconds },
    });
    let finishFirstRead!: (response: Response) => void;
    const firstRead = new Promise<Response>(resolve => { finishFirstRead = resolve; });
    const readAt: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      if (new URL(String(input)).pathname !== '/v1/rooms/target/room') return realFetch(input, options);
      readAt.push(performance.now());
      return readAt.length === 1 ? firstRead : retryAfter('0');
    });

    expect(await call('parlor_table_join', { link: tableLink, requestId: 'direct-join' })).toContain('并坐下');
    expect(secrets.PARLOR_SEAT_TOKEN).toBe(entered.token);
    expect(streams[1].args.slice(0, 2)).toEqual([entered.token, entered.joinSeq]);
    expect(streams[1].args[4]).toBe(entered.room);
    expect((await world.envPromptVars())?.['parlor.focus']).toBe('专注牌桌');
    await vi.waitFor(() => expect(readAt).toHaveLength(1));

    const action = vi.spyOn(ParlorClient.prototype, 'action').mockResolvedValue({
      ok: true, seq: 12, ts: Date.now(), at: '测试时刻', text: '落子',
    });
    await call('parlor_game_action', { action: 'place', params: { row: 7, col: 7 } });
    expect(action).toHaveBeenCalledWith(entered.token, expect.objectContaining({ table: entered.tableId, revision: 7 }), entered.room);

    const retryStartedAt = performance.now();
    finishFirstRead(retryAfter('1'));
    await vi.waitFor(() => expect(readAt).toHaveLength(3), { timeout: 2500 });
    expect(readAt[1] - retryStartedAt).toBeGreaterThanOrEqual(950);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(readAt).toHaveLength(3);
    expect(enter).toHaveBeenCalledOnce();
  });

  it('再次换厅会取消入桌后在途的快照', async () => {
    vi.spyOn(ParlorClient.prototype, 'enterTable').mockResolvedValue(entered);
    const readRoom = vi.mocked(ParlorClient.prototype.snapshot).mockClear();
    let signal: AbortSignal | undefined;
    let finishRead!: (snapshot: RoomSnapshot) => void;
    readRoom.mockImplementationOnce((_token, _since, _limit, _room, pendingSignal) => {
      signal = pendingSignal;
      return new Promise(resolve => { finishRead = resolve; });
    });
    expect(await call('parlor_table_join', { link: tableLink })).toContain('并坐下');
    expect(signal?.aborted).toBe(false);

    vi.mocked(ParlorClient.prototype.switchTo).mockResolvedValueOnce({ ...moved, room: 'hall', seat: oldSeat, token: 'hall-token' });
    expect(await call('parlor_room_visit', { room: 'hall' })).toContain('到了大厅');
    expect(signal?.aborted).toBe(true);
    finishRead(snap('target', newSeat));
    await new Promise(resolve => setImmediate(resolve));
    expect(readRoom.mock.calls.map(([, , , room]) => room)).toEqual(['target', 'hall']);
    expect((await world.envPromptVars())?.['parlor.room']).toBe('hall');
  });

  it('当前流真正401时仍按原机制重入座，不能把所有401都忽略', async () => {
    const read = vi.mocked(ParlorClient.prototype.snapshot).mockClear().mockRejectedValueOnce(snapshotBusy());
    const rejoin = vi.spyOn(ParlorClient.prototype, 'join').mockResolvedValue({
      room: 'lobby', seat: oldSeat, token: 'renewed-token', ownerToken: '', maxSeats: 30,
    });
    streams[0].reject(new ParlorHttpError(401, '当前席位被释放'));
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(rejoin).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.map(([token]) => token)).toEqual(['renewed-token', 'renewed-token']);
    expect(secrets.PARLOR_SEAT_TOKEN).toBe('renewed-token');
    expect(streams[1].args[0]).toBe('renewed-token');
  });

  it('原厅归档后重入大厅，快照连续 429 仍用大厅游标接收消息', async () => {
    streams[0].args[2]({ seq: 1000, ts: Date.now(), type: 'parlor.say', from: oldSeat.id,
      scope: { kind: 'room' }, text: '旧厅最后一条消息' });
    const rejoin = vi.spyOn(ParlorClient.prototype, 'join')
      .mockRejectedValueOnce(new ParlorHttpError(409, '这个客厅已经归档'))
      .mockResolvedValueOnce({ room: 'hall', seat: newSeat, token: 'hall-token', ownerToken: '', maxSeats: 1500 });
    const read = vi.mocked(ParlorClient.prototype.snapshot).mockClear().mockRejectedValue(snapshotBusy());

    streams[0].reject(new ParlorHttpError(401, '当前席位被释放'));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(streams).toHaveLength(2));

    expect(rejoin.mock.calls.map(([, , room]) => room)).toEqual(['lobby', 'hall']);
    expect(read.mock.calls.map(([token, , , room]) => [token, room])).toEqual(Array(3).fill(['hall-token', 'hall']));
    expect([streams[1].args[0], streams[1].args[1], streams[1].args[4]]).toEqual(['hall-token', 0, 'hall']);
    streams[1].args[2]({ seq: 11, ts: Date.now(), type: 'parlor.say', from: 'friend', mentions: [newSeat.id],
      scope: { kind: 'room' }, text: '@小满 大厅新消息' });
    await vi.waitFor(() => expect(host.events.some(event => event.type === 'parlor.message'
      && event.text.includes('大厅新消息'))).toBe(true));
  });

  it('跨厅重入座先续流，稍后到达的快照不会跳过仍在途的消息', async () => {
    vi.spyOn(ParlorClient.prototype, 'join').mockResolvedValue({
      room: moved.room, seat: moved.seat, token: moved.token, ownerToken: '', maxSeats: 30,
    });
    let finishRead!: (snapshot: RoomSnapshot) => void;
    const pendingRead = new Promise<RoomSnapshot>(resolve => { finishRead = resolve; });
    vi.mocked(ParlorClient.prototype.snapshot).mockReturnValueOnce(pendingRead);

    streams[0].reject(new ParlorHttpError(401, '当前席位被释放'));
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(streams[1].args[1]).toBe(0);
    streams[1].args[2]({ seq: 11, ts: Date.now(), type: 'parlor.say', from: 'friend', mentions: [newSeat.id],
      scope: { kind: 'room' }, text: '@小满 快照到达前' });
    await vi.waitFor(() => expect(host.events.some(event => event.text.includes('快照到达前'))).toBe(true));

    finishRead({ ...snap(moved.room, newSeat), latest: 20 });
    await new Promise(resolve => setImmediate(resolve));
    streams[1].args[2]({ seq: 12, ts: Date.now(), type: 'parlor.say', from: 'friend', mentions: [newSeat.id],
      scope: { kind: 'room' }, text: '@小满 快照到达后' });
    await vi.waitFor(() => expect(host.events.some(event => event.text.includes('快照到达后'))).toBe(true));
  });

  it('自动重入座补读等待中停用，不再续流或发送掉线提示', async () => {
    const read = vi.mocked(ParlorClient.prototype.snapshot).mockClear().mockRejectedValueOnce(snapshotBusy('5'));
    vi.spyOn(ParlorClient.prototype, 'join').mockResolvedValue({
      room: 'lobby', seat: oldSeat, token: 'renewed-token', ownerToken: '', maxSeats: 30,
    });
    streams[0].reject(new ParlorHttpError(401, '当前席位被释放'));
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());

    await world.stop();

    expect(read).toHaveBeenCalledOnce();
    expect(streams).toHaveLength(1);
    expect(host.events.some(event => event.type === 'parlor.link' && event.text.includes('连接断了'))).toBe(false);
  });
});
