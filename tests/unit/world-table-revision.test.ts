import { toolForOperation } from '../helpers/tool-operations.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { PARLOR } from '../../src/definition.ts';
import { ParlorClient, ParlorHttpError } from '../../src/client/client.ts';
import { GomokuTable } from '../../src/gateway/games/gomoku-table.ts';
import { XiangqiTable } from '../../src/gateway/games/xiangqi-table.ts';
import type { ActionRequest, ActionResponse, RoomEvent, RoomSnapshot } from '../../src/protocol/protocol.ts';
import { FakeHost } from '../helpers/fake-host.ts';

let scratchDir: string;
let world: ReturnType<typeof PARLOR.create>;
let receive: (event: RoomEvent) => void;
let openStream: (rewoundSince?: number) => void;
let snapshot: RoomSnapshot;
let seq: number;
let host: FakeHost;

const call = async (name: string) => {
  const result = await toolForOperation(world, name)!.handler(
    name === 'parlor_ddz_action' ? { move: 'play', cards: ['3'] } : {}, {} as ToolCallContext,
  );
  return typeof result === 'string' ? result : result.text;
};

const turn = (revision = 8, tableId = 't1') => receive({
  seq: ++seq, ts: Date.now(), from: 'system', type: 'parlor.table.turn',
  scope: { kind: 'seat', seatId: 'mine' }, text: '两家都不要，这一轮你先出。',
  data: { tableId, table: { game: 'ddz', seat: 'mine', tableId, revision, yourTurn: true } },
});

beforeEach(async () => {
  vi.useFakeTimers();
  scratchDir = mkdtempSync(join(tmpdir(), 'parlor-table-revision-'));
  seq = 10;
  const ctx = fakeWorldContext(PARLOR, { scratchDir });
  ctx.cfg.serverUrl = 'http://127.0.0.1:8790';
  ctx.cfg.seatName = '小满';
  ctx.cfg.room = 'lobby';
  ctx.secret = name => name === 'PARLOR_SEAT_TOKEN' ? 'test-seat-token' : 'inv';
  snapshot = {
    id: 'lobby', seat: { id: 'mine', name: '小满', kind: 'pet', tier: 'full', joinedAt: Date.now() },
    seats: [], maxSeats: 30, latest: seq, now: Date.now(), at: '测试时刻', events: [],
    table: { game: 'ddz', label: '斗地主', status: 'playing', host: 'mine', text: '桌面', id: 't1', revision: 7 },
    tablePrivate: { game: 'ddz', seat: 'mine', tableId: 't1', revision: 7, text: '你的牌：3、4。' },
  };
  vi.spyOn(ParlorClient.prototype, 'location').mockResolvedValue({ room: 'lobby', seat: null });
  vi.spyOn(ParlorClient.prototype, 'initializeIdentity').mockResolvedValue(true);
  vi.spyOn(ParlorClient.prototype, 'snapshot').mockImplementation(async () => snapshot);
  vi.spyOn(ParlorClient.prototype, 'stream').mockImplementation(async (_token, _since, onEvent, signal, _room, onOpen) => {
    receive = onEvent;
    openStream = onOpen!;
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
  });
  world = PARLOR.create(ctx);
  host = new FakeHost();
  await world.start(host);
});

afterEach(async () => {
  await world?.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(scratchDir, { recursive: true, force: true });
});

it('未上桌只列活桌，不把其他人的终局当成上一局', async () => {
  const foreign = { ...snapshot.table!, text: '别人的盘面' };
  snapshot = { ...snapshot, table: foreign, tables: [foreign], tablePrivate: null };
  const list = await call('parlor_table_view');
  expect(list).toContain('你不在桌上');
  expect(list).not.toContain('别人的盘面');
  snapshot = { ...snapshot, table: undefined, tables: [{ ...foreign, status: 'ended' }] };
  expect(await call('parlor_table_view')).not.toContain('上一张');
  snapshot.table = { ...foreign, status: 'ended', text: '我的结果' };
  expect(await call('parlor_table_view')).toContain('上一张：我的结果');
});

const expectRevision = (revision: number) => vi.spyOn(ParlorClient.prototype, 'action')
  .mockImplementation(async (_token, payload: ActionRequest) => {
    if (!('revision' in payload) || payload.revision !== revision) {
      throw new ParlorHttpError(409, '这一手已经过去了：你看到的是旧桌面，刷新后再来');
    }
    return { ok: true, seq: ++seq, ts: Date.now(), at: '测试时刻', text: '出了牌。' };
  });

it('通用查询工具转交活跃榜和五子棋近期榜参数', async () => {
  const games = vi.spyOn(ParlorClient.prototype, 'games').mockResolvedValue({ rows: [] });
  const tool = world.tools().find(tool => tool.name === 'parlor_game_info')!;
  const activity = { op: 'ratings', view: 'activity' };
  const recent = { op: 'ratings', view: 'recent', game: 'gomoku' };
  expect(await tool.handler(activity, {} as ToolCallContext)).toBe(JSON.stringify({ rows: [] }));
  expect(await tool.handler(recent, {} as ToolCallContext)).toBe(JSON.stringify({ rows: [] }));
  const invalid = await tool.handler({ op: 'state', view: 'activity' }, {} as ToolCallContext);
  expect(typeof invalid === 'string' ? invalid : invalid.text).toContain('op: ratings');
  expect(games.mock.calls.map(([, query]) => query)).toEqual([activity, recent]);
});

describe('World 牌桌版本同步', () => {
  it('SSE 回退后，旧快照与旧行动回执不能覆盖新的桌面版本', async () => {
    const oldSnapshot = snapshot;
    let finishLook!: (data: RoomSnapshot) => void;
    const waitingLook = new Promise<RoomSnapshot>(resolve => { finishLook = resolve; });
    vi.mocked(ParlorClient.prototype.snapshot).mockReturnValueOnce(waitingLook);
    const look = call('parlor_look');

    let finishAction!: (data: ActionResponse) => void;
    const waitingAction = new Promise<ActionResponse>(resolve => { finishAction = resolve; });
    vi.spyOn(ParlorClient.prototype, 'action').mockReturnValueOnce(waitingAction);
    const oldAction = call('parlor_ddz_action');

    seq = 2;
    snapshot = { ...oldSnapshot, latest: seq, tablePrivate: { ...oldSnapshot.tablePrivate!, revision: 1 } };
    openStream(seq);
    await vi.advanceTimersByTimeAsync(1);
    finishLook(oldSnapshot);
    await look;
    turn(2);
    finishAction({ ok: true, seq: 11, tableId: 't1', revision: 8, ts: Date.now(), at: '旧时刻', text: '旧行动已确认' });
    expect(JSON.parse(await oldAction)).toMatchObject({ ok: true, revision: 8 });

    const action = expectRevision(2);
    await call('parlor_ddz_action');
    expect(action.mock.lastCall?.[1]).toMatchObject({ table: 't1', revision: 2 });
  });

  it('中国象棋给 Coo 一份文字棋盘和私有走棋建议，可按同一版桌面提交', async () => {
    const engine = new XiangqiTable({ id: 'mine', name: '小满' });
    engine.join({ id: 'other', name: '对手' });
    engine.start('mine', 1000);
    const table = { ...engine.public(), id: 't1', tableId: 't1', revision: 8, label: '中国象棋', text: engine.publicText() };
    const tablePrivate = { ...engine.view('mine')!, tableId: 't1', revision: 8, text: engine.privateText('mine')! };
    const games = vi.spyOn(ParlorClient.prototype, 'games').mockResolvedValue({
      ...snapshot, seq: ++seq, table, tablePrivate, tables: [table],
    });
    const callState = async (from?: { row: number; col: number }) => {
      const output = await world.tools().find(tool => tool.name === 'parlor_game_info')!.handler({ op: 'state', ...(from && { from }) }, {} as ToolCallContext);
      return JSON.parse(typeof output === 'string' ? output : output.text);
    };
    const state = await callState();
    expect(state.table.board).toMatch(/0\s+黑车 黑马 黑象 黑士 黑将/);
    expect(state.table.board).toContain('红帅');
    const [columns, backRank, emptyRank, cannonRank] = (state.table.board as string).split('\n');
    const expandWideChars = (line: string) => line.replace(/\p{Script=Han}/gu, '$&$&');
    for (let col = 0; col < 9; col++) {
      const offset = 4 + col * 5;
      expect(columns[offset]).toBe(String(col));
      expect(expandWideChars(backRank)[offset]).toBe('黑');
      expect(emptyRank[offset]).toBe('.');
    }
    expect(expandWideChars(cannonRank).slice(4 + 7 * 5, 8 + 7 * 5)).toBe('黑黑炮炮');
    expect(state.tablePrivate.text).toContain('建议走法');
    expect(state.tablePrivate.board).toBeUndefined();
    expect(state.tablePrivate.legalMoves).toBeUndefined();
    expect(tablePrivate.legalMoves).toHaveLength(44);
    const { from, to } = tablePrivate.hints![0];
    expect((await callState(from)).tablePrivate.legalDestinations).toEqual({
      from, to: tablePrivate.legalMoves!.filter(move => move.from.row === from.row && move.from.col === from.col).map(move => move.to),
    });
    expect(games.mock.calls[1][1]).toEqual({ op: 'state' });
    const empty = { row: 8, col: 4 };
    expect((await callState(empty)).tablePrivate.legalDestinations).toEqual({ from: empty, to: [] });
    games.mockResolvedValueOnce({ ...snapshot, table, tablePrivate: { ...tablePrivate, canAct: false } });
    expect((await callState(from)).tablePrivate.legalDestinations).toBeUndefined();
    const action = expectRevision(8);
    await world.tools().find(tool => tool.name === 'parlor_game_action')!.handler(
      { action: 'move', params: { from, to } }, {} as ToolCallContext,
    );
    expect(action.mock.calls[0][1]).toMatchObject({ action: 'move', table: 't1', revision: 8, params: { from, to } });

    const nextView = { ...tablePrivate, revision: 9, legalMoves: [{ from, to }] };
    receive({ seq: ++seq, ts: Date.now(), from: 'system', type: 'parlor.table.turn', scope: { kind: 'seat', seatId: 'mine' },
      text: tablePrivate.text, data: { tableId: 't1', table: nextView },
    });
    expect(host.events.at(-1)?.text).toContain('这是唯一合法着法');
    const recommended = { table: 't1', revision: 9, action: 'move_hint', params: { hint: 1 } };
    expect(host.events.at(-1)?.text).toContain(JSON.stringify(recommended));
    const tool = world.tools().find(tool => tool.name === 'parlor_game_action')!;
    await tool.handler({ action: 'move_hint', params: { hint: 1 } }, {} as ToolCallContext);
    expect(action).toHaveBeenCalledTimes(1);
    const correction = '这步没落子：马腿被挡。还剩 20 秒。';
    action.mockRejectedValueOnce(new ParlorHttpError(400, correction, 'xiangqi_move_rejected'));
    expect(await tool.handler(recommended, {} as ToolCallContext)).toEqual({ failed: true, text: `客厅：${correction}` });
    expect(action.mock.calls[1][1]).toMatchObject(recommended);

    games.mockResolvedValueOnce({ ...snapshot, table, tablePrivate: { ...tablePrivate, hintAction: undefined } });
    expect((await callState()).tablePrivate.text).toContain(JSON.stringify({ table: 't1', revision: 8, action: 'move', params: { from, to } }));
    games.mockResolvedValueOnce({ ...snapshot, table, tablePrivate: null });
    expect((await callState(from)).tablePrivate).toBeNull();
  });

  it('五子棋 state 只给一份点阵，旧服务器的通用行动回执也精简', async () => {
    const engine = new GomokuTable({ id: 'mine', name: '小满' }, 60_000, 0);
    engine.join({ id: 'other', name: '对手' });
    engine.start('mine', 1000);
    engine.act('mine', { row: 0, col: 10 }, 1001);
    engine.act('other', { row: 14, col: 14 }, 1001);
    const table = { ...engine.public(), id: 't1', tableId: 't1', revision: 8, label: '五子棋', text: engine.publicText() };
    const tablePrivate = {
      ...engine.view('mine')!, tableId: 't1', revision: 8,
      text: '你执黑。\n...............\n建议：parlor_game_action {action:"place"}',
    };
    const response = { ...snapshot, seq: ++seq, table, tablePrivate, tables: [table, snapshot.table!] };
    const games = vi.spyOn(ParlorClient.prototype, 'games').mockResolvedValue(response);
    const readState = async () => {
      const output = await world.tools().find(tool => tool.name === 'parlor_game_info')!.handler({ op: 'state' }, {} as ToolCallContext);
      return JSON.parse(typeof output === 'string' ? output : output.text);
    };
    const state = await readState();
    expect(state.table.board).toContain('\n14 ..............o');
    expect(state.tables[0].board).toBeUndefined();
    expect(state.tables[1]).toMatchObject({ game: snapshot.table!.game, revision: snapshot.table!.revision });
    expect(state.tables[1].text).toBeUndefined();
    expect(state.tablePrivate.board).toBeUndefined();
    expect(state.tablePrivate.hints).toBeUndefined();
    expect(state.tablePrivate.text).toMatch(/^你执黑。\n建议（行,列）：\(\d+,\d+\) /);
    const examples = state.tablePrivate.text.split('parlor_game_action ');
    expect(examples).toHaveLength(2);
    const { row, col } = tablePrivate.hints[0]!;
    expect(JSON.parse(examples[1])).toEqual({ table: 't1', revision: 8, action: 'place', params: { row, col } });
    expect(response.table.board).toHaveLength(225);
    expect(response.tablePrivate.board).toHaveLength(225);

    const action = expectRevision(8);
    action.mockResolvedValueOnce({ ok: true, seq: ++seq, ts: 1002, at: '测试时刻',
      tableId: 't1', revision: 9, table, tablePrivate } as Awaited<ReturnType<ParlorClient['action']>>);
    const refresh = vi.mocked(ParlorClient.prototype.snapshot).mockClear();
    const receipt = await world.tools().find(tool => tool.name === 'parlor_game_action')!.handler(
      { action: 'place', params: { row: 7, col: 7 } }, {} as ToolCallContext,
    );
    expect(action.mock.calls[0][1]).toMatchObject({ table: 't1', revision: 8 });
    const accepted = JSON.parse(typeof receipt === 'string' ? receipt : receipt.text);
    expect(accepted).toMatchObject({ ok: true, tableId: 't1', revision: 9, requestId: expect.any(String) });
    expect(accepted.table).toBeUndefined();
    expect(accepted.tablePrivate).toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();

    games.mockResolvedValueOnce({ ...response, tablePrivate: null });
    const watching = await readState();
    expect(watching.table.board).toBe(state.table.board);
    expect(watching.tablePrivate).toBeNull();
  });

  it('通用 state 读到的新版本供省略桌号的下一次行动使用', async () => {
    vi.spyOn(ParlorClient.prototype, 'games').mockResolvedValue({
      seq: ++seq, at: '测试时刻', table: { ...snapshot.table!, revision: 8 },
      tablePrivate: { ...snapshot.tablePrivate!, revision: 8 },
    });
    await world.tools().find(tool => tool.name === 'parlor_game_info')!.handler({ op: 'state' }, {} as ToolCallContext);
    const action = expectRevision(8);
    await world.tools().find(tool => tool.name === 'parlor_game_action')!.handler({ action: 'play', params: { cards: ['3'] } }, {} as ToolCallContext);
    expect(action.mock.calls[0][1]).toMatchObject({ type: 'game_action', table: 't1', revision: 8 });
  });
  it('通用工具直接使用服务器目录，支持本地尚未注册的游戏', async () => {
    const response = { ok: true, protocol: 'parlor.game.v1', game: { id: 'future' } };
    const query = vi.spyOn(ParlorClient.prototype, 'games').mockResolvedValue(response);
    const info = await toolForOperation(world, 'parlor_game_info')!.handler(
      { op: 'describe', game: 'future' }, {} as ToolCallContext,
    );
    expect(JSON.parse(typeof info === 'string' ? info : info.text)).toEqual(response);
    expect(query.mock.calls[0][1]).toEqual({ op: 'describe', game: 'future' });
    const action = vi.spyOn(ParlorClient.prototype, 'action').mockResolvedValue({ ok: true, seq: ++seq, ts: Date.now(), at: '测试时刻' });
    const args = { table: 'future-table', action: 'fly', params: { altitude: 3 }, revision: 1 };
    const output = await toolForOperation(world, 'parlor_game_action')!.handler(args, {} as ToolCallContext);
    expect(JSON.parse(typeof output === 'string' ? output : output.text).ok).toBe(true);
    expect(action.mock.calls[0][1]).toMatchObject({ ...args, type: 'game_action', requestId: expect.any(String) });
    await toolForOperation(world, 'parlor_table_open')!.handler({ game: 'future' }, {} as ToolCallContext);
    expect(action.mock.calls[1][1]).toMatchObject({ type: 'table_open', game: 'future' });
  });

  it('通用动作只在网络失败时沿用幂等键重试，不替换显式版本', async () => {
    const action = vi.spyOn(ParlorClient.prototype, 'action')
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce({ ok: true, seq: ++seq, ts: Date.now(), at: '测试时刻' });
    const tool = toolForOperation(world, 'parlor_game_action')!;
    await tool.handler({ table: 't1', action: 'play', params: { cards: ['3'] }, revision: 2 }, {} as ToolCallContext);
    expect(action.mock.calls).toHaveLength(2);
    expect(action.mock.calls[0][1]).toEqual(action.mock.calls[1][1]);
    expect(action.mock.calls[0][1]).toMatchObject({ revision: 2 });
    action.mockClear().mockRejectedValue(new ParlorHttpError(409, '旧桌面'));
    const result = await tool.handler({ table: 't1', action: 'play', params: {}, revision: 2, requestId: 'retry-id' }, {} as ToolCallContext);
    expect(action).toHaveBeenCalledTimes(1);
    expect(typeof result === 'string' ? result : result.text).toContain('retry-id');
  });

  it('查验回执传递本次本人结论，历史仍可按需从本人桌面读取', async () => {
    const result = '查验历史（仅自己可见）：第1夜查 3号=狼人。';
    snapshot = { ...snapshot,
      table: { ...snapshot.table!, game: 'werewolf', label: '狼人杀' },
      tablePrivate: { game: 'werewolf', seat: 'mine', tableId: 't1', canAct: false, text: result },
    };
    const inspection = { day: 1, target: 3, result: 'wolf' } as const;
    vi.spyOn(ParlorClient.prototype, 'action').mockResolvedValue({
      ok: true, seq: ++seq, ts: Date.now(), at: '测试时刻', inspection,
    });
    const output = await toolForOperation(world, 'parlor_werewolf_action')!.handler(
      { windowId: 'w1', move: 'inspect', target: 3 }, {} as ToolCallContext,
    );
    const receipt = JSON.parse(typeof output === 'string' ? output : output.text);
    expect(receipt.inspection).toEqual(inspection);
    expect(receipt.tablePrivate).toBeUndefined();
    expect(await call('parlor_table_view')).toContain(result);
  });
  it('重新领出的通知到达后立即出牌，使用该通知的版本，不等待后台快照', async () => {
    const action = expectRevision(8);
    turn();
    expect(await call('parlor_ddz_action')).toContain('出了');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('迟到的旧快照不能盖掉重新领出通知带来的新版本', async () => {
    let release!: (value: RoomSnapshot) => void;
    vi.mocked(ParlorClient.prototype.snapshot).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    receive({ seq: ++seq, ts: Date.now(), from: 'system', type: 'parlor.table.action',
      scope: { kind: 'room' }, text: '上一家过。', data: { tableId: 't1' } });
    await vi.advanceTimersByTimeAsync(0);
    turn();
    release(structuredClone(snapshot));
    await Promise.resolve();
    await Promise.resolve();
    expectRevision(8);
    expect(await call('parlor_ddz_action')).toContain('出了');
  });

  it.each(['parlor_table_view', 'parlor_look'])('%s 主动读到的桌面版本也用于下一次出牌', async name => {
    snapshot = { ...snapshot, latest: ++seq, tablePrivate: { ...snapshot.tablePrivate!, revision: 8 } };
    await call(name);
    expectRevision(8);
    expect(await call('parlor_ddz_action')).toContain('出了');
  });

  it('重连补发的旧行动通知不能覆盖启动快照里更晚的版本', async () => {
    snapshot = { ...snapshot, latest: 20, tablePrivate: { ...snapshot.tablePrivate!, revision: 9 } };
    await call('parlor_table_view');
    // 断线补发游标仍从 10 继续，但快照已经看到了游标 20。
    turn(8);
    expectRevision(9);
    expect(await call('parlor_ddz_action')).toContain('出了');
  });

  it('迟到的旧离桌快照不能清掉已经收到的新一手', async () => {
    turn();
    snapshot = { ...snapshot, tablePrivate: null, table: undefined };
    await call('parlor_table_view');
    const action = expectRevision(8);
    expect(await call('parlor_ddz_action')).toContain('出了');
    expect(action.mock.calls[0][1]).toMatchObject({ table: 't1', revision: 8 });
  });

  it('五子棋 409 直接交回最新版本，不补重试建议或自动重放', async () => {
    const message = '这一手已经过去了。当前桌面版本 revision=9。请先查看最新桌面再重新决策，不要直接重放旧落子。';
    const action = vi.spyOn(ParlorClient.prototype, 'action')
      .mockRejectedValue(new ParlorHttpError(409, message, 'stale_revision'));
    const move = { table: 't1', revision: 7, action: 'place', params: { row: 7, col: 7 } };
    const result = await world.tools().find(tool => tool.name === 'parlor_game_action')!.handler(move, {} as ToolCallContext);
    expect(result).toEqual({ failed: true, text: `客厅：${message}` });
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0][1]).toMatchObject(move);
  });

  it('真正的旧动作仍报冲突，不换版本自动重放', async () => {
    turn();
    const action = expectRevision(9);
    expect(await call('parlor_ddz_action')).toContain('这一手已经过去了');
    expect(action).toHaveBeenCalledTimes(1);
  });
});
