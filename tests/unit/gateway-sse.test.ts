import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/gateway/db/db.ts';
import { EventDb } from '../../src/gateway/db/event-db.ts';
import { SseHub } from '../../src/gateway/routes/gateway-sse.ts';
import type { RoomEvent } from '../../src/protocol/protocol.ts';
import type { RoomHost } from '../../src/gateway/hosts/room-host.ts';
import { activeSeats, type SeatRow } from '../../src/gateway/db/room-seat-db.ts';
import { STREAM_SINCE_HEADER } from '../../src/protocol/stream-protocol.ts';
import type { WebPlayerDb } from '../../src/gateway/db/web-player-db.ts';

vi.mock('../../src/gateway/db/room-seat-db.ts', () => ({ activeSeats: vi.fn(), touchSeatSeen: vi.fn(async () => {}) }));

const seat: SeatRow = {
  roomId: 'lobby', id: 'seat-1', cooId: 'coo-1', name: '茶客', kind: 'pet', tier: 'off', tokenHash: 'hash',
  joinedAt: 0, lastSeenAt: null, releasedAt: null, visibleFromSeq: 0, visibleToSeq: null,
};

const event = (seq: number): RoomEvent => ({
  seq, ts: 0, type: 'parlor.say', from: seat.id, scope: { kind: 'room' }, text: `消息 ${seq}`,
});

function stream(initial: RoomEvent[], latest = initial.at(-1)?.seq ?? 0) {
  vi.mocked(activeSeats).mockResolvedValue([seat]);
  vi.spyOn(EventDb.prototype, 'latest').mockResolvedValue(latest);
  const history = vi.spyOn(EventDb.prototype, 'history').mockImplementation(async (_room, query) =>
    initial.filter(item => item.seq > (query.since ?? 0)));
  const streamStart = vi.fn(async (_seat: SeatRow, since: number) => ({
    since, events: initial.filter(item => item.seq > since),
  }));
  const host = {
    roomId: seat.roomId,
    seatByToken: async () => seat,
    refreshClientVersion: async () => {},
    streamStart,
  } as unknown as RoomHost;
  const hub = new SseHub({} as Db, {} as WebPlayerDb, () => Date.now());
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const writeHead = vi.spyOn(res, 'writeHead');
  vi.spyOn(res, 'flushHeaders').mockImplementation(() => {});
  const write = vi.spyOn(res, 'write').mockReturnValue(true);
  const destroy = vi.spyOn(res, 'destroy').mockImplementation(() => {
    res.emit('close');
    return res;
  });
  const open = (since = 0) => hub.open(req, res, seat.roomId, host, 'seat-token', since);
  const frames = () => write.mock.calls.map(([frame]) => frame);
  return { hub, res, open, write, writeHead, destroy, history, frames, streamStart };
}

describe('网关 SSE 游标与写入背压', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('建连途中关停，不在清场后重新登记长连接', async () => {
    const { hub, open, res } = stream([]);
    const opening = open();
    hub.beginClose();
    hub.closeAll();
    await opening;
    expect(res.statusCode).toBe(503);
    expect(res.writableEnded).toBe(true);
    expect(hub.hasRoom(seat.roomId)).toBe(false);
  });

  it('超前游标在响应头确认，初次补发与后续推送之间不会漏读或重发', async () => {
    const { hub, open, writeHead, history, frames, streamStart } = stream([event(3), event(4)]);
    streamStart.mockResolvedValueOnce({ since: 2, events: [event(3)] });
    await open(1_000_002);
    expect(streamStart).toHaveBeenCalledWith(seat, 1_000_002, expect.any(Number));
    expect(writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ [STREAM_SINCE_HEADER]: '2' }));
    await hub.pump();
    expect(history).toHaveBeenCalledWith(seat.roomId, expect.objectContaining({ since: 3 }));
    expect(frames()).toEqual(['retry: 3000\n\n', expect.stringContaining('消息 3'), expect.stringContaining('消息 4')]);
  });

  it('游标等于当前水位时保留游标且不发送回退响应头', async () => {
    const { open, writeHead, frames } = stream([event(1)]);
    await open(1);
    expect(writeHead).toHaveBeenCalledWith(200, expect.not.objectContaining({ [STREAM_SINCE_HEADER]: expect.anything() }));
    expect(frames()).toEqual(['retry: 3000\n\n']);
  });

  it('重连提示写入遇到背压时，排空后才从原游标补发历史', async () => {
    const { hub, res, open, write, history, frames } = stream([event(1), event(2)]);
    write.mockReturnValueOnce(false);
    await open();
    await hub.pump();
    expect(frames()).toEqual(['retry: 3000\n\n']);
    expect(history).not.toHaveBeenCalled();

    res.emit('drain');
    await hub.pump();
    expect(history).toHaveBeenCalledWith(seat.roomId, expect.objectContaining({ since: 0 }));
    expect(frames().slice(1)).toEqual([expect.stringContaining('消息 1'), expect.stringContaining('消息 2')]);
  });

  it('事件写入达到背压时只保留已入队的一帧，并在排空后继续', async () => {
    const { hub, res, open, write, destroy, history, frames } = stream([event(1), event(2)]);
    write.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await open();
    expect(frames()).toEqual(['retry: 3000\n\n', expect.stringContaining('消息 1')]);

    res.emit('drain');
    await hub.pump();
    expect(history).toHaveBeenCalledWith(seat.roomId, expect.objectContaining({ since: 1 }));
    expect(frames()).toHaveLength(3);
    expect(frames().at(-1)).toContain('消息 2');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('心跳持续缓冲会按时关闭流，释放该席位的连接额度', async () => {
    const { hub, open, write, destroy, frames } = stream([]);
    await open();
    await vi.advanceTimersByTimeAsync(15_000);
    write.mockReturnValueOnce(false);
    await hub.pump();
    expect(frames().at(-1)).toBe(': ping\n\n');

    await vi.advanceTimersByTimeAsync(29_999);
    expect(destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(destroy).toHaveBeenCalledOnce();
    expect(hub.isOnline(seat.cooId)).toBe(false);
  });

  it('房间水位上升时只扫描一遍当前席位看不到的事件', async () => {
    const { hub, open, history, frames } = stream([], 2);
    await open();
    await hub.pump();
    expect(history).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(2_000);
    await hub.pump();
    expect(history).toHaveBeenCalledOnce();
    expect(frames()).toEqual(['retry: 3000\n\n']);
  });
});
