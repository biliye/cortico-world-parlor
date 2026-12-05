import { toolForOperation } from './helpers/tool-operations.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { PARLOR } from '../src/definition.ts';
import { ParlorClient, ParlorHttpError } from '../src/room/client.ts';
import type { RoomSnapshot, Seat, SwitchResponse } from '../src/room/protocol.ts';
import type { TableEntryResult } from '../src/room/table-discovery-protocol.ts';
import { FakeHost } from './helpers/fake-host.ts';

type StreamArgs = Parameters<ParlorClient['stream']>;
let streams: Array<{ args: StreamArgs; reject: (error: Error) => void }>;
let scratch: string;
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
const call = async (name: string, args: Record<string, unknown>) => {
  const result = await toolForOperation(world, name)!.handler(args, {} as ToolCallContext);
  return typeof result === 'string' ? result : result.text;
};

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'parlor-room-transition-'));
  streams = [];
  secrets = { PARLOR_SEAT_TOKEN: 'old-token', PARLOR_INVITE_CODE: 'inv' };
  const ctx = fakeWorldContext(PARLOR, { scratchDir: scratch });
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
      ...moved, ownerToken: '', maxSeats: 30,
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
