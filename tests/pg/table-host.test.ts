import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTransaction, type Db } from '../../src/gateway/db/db.ts';
import { RoomHost } from '../../src/gateway/hosts/room-host.ts';
import { createRoom, getRoom, renameSeat } from '../../src/gateway/db/room-seat-db.ts';
import { LedgerDb } from '../../src/gateway/db/ledger-db.ts';
import { TABLE_FULL_NOTICE_COOLDOWN_MS } from '../../src/protocol/protocol.ts';
import { lockRoomRow } from '../../src/gateway/storage/locks.ts';
import { DiceTable } from '../../src/shared-games/dice-table.ts';
import { pgTestEnabled } from '../helpers/pg.ts';
import { closeTestDb, openTestDb } from '../helpers/test-db.ts';

const A = 'coo-aaaaaaaa';
const B = 'coo-bbbbbbbb';
const C = 'coo-cccccccc';
const D = 'coo-dddddddd';
const E = 'coo-eeeeeeee';
const F = 'coo-ffffffff';
const G = 'coo-gggggggg';
const H = 'coo-hhhhhhhh';
const I = 'coo-iiiiiiii';
const J = 'coo-jjjjjjjj';
const K = 'coo-kkkkkkkk';
const L = 'coo-llllllll';
const OWNER = 'coo-00000000';

interface Fixture {
  db: Db;
  host: RoomHost;
  clock: { now: number };
  close: () => Promise<void>;
}

const setup = async (file?: string, firstSeat = 0): Promise<Fixture> => {
  const clock = { now: 1_760_000_000_000 };
  const db = await openTestDb(file);
  const insert = db.prepare(
    'INSERT INTO coos(id, kind, display_name, secret_hash, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
  );
  for (const [id, kind, name] of [
    [OWNER, 'system', '主人'],
    [A, 'pet', '阿岚'],
    [B, 'pet', '小满'],
    [C, 'pet', '小柚'],
    ...[D, E, F, G, H, I, J, K, L].map((id, index) => [id, 'pet', `客${index + 4}`] as const),
  ] as const) {
    await insert.run(id, kind, name, null, clock.now);
  }
  if (!(await getRoom(db, 'lobby'))) {
    await createRoom(db, {
      id: 'lobby', name: '默认客厅', ownerCooId: OWNER, visibility: 'unlisted', capacity: 8,
    }, clock.now);
  }
  if (!(await getRoom(db, 'other'))) {
    await createRoom(db, {
      id: 'other', name: '隔壁厅', ownerCooId: OWNER, visibility: 'public', capacity: 8,
    }, clock.now);
  }
  // 先手座位在生产是随机的；测试默认固定成 0（开桌的人先手），需要验第二席时显式传 1。
  const host = await RoomHost.create(db, 'lobby', { now: () => clock.now, randomSeat: () => firstSeat });
  return { db, host, clock, close: () => closeTestDb(db) };
};

const enter = async (host: RoomHost, cooId: string, name: string) => host.join(cooId, { name });

/** 牌桌动作现在带幂等键与桌面版本；测试里每步现取一次版本。 */
const act = async (host: RoomHost, cooId: string, action: unknown, requestId: string) => {
  const revision = (await host.snapshot(cooId, { limit: 1 })).tablePrivate?.revision;
  expect(typeof revision).toBe('number');
  return host.tableAction(cooId, action, { revision: revision as number, requestId });
};

const texts = (events: { text: string; type: string }[]): string[] => events.map((event) => event.text);

let fixture: Fixture | undefined;
let dir: string | undefined;

afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const fileDb = (): string => {
  dir = mkdtempSync(join(tmpdir(), 'parlor-table-'));
  return join(dir, 'parlor.db');
};

describe('桌主冷却', () => {
  it('24 小时边缘触发的冷却保持到原截止，窗口外的记录不再累计', async () => {
    fixture = await setup();
    const { host, clock } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    const start = clock.now;
    const hour = 3_600_000;
    for (const elapsed of [0, 12 * hour, 24 * hour - 1000]) {
      clock.now = start + elapsed;
      await host.openTable(A, { game: 'gomoku' });
      await host.joinTable(B);
      await host.leaveTable(A);
    }
    await expect(host.openTable(A)).rejects.toMatchObject({ retryAfterSeconds: 300 });
    clock.now += 2000;
    await expect(host.openTable(A)).rejects.toMatchObject({ retryAfterSeconds: 298 });
    clock.now += 298_000;
    await host.openTable(A, { game: 'gomoku' });
    await host.joinTable(B);
    await host.leaveTable(A);
    // 新一桌触发时最早那次已超过 24 小时，仍是三次档。
    await expect(host.openTable(A)).rejects.toMatchObject({ retryAfterSeconds: 300 });
  });

  it('旧快照等人桌恢复后先退席再收桌，保留曾满座的证据', async () => {
    fixture = await setup();
    const { host, clock, db } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    for (let i = 0; i < 3; i++) {
      await host.openTable(A, { game: 'gomoku' });
      await host.joinTable(B);
      if (i < 2) await host.leaveTable(A);
      clock.now++;
    }
    await db.exec("UPDATE tables SET state_json = state_json - '_openPeak' WHERE status = 'open'");
    const resumed = await RoomHost.create(db, 'lobby', { now: () => clock.now });
    await resumed.leaveTable(B);
    await resumed.leaveTable(A);
    await expect(resumed.openTable(A)).rejects.toMatchObject({ retryAfterSeconds: 300 });
  });

  it('满座收桌和超时跨厅累计，重建后仍按 5/15/30 分钟解禁，原回执和并桌不受阻', async () => {
    fixture = await setup();
    const { host, db, clock } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    for (let n = 1; n <= 3; n++) {
      await host.openTable(A, { game: 'gomoku' }, `open-${n}`);
      await host.joinTable(B);
      if (n === 2) {
        clock.now += 31 * 60_000;
        await host.tickClock();
      } else await host.leaveTable(A);
    }
    await expect(host.openTable(A, { game: 'gomoku' }, 'open-3')).resolves.toMatchObject({
      event: { data: { replayed: true } },
    });
    await expect(host.rematchTable(A, { game: 'gomoku' })).rejects.toMatchObject({ code: 'rate_limited' });
    const otherTable = await host.openTable(B, { game: 'gomoku' });
    expect((await host.rematchTable(A, { game: 'gomoku' })).tableId).toBe(otherTable.tableId);
    await host.leaveTable(B);
    await host.leave(A);
    await host.leave(B);
    const other = await RoomHost.create(db, 'other', { now: () => clock.now });
    await enter(other, A, '阿岚');
    await enter(other, B, '小满');
    for (const minutes of [5, 15, 30, 30]) {
      await expect(other.openTable(A)).rejects.toThrow(`还剩 ${minutes * 60} 秒`);
      clock.now += minutes * 60_000;
      await other.openTable(A, { game: 'dice' });
      await other.joinTable(B);
      await other.leaveTable(A);
    }
    clock.now += 24 * 60 * 60_000;
    await other.openTable(A);
  });

  it('旧桌无峰值时按同时在座人数算。冷却仍可撤回，已成功的招募可重放', async () => {
    fixture = await setup();
    const { db, clock } = fixture;
    const host = await RoomHost.create(db, 'other', { now: () => clock.now });
    for (const id of [A, B, C]) await enter(host, id, id);
    for (let n = 0; n < 3; n++) {
      await host.openTable(A, { game: 'ddz' });
      await host.joinTable(B);
      clock.now++;
      await host.joinTable(C);
      clock.now++;
      await host.leaveTable(A);
    }
    clock.now += 300_000;
    const { tableId } = await host.openTable(A);
    const input = { text: '来玩', matchOpen: true };
    const receipt = await host.tableDiscovery(A, tableId, input, 'post');
    // 模拟上线前已持有一张开放桌、最近还有三张旧格式的满座作废桌。
    await db.prepare("UPDATE tables SET state_json = state_json - '_openPeak', ended_at = ? WHERE status = 'abandoned'").run(clock.now);
    await expect(host.tableDiscovery(A, tableId, input, 'post')).resolves.toEqual(receipt);
    await host.tableDiscovery(A, tableId, { matchOpen: false, withdraw: true }, 'withdraw');
    await expect(host.tableDiscovery(A, tableId, { matchOpen: true }, 'again')).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(host.tableDiscovery(A, tableId, { text: '再来' }, 'text')).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('轮换、重入不算满座，开过局即清零，离席后仍记得曾满座', async () => {
    fixture = await setup();
    const { host, clock } = fixture;
    for (const id of [A, B, C, D, E, F]) await enter(host, id, id);
    for (let n = 0; n < 3; n++) {
      await host.openTable(A, { game: 'ddz' });
      for (const id of [B, C, B]) {
        await host.joinTable(id);
        clock.now++;
        await host.leaveTable(id);
      }
      await host.leaveTable(A);
    }
    await host.openTable(A, { game: 'gomoku' });
    await host.joinTable(B);
    await host.startTable(A);
    await act(host, A, { resign: true }, 'reset');
    for (let n = 0; n < 3; n++) {
      clock.now++;
      await host.openTable(A, { game: 'werewolf', seatCount: 6 });
      for (const id of [B, C, D, E, F]) await host.joinTable(id);
      await host.leaveTable(F);
      await host.leaveTable(A);
    }
    await expect(host.openTable(A)).rejects.toThrow(/连续 3 次坐满/);
  });
});

describe('客厅牌桌（骰子）', () => {
  it('斗地主局中改名同步公开/私有/桌列表/增量视图，手牌版本不变并正常结算', async () => {
    fixture = await setup();
    const { host, db, clock } = fixture;
    const a = await enter(host, A, '阿岚');
    await enter(host, B, '小满'); await enter(host, C, '小柚');
    const { tableId } = await host.openTable(A, { game: 'ddz' });
    await host.joinTable(B); await host.joinTable(C); await host.startTable(A);
    await act(host, A, { move: 'bid', call: true }, 'rename-bid');
    const before = await host.snapshot(A);
    const saved = await db.prepare('SELECT state_json FROM tables WHERE id = ?').get(tableId);
    await renameSeat(db, 'lobby', a.seat.id, '新阿岚');
    const after = await host.snapshot(A);
    const named = (view: unknown) => (view as { seats: Array<{ id: string; name: string }> }).seats.find(s => s.id === a.seat.id)?.name;
    expect(named(after.table)).toBe('新阿岚');
    expect(named(after.tables![0])).toBe('新阿岚');
    expect(after.tablePrivate?.name).toBe('新阿岚');
    expect(named((await host.tableSlice(B, tableId)).table)).toBe('新阿岚');
    expect(after.table?.text).toContain('地主 新阿岚');
    expect(after.tablePrivate?.hand).toEqual(before.tablePrivate?.hand);
    expect(after.table?.revision).toBe(before.table?.revision);
    expect(await db.prepare('SELECT state_json FROM tables WHERE id = ?').get(tableId)).toEqual(saved);
    expect(after.events).toEqual(before.events);
    for (let i = 0; i < 400 && (await host.tablePublic(tableId))?.status !== 'ended'; i++) {
      clock.now += 61_000;
      await host.tickClock();
    }
    expect((await host.tablePublic(tableId))?.status).toBe('ended');
    const end = (await host.history(A, { since: 0, limit: 200 })).find(e => e.type === 'parlor.table.end');
    expect(end?.text).toContain('新阿岚');
    expect(end?.text).not.toContain('地主 阿岚');
    expect((await new LedgerDb(db).publicInRoom('lobby', 5))[0].text).toContain('新阿岚');
    const results = await db.prepare(
      'SELECT seat_id, coo_id, rank, team FROM table_seat_results WHERE table_id = ? ORDER BY coo_id',
    ).all<{ seat_id: string; coo_id: string; rank: number; team: string }>(tableId);
    expect(results.map(row => [row.coo_id, row.team])).toEqual([[A, 'landlord'], [B, 'farmers'], [C, 'farmers']]);
    expect(results.filter(row => row.rank === 1).map(row => row.seat_id).sort())
      .toEqual([...(end!.data!.winners as string[])].sort());
  });

  it('斗地主两家过牌后，重新领出通知携带该手的已提交版本，可直接出牌', async () => {
    fixture = await setup();
    const { host } = fixture;
    const a = await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    await enter(host, C, '小柚');
    await host.openTable(A, { game: 'ddz' });
    await host.joinTable(B);
    await host.joinTable(C);
    await host.startTable(A);
    await act(host, A, { move: 'bid', call: true }, 'ddz-bid');
    const hand = (await host.tablePrivate(a.seat.id))!.hand as string[];
    await act(host, A, { move: 'play', cards: [hand[0]] }, 'ddz-play');
    await act(host, B, { move: 'pass' }, 'ddz-pass-b');
    const passed = await act(host, C, { move: 'pass' }, 'ddz-pass-c');
    const latest = (await host.history(A, { since: 0, limit: 200 }))
      .filter(event => event.type === 'parlor.table.turn').at(-1)!;
    const notified = latest.data!.table as Record<string, unknown>;
    expect(latest.text).toContain('这一轮你先出');
    expect(notified).toMatchObject({ tableId: latest.data!.tableId, revision: passed.revision });
    const remaining = (await host.tablePrivate(a.seat.id))!.hand as string[];
    await expect(host.tableAction(A, { move: 'play', cards: [remaining[0]] }, {
      revision: notified.revision as number, requestId: 'ddz-lead-again',
    })).resolves.toMatchObject({ revision: passed.revision + 1 });
  });

  it('开桌/坐下/开始/停牌/结算；暗骰只在本人私视图里', async () => {
    fixture = await setup();
    const { host, clock, db } = fixture;
    const a = await enter(host, A, '阿岚');
    const b = await enter(host, B, '小满');

    const opened = await host.openTable(A, { game: 'dice' });
    expect(opened.event.text).toContain('开了一张骰子桌');
    await host.joinTable(B);
    const started = await host.startTable(A);
    expect(started.seats).toEqual(['阿岚', '小满']);
    expect(started.turn).toBe('阿岚');

    // 开局与动作事件是公开的，但不带任何人的暗骰。
    const publicEvents = await host.history(B, { since: 0, limit: 200 });
    const start = publicEvents.find((event) => event.type === 'parlor.table.start');
    expect(start?.data).toMatchObject({ game: 'dice' });
    expect(typeof start?.data?.tableId).toBe('string');

    // A 的私视图在 A 的历史里，B 看不到。
    const aView = (await host.history(a.seat.cooId, { since: 0, limit: 200 }))
      .filter((event) => event.type === 'parlor.table.turn');
    expect(aView.length).toBeGreaterThan(0);
    expect(aView[0].text).toContain('你的点数');
    expect(aView[0].scope).toEqual({ kind: 'seat', seatId: a.seat.id });
    const bView = (await host.history(b.seat.cooId, { since: 0, limit: 200 }))
      .filter((event) => event.type === 'parlor.table.turn');
    expect(bView.length).toBe(0);

    // 两人依次停牌，骰子桌结束并写一条公开战绩。
    clock.now += 100;
    const prepare = vi.spyOn(db, 'prepare');
    try {
      await act(host, A, { type: 'stand' }, 'stand-a');
      if (db.kind === 'postgres') {
        const locks = prepare.mock.calls.map(([sql]) => sql).filter(sql => sql.endsWith('FOR UPDATE'));
        expect(locks.slice(0, 2)).toEqual([
          'SELECT id FROM rooms WHERE id = ? FOR UPDATE',
          'SELECT revision FROM tables WHERE id = ? FOR UPDATE',
        ]);
      }
    } finally {
      prepare.mockRestore();
    }
    clock.now += 100;
    await act(host, B, { type: 'stand' }, 'stand-b');
    const all = await host.history(B, { since: 0, limit: 200 });
    const end = all.find(event => event.type === 'parlor.table.end');
    const revealed = end?.data?.revealed as { id: string; total: number }[];
    expect(revealed).toHaveLength(2);
    const results = await db.prepare(
      'SELECT seat_id, score, rank FROM table_seat_results WHERE table_id = ?',
    ).all(opened.tableId);
    expect(results).toHaveLength(revealed.length);
    expect(results).toEqual(expect.arrayContaining(revealed.map(seat => ({
      seat_id: seat.id, score: seat.total, rank: 1 + revealed.filter(other => other.total > seat.total).length,
    }))));
    expect((await host.tablePublic())?.status).toBe('ended');
    // 结束就是下桌：不再有私视图；结果仍留在公开摘要与事件里。
    expect(await host.tablePrivate(a.seat.id)).toBeNull();
    expect((await host.tablePublic())?.text).toContain('结束');
  });

  it('一局骰子结完：重新入桌的人也记一次战绩，没有押注或底池', async () => {
    fixture = await setup();
    const { host, clock } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    const { tableId } = await host.openTable(A, { game: 'dice' });
    await host.joinTable(B, tableId);
    await host.leaveTable(B, tableId);
    await host.joinTable(B, tableId);
    await host.startTable(A);

    clock.now += 100;
    await act(host, A, { type: 'stand' }, 'stand-a');
    clock.now += 100;
    await act(host, B, { type: 'stand' }, 'stand-b');

    const ledger = new LedgerDb(fixture.db);
    const summary = await ledger.summaryFor(A);
    expect(summary.games).toBe(1);
    expect(summary.byGame[0]).toMatchObject({ game: 'dice', label: '骰子', games: 1 });
    expect(await ledger.summaryFor(B)).toMatchObject({ games: 1 });
    const result = await host.tablePublic();
    const winners = Array.isArray(result?.winners) ? result.winners : [];
    expect(winners.length).toBeGreaterThan(0);
    // 牌桌不产生任何持有量：谁也没押，谁也没分底池。
    expect(await ledger.heldGifts(A)).toEqual({});
    expect(await ledger.heldGifts(B)).toEqual({});
  });

  it('评级赛果与公开赢家冲突时仍提交普通结算，评级零行并留日志', async () => {
    fixture = await setup();
    const { db, host } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    const { tableId } = await host.openTable(A, { game: 'dice' });
    await host.joinTable(B);
    await host.startTable(A);

    const play = DiceTable.prototype.act;
    const inconsistent = vi.spyOn(DiceTable.prototype, 'act').mockImplementation(function (this: DiceTable, ...args) {
      const step = play.apply(this, args);
      if (!step.ended) return step;
      const seatResults = step.seatResults!.map(result => ({ ...result, rank: 2 }));
      return { ...step, seatResults };
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await act(host, A, { type: 'stand' }, 'invalid-rating-a');
      await act(host, B, { type: 'stand' }, 'invalid-rating-b');
      expect(log).toHaveBeenCalledWith('parlor: 等级分赛果缺失或不一致', 'dice', tableId);
    } finally {
      inconsistent.mockRestore();
      log.mockRestore();
    }

    expect(await host.tablePublic(tableId)).toMatchObject({ status: 'ended' });
    expect(await new LedgerDb(db).summaryFor(A)).toMatchObject({ games: 1 });
    expect(await db.prepare('SELECT kind, payload_json FROM table_finalizations WHERE table_id = ?').get(tableId))
      .toMatchObject({ kind: 'result', payload_json: { ratingSkipped: 'invalid_seat_results' } });
    expect(await db.prepare('SELECT seat_id FROM table_seat_results WHERE table_id = ?').all(tableId)).toEqual([]);
  });

  it('游戏锁：未开局也锁，退桌/收桌后才放行', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    await host.openTable(A, { game: 'dice' });
    await host.joinTable(B);

    await expect(host.leave(A)).rejects.toThrow(/先退桌|收起来/);
    await expect(host.leave(B)).rejects.toThrow(/先退桌/);
    await expect(host.switchTo(B, 'other', {})).rejects.toThrow(/先退桌/);

    // 非开桌的人退桌，自己解锁；开桌的人还在锁里。
    await host.leaveTable(B);
    await expect(host.leave(B)).resolves.not.toThrow();
    await expect(host.leave(A)).rejects.toThrow(/收起来/);

    // 开桌的人离桌 = 收桌，整张桌子结束。
    const closed = await host.leaveTable(A);
    expect(closed.closed).toBe(true);
    expect(await host.tablePublic()).toBeUndefined();
    await expect(host.leave(A)).resolves.not.toThrow();
  });

  it('开局后谁都不能退桌或换房', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    await host.openTable(A, { game: 'dice' });
    await host.joinTable(B);
    await host.startTable(A);

    await expect(host.leaveTable(A)).rejects.toThrow(/已经开始/);
    await expect(host.leave(A)).rejects.toThrow(/牌局还没结束/);
    await expect(host.switchTo(B, 'other', {})).rejects.toThrow(/牌局还没结束/);
  });

  it('等人桌连续 30 分钟无活动收起，10 分钟仍保留，锁跟着解除', async () => {
    fixture = await setup();
    const { host, clock } = fixture;
    await enter(host, A, '阿岚');
    await host.openTable(A, { game: 'dice' });
    await host.tickClock();
    expect((await host.tablePublic())?.status).toBe('open');

    clock.now += 10 * 60_000 + 1;
    await host.tickClock();
    expect((await host.tablePublic())?.status).toBe('open');
    clock.now += 20 * 60_000;
    await host.tickClock();
    expect(await host.tablePublic()).toBeUndefined();
    expect(await host.tableLock(A)).toBeNull();
    expect((await host.history(A, { since: 0, limit: 100 })).some((event) => event.type === 'parlor.table.cancel')).toBe(true);
  });

  it('入座、退座和有效桌聊重置等待期限，查看不续期，重启沿用存下的期限', async () => {
    const file = fileDb();
    fixture = await setup(file);
    const { host, clock, db } = fixture;
    await enter(host, A, '阿岚'); await enter(host, B, '小满');
    const opened = await host.openTable(A, { game: 'dice' });
    clock.now += 29 * 60_000;
    await host.joinTable(B);
    clock.now += 29 * 60_000;
    await host.tickClock();
    expect((await host.tablePublic())?.status).toBe('open');
    await host.leaveTable(B);
    clock.now += 29 * 60_000;
    await host.tableSay(A, '再等一会儿');
    const saved = await db.prepare('SELECT deadline_at FROM tables WHERE id = ?').get(opened.tableId) as { deadline_at: number };
    expect(saved.deadline_at).toBe(clock.now + 30 * 60_000);
    const resumed = await RoomHost.create(db, 'lobby', { now: () => clock.now });
    clock.now += 29 * 60_000;
    await resumed.tickClock();
    expect((await resumed.tablePublic())?.status).toBe('open');
    await resumed.snapshot(A);
    await expect(resumed.tableSay(A, '')).rejects.toThrow();
    clock.now += 60_000;
    await resumed.tickClock();
    expect(await resumed.tablePublic()).toBeUndefined();
  });
});

describe('客厅牌桌（斗地主）与桌聊', () => {
  it('桌聊记录点名对象并支持短号，桌外人不在接收范围', async () => {
    fixture = await setup();
    const { host, clock } = fixture;
    await enter(host, A, '阿岚');
    const b = await enter(host, B, '小满');
    const c = await enter(host, C, '小柚');
    await host.openTable(A, { game: 'ddz' });
    await host.joinTable(B);
    const said = await host.tableSay(A, '@小满 @小柚 一起看看');
    expect(said.mentions).toEqual([b.seat.id]);
    expect(said.scope).toMatchObject({ kind: 'table' });
    if (said.scope.kind === 'table') expect(said.scope.seats).not.toContain(c.seat.id);
    clock.now += 100;
    const shortHandle = (await host.snapshot(B)).seat.handle;
    expect(shortHandle).toBeTruthy();
    const handle = await host.tableSay(A, `@#${shortHandle} 短号点名`);
    expect(handle.mentions).toEqual([b.seat.id]);
  });

  it('开桌补脚本陪练；桌内说话只有同桌看得到', async () => {
    fixture = await setup();
    const { host, clock } = fixture;
    const a = await enter(host, A, '阿岚');
    const b = await enter(host, B, '小满');
    await enter(host, C, '小柚');

    await host.openTable(A, { game: 'ddz' });
    await host.joinTable(B);
    const started = await host.startTable(A);
    expect(started.seats).toEqual(['阿岚', '小满', '陪练甲（脚本）']);

    clock.now += 100;
    const said = await host.tableSay(A, '这把我要地主');
    expect(said.scope).toMatchObject({ kind: 'table' });

    const bEvents = texts(await host.history(b.seat.cooId, { since: 0, limit: 200 }));
    expect(bEvents).toContain('这把我要地主');
    // 不在桌上的第三人看不到桌内话。
    const cEvents = texts(await host.history(C, { since: 0, limit: 200 }));
    expect(cEvents).not.toContain('这把我要地主');
    await expect(host.tableSay(C, '我也想插一句')).rejects.toThrow(/不在任何牌桌上/);

    // 脚本轮到时会自动叫地主（1.5 秒后由时钟代打）。
    clock.now += 100;
    await act(host, A, { move: 'bid', call: false }, 'bid-a');
    clock.now += 100;
    await act(host, B, { move: 'bid', call: false }, 'bid-b');
    clock.now += 2_000;
    await host.tickClock();
    const events = await host.history(a.seat.cooId, { since: 0, limit: 200 });
    expect(events.some((event) => event.data?.seat === 'bot1')).toBe(true);
  });

  it('牌局结束后桌内说话被拒，公开结果留在快照里', async () => {
    fixture = await setup();
    const { host, clock } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    await host.openTable(A, { game: 'dice' });
    await host.joinTable(B);
    await host.startTable(A);
    clock.now += 100;
    await act(host, A, { type: 'stand' }, 'stand-a');
    clock.now += 100;
    await act(host, B, { type: 'stand' }, 'stand-b');

    // 打完就下桌：桌聊也按「不在桌上」拒绝（不是「这桌结束了」）。
    await expect(host.tableSay(A, '结束了还说')).rejects.toThrow(/不在任何牌桌上/);
    const snapshot = await host.snapshot(A, {});
    expect(snapshot.table?.status).toBe('ended');
    expect(snapshot.tablePrivate).toBeNull();
    expect(snapshot.ledger?.games).toBe(1);
  });
});

describe('重启与持久化', () => {
  it('短停机续局：牌与轮次都不变，还能接着打', async () => {
    const file = fileDb();
    fixture = await setup(file);
    const { host } = fixture;
    await enter(host, A, '阿岚');
    const b = await enter(host, B, '小满');
    const c = await enter(host, C, '小柚');
    const opened = await host.openTable(A, { game: 'dice' });
    await host.joinTable(B);
    await host.joinTable(C);
    await host.leaveTable(C);
    await host.startTable(A);
    // 旧库可能留下一个和牌桌存档不一致的退桌时间。
    const leftAt = fixture.clock.now;
    await fixture.db.prepare('UPDATE table_seats SET left_at = ? WHERE table_id = ? AND seat_id = ?')
      .run(leftAt, opened.tableId, b.seat.id);

    // 模拟进程重启：关库、重开、新的 RoomHost（引擎已不在内存里）。
    await fixture.close();
    const db = await openTestDb(file);
    const restarted = await RoomHost.create(db, 'lobby', { now: () => 1_760_000_100_000 });
    fixture = { db, host: restarted, clock: { now: 1_760_000_100_000 }, close: () => closeTestDb(db) };

    expect(opened.tableId).toBeTruthy();
    const seatRow = db.prepare('SELECT left_at FROM table_seats WHERE table_id = ? AND seat_id = ?');
    expect(await seatRow.get(opened.tableId, b.seat.id)).toMatchObject({ left_at: null });
    expect(await seatRow.get(opened.tableId, c.seat.id)).toMatchObject({ left_at: leftAt });
    expect((await restarted.tablePublic())?.status).toBe('playing');
    expect((await restarted.snapshot(A, { limit: 1 })).tablePrivate?.text).toContain('你的点数');
    const events = await restarted.history(A, { since: 0, limit: 200 });
    expect(events.some((event) => event.type === 'parlor.table.resume')).toBe(true);

    // 恢复之后还能接着打，并正常结算。
    await act(restarted, A, { type: 'stand' }, 'resume-a');
    await act(restarted, B, { type: 'stand' }, 'resume-b');
    expect((await restarted.tablePublic())?.status).toBe('ended');
  });

  it('停机超过 30 分钟：这局作废，写一条 refund 终态', async () => {
    const file = fileDb();
    fixture = await setup(file);
    const { host } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    const opened = await host.openTable(A, { game: 'dice' });
    await host.joinTable(B);
    await host.startTable(A);

    await fixture.close();
    const db = await openTestDb(file);
    const later = 1_760_000_000_000 + 31 * 60_000;
    const restarted = await RoomHost.create(db, 'lobby', { now: () => later });
    fixture = { db, host: restarted, clock: { now: later }, close: () => closeTestDb(db) };

    expect(await restarted.tablePublic()).toBeUndefined();
    const events = await restarted.history(A, { since: 0, limit: 200 });
    expect(events.some((event) => event.text.includes('停机超过'))).toBe(true);
    // 作废只留一条终态：没有钱要退，也没有新的账本条目。
    const fin = await db.prepare('SELECT kind FROM table_finalizations WHERE table_id = ?').get(opened.tableId) as { kind: string };
    expect(fin.kind).toBe('refund');
    expect(await db.prepare('SELECT seat_id FROM table_seat_results WHERE table_id = ?').all(opened.tableId)).toEqual([]);
    expect((await new LedgerDb(db).summaryFor(A)).games).toBe(0);
  });

  it('快照带着牌桌、私视图与账本摘要', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    await host.openTable(A, { game: 'dice' });
    await host.joinTable(B);
    await host.startTable(A);

    const snapshot = await host.snapshot(A, {});
    expect(snapshot.table).toMatchObject({ game: 'dice', status: 'playing', host: expect.any(String) });
    expect(snapshot.tablePrivate?.text).toContain('你的点数');
    expect(snapshot.ledger?.games).toBe(0);
    expect(Array.isArray(snapshot.ledgerRoom)).toBe(true);
  });
});

describe('客厅牌桌（快局大富翁）', () => {
  const D = 'coo-dddddddd';

  it('四人开局后能落库一手并拒绝旧版本', async () => {
    fixture = await setup();
    const { host, clock, db } = fixture;
    await db.prepare(
      'INSERT INTO coos(id, kind, display_name, secret_hash, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    ).run(D, 'pet', '小禾', null, clock.now);

    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    await enter(host, C, '小柚');
    await enter(host, D, '小禾');

    await host.openTable(A, { game: 'monopoly2d' }, 'm2d-open');
    await host.joinTable(B);
    await host.joinTable(C);
    await host.joinTable(D);
    const started = await host.startTable(A);

    // 先手是服务端抽的：从四份私视图里找出当前席位。
    let actor = '';
    let turnNo = 0;
    for (const id of [A, B, C, D]) {
      const snapshot = await host.snapshot(id, { limit: 1 });
      const priv = snapshot.tablePrivate as { canAct?: boolean; turnNo?: number } | null | undefined;
      if (priv?.canAct === true) {
        actor = id;
        turnNo = Number(priv.turnNo);
        break;
      }
    }
    expect(actor).not.toBe('');
    expect(turnNo).toBe(1);

    const rolled = await act(host, actor, { type: 'monopoly2d_action', move: 'roll', turnNo }, 'm2d-roll-1');
    expect(rolled.revision).toBeGreaterThan(started.revision);

    // 旧版本一律拒：这一手已经过去了。
    await expect(host.tableAction(actor, { type: 'monopoly2d_action', move: 'roll', turnNo }, {
      revision: started.revision,
      requestId: 'm2d-stale',
    })).rejects.toThrow(/旧桌面|过去的/);

    // 落库的状态能再读出来：桌号、阶段与公开金币都在。
    const snapshot = await host.snapshot(A, {});
    expect(snapshot.table?.game).toBe('monopoly2d');
    expect(['await_roll', 'await_buy']).toContain(String((snapshot.table as { phase?: string } | null)?.phase));
    expect(Array.isArray((snapshot.table as { cells?: unknown[] } | null)?.cells)).toBe(true);
  });

  it('重启宿主后从落库快照恢复，不重掷', async () => {
    fixture = await setup();
    const { host, clock, db } = fixture;
    await db.prepare(
      'INSERT INTO coos(id, kind, display_name, secret_hash, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    ).run(D, 'pet', '小禾', null, clock.now);
    for (const [id, name] of [[A, '阿岚'], [B, '小满'], [C, '小柚'], [D, '小禾']] as const) {
      await enter(host, id, name);
    }
    const opened = await host.openTable(A, { game: 'monopoly2d' });
    await host.joinTable(B);
    await host.joinTable(C);
    await host.joinTable(D);
    await host.startTable(A);

    let actor = '';
    let turnNo = 0;
    for (const id of [A, B, C, D]) {
      const snapshot = await host.snapshot(id, { limit: 1 });
      const priv = snapshot.tablePrivate as { canAct?: boolean; turnNo?: number } | null | undefined;
      if (priv?.canAct === true) { actor = id; turnNo = Number(priv.turnNo); break; }
    }
    await act(host, actor, { type: 'monopoly2d_action', move: 'roll', turnNo }, 'm2d-roll-2');
    const before = await host.snapshot(A, {});
    const beforeTable = before.table as { seats?: Array<{ pos: number; cash: number }>; turnNo?: number } | null;

    const restarted = await RoomHost.create(db, 'lobby', { now: () => clock.now + 1_000 });
    const after = await restarted.snapshot(A, {});
    const afterTable = after.table as { seats?: Array<{ pos: number; cash: number }>; turnNo?: number } | null;
    expect(afterTable?.turnNo).toBe(beforeTable?.turnNo);
    expect(afterTable?.seats?.map((seat) => seat.pos)).toEqual(beforeTable?.seats?.map((seat) => seat.pos));
    expect(opened.tableId).toBeTruthy();
  });
});

describe('客厅牌桌（五子棋）', () => {
  it('落子事务发现数据库版本已推进时返回库内版本，旧落子不提交', async () => {
    fixture = await setup();
    const { host, db } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    const { tableId } = await host.openTable(A, { game: 'gomoku' });
    await host.joinTable(B);
    const { revision } = await host.startTable(A);
    await db.prepare('UPDATE tables SET revision = revision + 1 WHERE id = ?').run(tableId);
    await expect(host.tableAction(A, { row: 7, col: 7 }, { revision, requestId: 'stale-db' }))
      .rejects.toMatchObject({ code: 'conflict', tableId, currentRevision: revision + 1 });
    expect(await host.tablePublic(tableId)).toMatchObject({ revision: revision + 1 });
    expect((await host.tablePublic(tableId))?.last).toBeUndefined();
    const view = await host.tableSlice(A, tableId);
    expect(view.tablePrivate?.revision).toBe(revision + 1);
    await expect(host.tableAction(A, { row: 7, col: 7 }, { revision: revision + 1, requestId: 'after-read' }))
      .resolves.toMatchObject({ revision: revision + 2 });
  });

  it('双宿主冲突同步最新棋盘和版本，旧动作不重放，查桌后可重新决策', async () => {
    fixture = await setup();
    const { host, db, clock } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');
    const { tableId } = await host.openTable(A, { game: 'gomoku' });
    await host.joinTable(B);
    const { revision } = await host.startTable(A);
    const other = await RoomHost.create(db, 'lobby', { now: () => clock.now });
    const move = { row: 7, col: 7 };
    await expect(host.tableAction(A, move, { revision, requestId: 'stale-write' }))
      .rejects.toMatchObject({ currentRevision: revision + 1 });
    expect((await host.tablePublic(tableId))?.revision).toBe(revision + 1);
    expect((await host.tablePublic(tableId))?.last).toBeUndefined();
    // 另一席查询或动作路由读取公开桌面，不等于本人看过新棋盘。
    await host.snapshot(B);
    await expect(host.tableAction(A, move, { revision: revision + 1, requestId: 'blind-retry' }))
      .rejects.toMatchObject({ currentRevision: revision + 1 });
    await other.tableAction(A, { row: 6, col: 6 }, { revision: revision + 1, requestId: 'other-place' });
    // 内存版本与请求也不一致时，应回读最新提交，不用内存旧值报错。
    await expect(host.tableAction(A, move, { revision, requestId: 'stale-input' }))
      .rejects.toMatchObject({ currentRevision: revision + 2 });
    const current = await host.snapshot(B);
    expect(current.table).toMatchObject({ revision: revision + 2, last: { row: 6, col: 6 } });
    expect(current.tablePrivate).toMatchObject({ revision: revision + 2, canAct: true });
    await host.tableAction(B, move, { revision: revision + 2, requestId: 'new-decision' });
    expect(await host.tablePublic(tableId)).toMatchObject({ revision: revision + 3, last: move });
  });

  it('满桌唤醒按桌和 Coo 间隔一分钟，新补位者可即时收到', async () => {
    fixture = await setup();
    const { host, clock } = fixture;
    await enter(host, A, '阿岚');
    const b = await enter(host, B, '小满');
    const c = await enter(host, C, '小柚');
    const { tableId } = await host.openTable(A, { game: 'gomoku' }, 'open-gomoku');
    const notices = async (cooId: string) => (await host.snapshot(cooId)).events
      .filter(event => event.type === 'parlor.table.full' && event.data?.tableId === tableId);
    const filledAt = clock.now;
    await host.joinTable(B, tableId, 'first-fill');
    expect(await notices(A)).toHaveLength(1);
    expect(await notices(B)).toHaveLength(1);

    clock.now += 10_000;
    await host.leaveTable(B, tableId, 'leave-first-fill');
    await host.leave(B, b.seat.id);
    const returned = await enter(host, B, '小满');
    expect(returned.seat.id).not.toBe(b.seat.id);
    await host.joinTable(B, tableId, 'same-coo-new-seat');
    expect(await notices(A)).toHaveLength(1);
    expect(await notices(B)).toEqual([]);

    await host.leaveTable(B, tableId, 'leave-for-new-player');
    await host.joinTable(C, tableId, 'new-player-fills');
    const newPlayerNotices = await notices(C);
    expect(newPlayerNotices).toHaveLength(1);
    expect(newPlayerNotices[0].scope).toEqual({ kind: 'table', tableId, seats: [c.seat.id] });
    expect(await notices(A)).toHaveLength(1);

    clock.now = filledAt + TABLE_FULL_NOTICE_COOLDOWN_MS;
    await host.leaveTable(C, tableId, 'leave-after-cooldown');
    await host.joinTable(B, tableId, 'fill-after-cooldown');
    expect(await notices(A)).toHaveLength(2);
    expect(await notices(B)).toHaveLength(1);
  });

  it('五子棋重启后保留对局和有效落子，旧版本被拒', async () => {
    fixture = await setup();
    const { host, clock, db } = fixture;
    await enter(host, A, '阿岚');
    await enter(host, B, '小满');

    // 开桌写的是与线上同一条存储路径：桌号、游戏和最后一手都要能原样读回。
    const opened = await host.openTable(A, { game: 'gomoku' });
    await host.joinTable(B);
    const started = await host.startTable(A);

    const before = await host.snapshot(A, { limit: 1 });
    const priv = before.tablePrivate as { canAct?: boolean } | null | undefined;
    expect(priv?.canAct).toBe(true);
    await host.tableAction(A, { type: 'gomoku_action', row: 7, col: 7 }, {
      revision: started.revision,
      requestId: 'gomoku-black-1',
    });
    await expect(host.tableAction(A, { type: 'gomoku_action', row: 8, col: 8 }, {
      revision: started.revision,
      requestId: 'gomoku-stale',
    })).rejects.toThrow(/旧桌面|过去的/);

    // 落库的状态能再读出来：桌号、游戏与已下的那一手都在。
    const restarted = await RoomHost.create(db, 'lobby', { now: () => clock.now + 1_000 });
    const after = await restarted.snapshot(A, {});
    const table = after.table as { id?: string; game?: string; last?: { row: number; col: number } } | null;
    expect(table?.id).toBe(opened.tableId);
    expect(table?.game).toBe('gomoku');
    expect(table?.last).toEqual(expect.objectContaining({ row: 7, col: 7 }));
    expect(JSON.stringify(after)).not.toContain('_activityActions');
    for (const [index, player] of [B, A, B, A, B].entries()) {
      await act(restarted, player, { row: player === A ? 7 : 8, col: 8 + index }, 'after-restart-' + index);
    }
    await act(restarted, A, { resign: true }, 'resign-after-restart');
    const finalized = await db.prepare('SELECT payload_json FROM table_finalizations WHERE table_id = ?')
      .get<{ payload_json: { activityPlayers: unknown[] } }>(opened.tableId);
    expect(finalized?.payload_json.activityPlayers).toEqual(expect.arrayContaining([
      { cooId: A, team: null }, { cooId: B, team: null },
    ]));
  });

  it.each([
    { name: '开局即认输', manualTurns: 0, autoTurns: 0 },
    { name: '把第三手留给认输', manualTurns: 5, autoTurns: 0 },
    { name: '服务器替双方各落子三手', manualTurns: 0, autoTurns: 6 },
  ])('五子棋$name仍结算等级分，活跃局要求双方各实际下三手', async ({ manualTurns, autoTurns }) => {
    fixture = await setup();
    const { host, clock, db } = fixture;
    await enter(host, A, '阿岚'); await enter(host, B, '小满');
    const { tableId } = await host.openTable(A, { game: 'gomoku' });
    await host.joinTable(B); await host.startTable(A);
    for (let i = 0; i < manualTurns; i++) {
      await act(host, i % 2 === 0 ? A : B, { row: i % 2, col: Math.floor(i / 2) }, 'manual-' + i);
    }
    for (let i = 0; i < autoTurns; i++) {
      clock.now = (await host.nextWakeAt())!;
      await host.tickClock();
    }
    await act(host, (manualTurns + autoTurns) % 2 === 0 ? A : B, { resign: true }, 'resign');
    const finalized = await db.prepare('SELECT kind, payload_json FROM table_finalizations WHERE table_id = ?')
      .get<{ kind: string; payload_json: Record<string, unknown> }>(tableId);
    expect(finalized?.kind).toBe('result');
    expect(finalized?.payload_json).not.toHaveProperty('activityPlayers');
    const ratedSeats = await db.prepare('SELECT coo_id FROM table_seat_results WHERE table_id = ?').all(tableId);
    expect(ratedSeats).toHaveLength(2);
  });
});

describe('再来一局', () => {
  it('先并入本厅同玩法的空桌，坐满后才新开一张', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚'); await enter(host, B, '小满'); await enter(host, C, '小柚');

    const first = await host.rematchTable(A, { game: 'gomoku' }, 'rm-1');
    expect(first).toMatchObject({ game: 'gomoku', created: true, joined: true });

    // 第二个人点同款按钮：并进同一张桌，不再开第二张。
    const second = await host.rematchTable(B, { game: 'gomoku' }, 'rm-2');
    expect(second).toMatchObject({ tableId: first.tableId, created: false, joined: true });

    // 已经在这张桌上的人再点一次：原样返回，既不开新桌也不报错。
    const again = await host.rematchTable(A, { game: 'gomoku' }, 'rm-3');
    expect(again).toMatchObject({ tableId: first.tableId, created: false, joined: false });

    // 五子棋两席已经满了，第三个人只能开一张新的。
    const third = await host.rematchTable(C, { game: 'gomoku' }, 'rm-4');
    expect(third.created).toBe(true);
    expect(third.tableId).not.toBe(first.tableId);
  });

  it('已在别的玩法桌上时按一人一桌拒绝，不硬塞进第二张', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    await host.openTable(A, { game: 'ddz' }, 'open-ddz');
    await expect(host.rematchTable(A, { game: 'gomoku' }, 'rm-x'))
      .rejects.toThrow(/一人同时只参与一张/);
  });

  it('不在任何桌上又不指定玩法时明确报错，不瞎开一张', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    await expect(host.rematchTable(A, {}, 'rm-none')).rejects.toThrow(/指定玩法/);
  });
});

describe('随机先手与再来一局的边界', () => {
  it('五子棋抽到第二席执黑时，第二个人仍能入座并开局', async () => {
    fixture = await setup(undefined, 1);
    const { host } = fixture;
    await enter(host, A, '阿岚'); await enter(host, B, '小满');
    const opened = await host.openTable(A, { game: 'gomoku' }, 'g-open');
    // 待开局时桌上只有桌主一席，存档却已经写着「第二席执黑」；入座会重建引擎。
    await host.joinTable(B, opened.tableId, 'g-join');
    await host.startTable(A, opened.tableId, 'g-start');
    const view = (await host.snapshot(B, { limit: 1 })).tablePrivate as { turn?: string } | undefined;
    // 桌面上的 turn 是席位 id，不是 coo id。
    expect(view?.turn).toBe((await host.seatOf(B))?.id);
  });

  it('斗地主抽到第二席先叫时，开局由那一席先叫', async () => {
    fixture = await setup(undefined, 1);
    const { host } = fixture;
    await enter(host, A, '阿岚'); await enter(host, B, '小满'); await enter(host, C, '小柚');
    const opened = await host.openTable(A, { game: 'ddz' }, 'd-open');
    await host.joinTable(B, opened.tableId, 'd-join-b');
    await host.joinTable(C, opened.tableId, 'd-join-c');
    // 开局前引擎会被快照重建一次，先叫席位必须活过这一趟。
    await host.startTable(A, opened.tableId, 'd-start');
    const view = (await host.snapshot(B, { limit: 1 })).tablePrivate as { turn?: string } | undefined;
    expect(view?.turn).toBe((await host.seatOf(B))?.id);
  });

  it('狼人杀再来一局按请求人数选桌，不往人数不符的桌里塞', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚'); await enter(host, B, '小满');
    const sixSeat = await host.openTable(A, { game: 'werewolf', seatCount: 6 }, 'w6-open');
    await host.leaveTable(A, sixSeat.tableId, 'w6-leave');
    const twelve = await host.rematchTable(B, { game: 'werewolf', seatCount: 12 }, 'w12-rematch');
    expect(twelve.created).toBe(true);
    expect(twelve.tableId).not.toBe(sixSeat.tableId);
  });

  it.runIf(pgTestEnabled())('狼人杀候场只在客户端版本变化时等待房间写锁', async () => {
    fixture = await setup();
    const { host, db, clock } = fixture;
    await enter(host, A, '阿岚');
    const { tableId, receipt } = await host.openTable(A, { game: 'werewolf', clientVersion: '0.59.0' });
    const before = await host.tablePublic(tableId);
    expect(before).toMatchObject({ revision: receipt.revision, openDeadline: expect.any(Number) });
    clock.now += 1000;

    let markLocked!: () => void;
    let unlock!: () => void;
    const locked = new Promise<void>(resolve => { markLocked = resolve; });
    const held = new Promise<void>(resolve => { unlock = resolve; });
    const writer = withTransaction(db, async () => {
      await lockRoomRow(db, host.roomId);
      markLocked();
      await held;
    });
    const refreshUnderLock = (version: string) => withTransaction(db, async () => {
      await db.exec("SET LOCAL lock_timeout = '250ms'");
      return host.refreshClientVersion(A, version);
    });
    try {
      await Promise.race([locked, writer]);
      await expect(refreshUnderLock('0.59.0')).resolves.toBe(false);
      await expect(refreshUnderLock('0.60.0')).rejects.toMatchObject({ code: '55P03' });
    } finally {
      unlock();
      await writer;
    }

    const persisted = db.prepare('SELECT revision FROM tables WHERE id = ?');
    expect(await persisted.get(tableId)).toEqual({ revision: receipt.revision });
    await expect(host.refreshClientVersion(A, '0.60.0')).resolves.toBe(true);
    await expect(host.refreshClientVersion(A, '0.60.0')).resolves.toBe(false);
    expect(await persisted.get(tableId)).toEqual({ revision: receipt.revision + 1 });
    expect(await host.tablePublic(tableId)).toMatchObject({ openDeadline: before?.openDeadline });
  });

  it('狼人杀 12 人桌按实际人数在第 12 人入座时提醒', async () => {
    fixture = await setup();
    const { host } = fixture;
    const seats = [[A, '阿岚'], [B, '小满'], [C, '小柚'], [D, '客四'], [E, '客五'], [F, '客六'], [G, '客七'], [H, '客八'], [I, '客九'], [J, '客十'], [K, '客十一'], [L, '客十二']] as const;
    for (const [id, name] of seats) await enter(host, id, name);
    const opened = await host.rematchTable(A, { game: 'werewolf', seatCount: 12 }, 'w12-open');
    for (const [id] of seats.slice(1, 9)) await host.joinTable(id, opened.tableId, `w12-join-${id}`);
    // 桌上已有 9 人（固定 9 席的默认容量），但这一桌是 12 人局，第十个人应该还能进。
    const tenth = await host.rematchTable(J, { game: 'werewolf', seatCount: 12 }, 'w12-tenth');
    expect(tenth.tableId).toBe(opened.tableId);
    expect(tenth.created).toBe(false);
    const fullNotices = async () => (await host.snapshot(A)).events.filter(event => event.type === 'parlor.table.full');
    expect(await fullNotices()).toEqual([]);
    await host.joinTable(K, opened.tableId, 'w12-eleventh');
    await host.joinTable(L, opened.tableId, 'w12-twelfth');
    expect(await fullNotices()).toMatchObject([{ data: { tableId: opened.tableId, capacity: 12 } }]);
  });

  it('同一个再来一局请求号重传不会另开一桌', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    const opened = await host.openTable(A, { game: 'ddz' }, 'open-1');
    const same = await host.rematchTable(A, { game: 'ddz' }, 'rm-dup');
    expect(same.tableId).toBe(opened.tableId);
    await host.leaveTable(A, opened.tableId, 'leave-1');
    // 同一次请求的重传：要重放上一张桌的回执，而不是再开一张。
    const again = await host.rematchTable(A, { game: 'ddz' }, 'rm-dup');
    expect(again.tableId).toBe(same.tableId);
  });
});

describe('再来一局的并发与重放边界', () => {
  it('两人同时抢最后一席时，落选的人另开一桌而不是收到满桌错误', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚'); await enter(host, B, '小满');
    await enter(host, C, '小柚'); await enter(host, D, '客四');
    const opened = await host.openTable(A, { game: 'ddz' }, 'race-open');
    await host.joinTable(B, opened.tableId, 'race-join-b');
    // 斗地主三席，剩最后一席；两人的候选都是同一张桌。
    const settled = await Promise.allSettled([
      host.rematchTable(C, { game: 'ddz' }, 'race-c'),
      host.rematchTable(D, { game: 'ddz' }, 'race-d'),
    ]);
    const failed = settled.filter((entry) => entry.status === 'rejected');
    expect(failed).toEqual([]);
    const ids = settled.map((entry) => (entry.status === 'fulfilled' ? entry.value.tableId : ''));
    // 一个并入原桌、一个另开新桌，谁也不该被拒。
    expect(new Set(ids).size).toBe(2);
    expect(ids).toContain(opened.tableId);
    const winner = ids[0] === opened.tableId ? C : D;
    const loser = winner === C ? D : C;
    const fullNotices = async (cooId: string) => (await host.snapshot(cooId)).events
      .filter(event => event.type === 'parlor.table.full');
    await host.rematchTable(winner, { game: 'ddz' }, winner === C ? 'race-c' : 'race-d');
    const notices = await fullNotices(A);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ data: { tableId: opened.tableId, capacity: 3 } });
    expect(await fullNotices(B)).toEqual(notices);
    expect(await fullNotices(winner)).toEqual(notices);
    expect(await fullNotices(loser)).toEqual([]);
  });

  it('同一请求号并发重传，两次都返回同一张桌且不报唯一键冲突', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    const opened = await host.openTable(A, { game: 'ddz' }, 'cc-open');
    const settled = await Promise.allSettled([
      host.rematchTable(A, { game: 'ddz' }, 'cc-dup'),
      host.rematchTable(A, { game: 'ddz' }, 'cc-dup'),
    ]);
    expect(settled.filter((entry) => entry.status === 'rejected')).toEqual([]);
    const ids = settled.map((entry) => (entry.status === 'fulfilled' ? entry.value.tableId : ''));
    expect(ids).toEqual([opened.tableId, opened.tableId]);
  });

  it('同一张开桌单顺序重传，返回原桌而不是「一人一桌」冲突', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    const first = await host.openTable(A, { game: 'ddz' }, 'open-dup');
    // 重传同一张单时人已经坐在桌上了：这就是并发重传的第二个人拿到房间锁时的处境，
    // 「一人一桌」的检查如果排在回执查询前面，同一张单会被当成冲突拒掉。
    const again = await host.openTable(A, { game: 'ddz' }, 'open-dup');
    expect(again.tableId).toBe(first.tableId);
    expect(again.receipt).toMatchObject({ tableId: first.tableId });
  });

  it('空厅里同一请求并发重传，两次拿到同一份回执且只开一张桌', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    // 没有候选桌 ⇒ 两次都会走到「自己开一张」。第一个开完桌、人也坐进去了，
    // 第二个拿到房间锁时若先查「一人一桌」，就会把同一张单的第二次投递当成冲突拒掉。
    const settled = await Promise.allSettled([
      host.rematchTable(A, { game: 'ddz' }, 'race-empty'),
      host.rematchTable(A, { game: 'ddz' }, 'race-empty'),
    ]);
    expect(settled.filter((entry) => entry.status === 'rejected')).toEqual([]);
    const ids = settled.map((entry) => (entry.status === 'fulfilled' ? entry.value.tableId : ''));
    expect(ids[0]).toBe(ids[1]);
    const view = await host.snapshot(A, { limit: 1 });
    expect((view.tables ?? []).filter((table) => table.game === 'ddz')).toHaveLength(1);
    expect(view.tablePrivate?.tableId).toBe(ids[0]);
  });

  it('别人用 <请求号>#rematch 开过桌，也不能被同号的重开请求当成自己的回执', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    // 客户端完全可以合法地用这种带后缀的请求号开桌：它只是普通的 table_open。
    const opened = await host.openTable(A, { game: 'ddz' }, 'x#rematch');
    await host.leaveTable(A, opened.tableId, 'ns-leave');
    const again = await host.rematchTable(A, { game: 'ddz' }, 'x');
    expect(again.created).toBe(true);
    expect(again.tableId).not.toBe(opened.tableId);
    // 而且人是真的坐进去了，不是拿一张早关掉的桌糊过去。
    const view = (await host.snapshot(A, { limit: 1 })).tablePrivate;
    expect(view?.tableId).toBe(again.tableId);
  });

  it('回执写不进去时整笔回滚，不留「桌开了但接口报错」的半截状态', async () => {
    fixture = await setup();
    const { host, db } = fixture;
    await enter(host, A, '阿岚');
    // 只拦这一次请求的回执写入：模拟回执落库失败（磁盘、触发器、约束都算）。
    await db.prepare(
      "CREATE OR REPLACE FUNCTION parlor_boom_receipt() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom'; END; $$ LANGUAGE plpgsql",
    ).run();
    await db.prepare(
      "CREATE TRIGGER parlor_boom_receipt BEFORE INSERT ON action_receipts FOR EACH ROW WHEN (NEW.request_id = 'boom-rm') EXECUTE FUNCTION parlor_boom_receipt()",
    ).run();
    await expect(host.rematchTable(A, { game: 'ddz' }, 'boom-rm')).rejects.toThrow();
    // 开桌与回执要么一起成功、要么一起没有：不能留下玩家没坐上、却已经存在的桌。
    const view = await host.snapshot(A, { limit: 1 });
    expect(view.tablePrivate).toBeFalsy();
    expect((view.tables ?? []).filter((table) => table.game === 'ddz')).toEqual([]);
  });

  it('省略玩法的请求离桌后重传，仍按原回执返回当时的玩法与桌号', async () => {
    fixture = await setup();
    const { host } = fixture;
    await enter(host, A, '阿岚');
    const opened = await host.openTable(A, { game: 'ddz' }, 'nf-open');
    // 人在斗地主桌上、请求里不带 game：按当前桌推断，回执要记住推出来的玩法。
    const first = await host.rematchTable(A, {}, 'nf-rm');
    expect(first.game).toBe('ddz');
    await host.leaveTable(A, opened.tableId, 'nf-leave');
    // 离桌后重传：不能因为「现在没在桌上」就报「要指定玩法」。
    const replay = await host.rematchTable(A, {}, 'nf-rm');
    expect(replay.tableId).toBe(opened.tableId);
    expect(replay.game).toBe('ddz');
  });
});
