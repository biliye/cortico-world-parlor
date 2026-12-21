import { openPgTestDb, closePgTestDb } from '../helpers/pg.ts';
import { migrate, withTransaction } from '../../src/gateway/db/db.ts';
import { PG_SCHEMA_VERSION } from '../../src/gateway/storage/pg-schema.ts';
import { expect, it } from 'vitest';
import { GAME_LIST } from '../../src/gateway/games/registry.ts';
import { ACTIVITY_RESULTS_SQL, ActivityBoards, activityBonus } from '../../src/gateway/ratings/activity.ts';
import { fitRatings } from '../../src/gateway/ratings/bt.ts';
import { tableSeatCapacity } from '../../src/protocol/table-engine.ts';
import { ratedSeatResults, validSeatResults } from '../../src/gateway/hosts/table-results.ts';

it('PG v26 升级后活跃榜按结算日期走索引', async () => {
  const db = await openPgTestDb();
  try {
    await db.exec("DROP INDEX ix_table_finalizations_result_at; UPDATE meta SET value='26' WHERE key='schema_version';");
    await migrate(db);
    await migrate(db);
    expect(await db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({ value: String(PG_SCHEMA_VERSION) });
    await withTransaction(db, async () => {
      // 空库默认偏好顺序扫描，检查此查询是否能用有序索引直接输出。
      await db.exec('SET LOCAL enable_seqscan = off; SET LOCAL enable_sort = off; SET LOCAL enable_bitmapscan = off');
      const rows = await db.prepare('EXPLAIN ' + ACTIVITY_RESULTS_SQL).all<Record<string, string>>(1, 10);
      const plan = rows.map(row => row['QUERY PLAN']).join('\n');
      expect(plan).toContain('ix_table_finalizations_result_at');
      expect(plan).not.toContain('Sort Key:');
    });
  } finally {
    await closePgTestDb(db);
  }
});

it('活跃榜跨玩法共享日上限，多人局仍需有未达上限的对手', async () => {
  const db = await openPgTestDb();
  try {
    await withTransaction(db, async () => {
      await db.exec(`
        CREATE TEMP TABLE tables (id TEXT PRIMARY KEY, game TEXT);
        CREATE TEMP TABLE table_finalizations (table_id TEXT PRIMARY KEY, kind TEXT, at BIGINT, payload_json TEXT);
        CREATE TEMP TABLE coos (id TEXT PRIMARY KEY, display_name TEXT);
      `);
      const now = Date.parse('2026-12-02T12:00:00+08:00');
      const insertTable = db.prepare('INSERT INTO tables VALUES (?, ?)');
      const insertFinal = db.prepare('INSERT INTO table_finalizations VALUES (?, ?, ?, ?)');
      const insert = async (index: number, game: string, opponents: string[], kind = 'result') => {
        const activityPlayers = ['a', ...opponents].map(cooId => ({ cooId, team: null }));
        await insertTable.run(String(index), game);
        await insertFinal.run(String(index), kind, now - 10 + index, JSON.stringify({ activityPlayers }));
      };
      await insert(1, 'gomoku', ['b']);
      await insert(2, 'aeroplane', ['b']);
      await insert(3, 'four-colour', ['b']);
      await insert(4, 'four-colour', ['b', 'c']);
      await insert(5, 'go', ['d']);
      await insert(6, 'go', ['e'], 'refund');
      const boards = new ActivityBoards(db, () => now);
      expect((await boards.get('a', 2))).toMatchObject({ mine: { games: 3, activeDays: 1, position: 1 }, truncated: true });
      expect((await boards.get('b', 2)).mine.games).toBe(3);
      expect((await boards.get('e', 2)).mine.games).toBe(0);
      expect((await boards.snapshot()).gomoku.get('a')?.games).toBe(1);
      expect([0, 2, 3, 7, 8, 14, 15, 42].map(activityBonus)).toEqual([0, 0, 5, 5, 10, 10, 15, 15]);
    });
  } finally {
    await closePgTestDb(db);
  }
});

it.each(GAME_LIST.filter(game => game.rating !== 'off'))('$id 正常终局符合统一的逐席赛果契约', game => {
  const seat = (index: number) => ({
    id: `seat-${index}`, name: `玩家 ${index}`, kind: 'pet' as const, clientVersion: '0.40.0',
  });
  const host = seat(1);
  let now = 1_000;
  const engine = game.create({ host, now, seatCount: 6, requireHuman: false, turnMs: 1 });
  const capacity = tableSeatCapacity(engine);
  for (let index = 2; index <= capacity; index++) engine.join(seat(index));
  let step = engine.start(host.id, now);
  for (let turn = 0; !step.ended && turn < 500; turn++) {
    now = (engine.nextWakeAt?.(now) ?? now + 600_000) + 1;
    step = engine.tick(now) ?? step;
  }
  expect(step.ended).toBe(true);
  const end = step.events.find(event => event.type === 'parlor.table.end');
  expect(end).toBeDefined();
  const winners = end!.data!.winners as string[];
  if (game.rating === 'off') throw new Error('本测试只验证已开榜的玩法');
  expect(ratedSeatResults(game.rating, step.seatResults, engine.seatIds(), winners, end!.data!.tie === true))
    .toHaveLength(capacity);
});

it('按胜负生成并列名次，全桌和局只接受明确的和局信号', () => {
  const seats = ['a', 'b', 'c', 'd'];
  expect(ratedSeatResults('winner', null, seats, ['a', 'b'], true)).toEqual([
    { seatId: 'a', rank: 1 }, { seatId: 'b', rank: 1 }, { seatId: 'c', rank: 3 }, { seatId: 'd', rank: 3 },
  ]);
  expect(ratedSeatResults('winner', null, seats, [], true)).toEqual(seats.map(seatId => ({ seatId, rank: 1 })));
  expect(ratedSeatResults('winner', null, seats, [], false)).toBeNull();
  expect(ratedSeatResults('winner', null, seats, ['a', 'a'], true)).toBeNull();
  expect(ratedSeatResults('winner', null, seats, ['a', 'e'], false)).toBeNull();
  expect(ratedSeatResults('rank', null, seats, ['a'], false)).toBeNull();
});

it('拒绝缺席、重复席、赢家矛盾的逐席赛果，接受全桌和局', () => {
  const seats = ['a', 'b'];
  const a = { seatId: 'a', rank: 1 };
  const b = { seatId: 'b', rank: 2 };
  expect(validSeatResults(null, seats, ['a'], false)).toBe(false);
  expect(validSeatResults([a], seats, ['a'], false)).toBe(false);
  expect(validSeatResults([a, a], seats, ['a'], false)).toBe(false);
  expect(validSeatResults([a, b], seats, ['b'], false)).toBe(false);
  expect(validSeatResults([a, { ...b, rank: 1 }], seats, [], true)).toBe(true);
});

it('并列后按占用的席位数跳名次，首位并列和全桌和局分别处理', () => {
  const seats = ['a', 'b', 'c'];
  const tied = [{ seatId: 'a', rank: 1 }, { seatId: 'b', rank: 1 }];
  expect(validSeatResults([{ seatId: 'c', rank: 3 }, ...tied], seats, ['a', 'b'], true)).toBe(true);
  expect(validSeatResults([{ seatId: 'c', rank: 2 }, ...tied], seats, ['a', 'b'], true)).toBe(false);
  expect(validSeatResults([{ seatId: 'c', rank: 3 }, tied[0]!, { seatId: 'b', rank: 3 }], seats, ['a'], false)).toBe(false);
});

const player = (cooId: string | null, rank: number, team: string | null = null) => ({ cooId, rank, team });

it('按净分评级时要求每席有分数，同分必须并列，胡牌名单可以不同', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const seats = [
    { seatId: 'a', rank: 2, score: 3 }, { seatId: 'b', rank: 1, score: 5 },
    { seatId: 'c', rank: 3, score: -4 }, { seatId: 'd', rank: 3, score: -4 },
  ];
  expect(validSeatResults(seats, ids, ['a'], false, 'score')).toBe(true);
  expect(validSeatResults(seats, ids, ['a'], false)).toBe(false);
  expect(validSeatResults([{ ...seats[0], rank: 1 }, { ...seats[1], rank: 2 }, ...seats.slice(2)], ids, ['a'], false, 'score')).toBe(false);
  expect(validSeatResults([...seats.slice(0, 3), { ...seats[3], rank: 4 }], ids, ['a'], false, 'score')).toBe(false);
  expect(validSeatResults([...seats.slice(0, 3), { ...seats[3], score: undefined }], ids, ['a'], false, 'score')).toBe(false);
});

it('四家零分的完整流局按平局计一场', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const draw = ids.map(seatId => ({ seatId, rank: 1, score: 0 }));
  expect(validSeatResults(draw, ids, [], true, 'score')).toBe(true);
  expect(fitRatings([draw.map(seat => player(seat.seatId, seat.rank))])).toEqual([
    ids.map(cooId => ({ cooId, games: 1, rating: 0 })),
  ]);
});

it('十胜零负仍收敛，每对一场虚拟平局，按每组几何平均强度定零分', () => {
  const win = [player('a', 1), player('b', 2)];
  const [[a, b]] = fitRatings(Array.from({ length: 10 }, () => win));
  const score = Math.round(200 * Math.log10(21) * 10) / 10;
  expect(a).toEqual({ cooId: 'a', rating: score, games: 10 });
  expect(b).toEqual({ cooId: 'b', rating: -score, games: 10 });
});

it('不同桌型总权重相等，陪练与同队对不产生比较，无对战路径的组独立拟合', () => {
  const wins = Array.from({ length: 8 }, () => [player('a', 1), player('b', 2)]);
  const loss = [player('a', 2), player('b', 1), player(null, 2)];
  const draw = [player('c', 1), player('d', 1)];
  const practice = [player('a', 1, 'farmers'), player('b', 1, 'farmers'), player(null, 3, 'landlord')];
  // 先验证仅有 2/3 人桌时，8 场两人胜与 1 场三人负的权重相抵。
  expect(fitRatings([...wins, loss, practice])).toEqual([[
    { cooId: 'a', rating: 0, games: 9 },
    { cooId: 'b', rating: 0, games: 9 },
  ]]);
  expect(fitRatings([practice, draw, [player('a', 1), player('b', 1)]])).toEqual([
    [{ cooId: 'c', rating: 0, games: 1 }, { cooId: 'd', rating: 0, games: 1 }],
    [{ cooId: 'a', rating: 0, games: 1 }, { cooId: 'b', rating: 0, games: 1 }],
  ]);
});
