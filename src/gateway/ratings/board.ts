import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { Db } from '../db/db.ts';
import { ActivityBoards, activityBonus, recentActivity } from './activity.ts';
import type { RankedSeat, Rating } from './bt.ts';
import type { RatingBoard, RecentRatingBoard } from './types.ts';

export const MIN_RATING_GAMES = 10;
const CACHE_MS = 30_000;

interface SeatRow {
  table_id: string;
  coo_id: string | null;
  rank: number;
  team: string | null;
  at: number | string;
  name: string | null;
}

interface Snapshot {
  until: number;
  since: number | null;
  names: Map<string, string>;
  groups: Rating[][];
}

function fit(tables: RankedSeat[][]): Promise<Rating[][]> {
  if (tables.length === 0) return Promise.resolve([]);
  const sourceWorker = new URL('./worker.ts', import.meta.url);
  const fromSource = existsSync(sourceWorker);
  return new Promise((resolve, reject) => {
    const worker = new Worker(fromSource ? sourceWorker : new URL('./worker.js', import.meta.url), {
      workerData: tables,
      execArgv: fromSource ? ['--experimental-strip-types'] : [],
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`等级分计算进程已退出（${code}）`)));
  });
}

function boardGroups<Row>(groups: Rating[][], limit: number | undefined, rowOf: (member: Rating) => Row, scoreOf: (row: Row) => number) {
  const ranked = groups.map(group => {
    let position = 0;
    let lastScore: number | undefined;
    const rows = group.filter(row => row.games >= MIN_RATING_GAMES).map(rowOf)
      .sort((a, b) => scoreOf(b) - scoreOf(a))
      .map((row, index) => {
        const score = scoreOf(row);
        if (score !== lastScore) position = index + 1;
        lastScore = score;
        return { ...row, position };
      });
    return { rows };
  }).filter(group => group.rows.length > 0).sort((a, b) => b.rows.length - a.rows.length);
  let remaining = limit ?? Infinity;
  const visible: typeof ranked = [];
  for (const group of ranked) {
    if (remaining === 0) break;
    const rows = group.rows.slice(0, remaining);
    visible.push({ rows });
    remaining -= rows.length;
  }
  return { groups: visible, truncated: ranked.some((group, index) => visible[index]?.rows.length !== group.rows.length) };
}

function publicRow(snapshot: Snapshot, row: Rating, cooId: string) {
  return { name: snapshot.names.get(row.cooId) || '会馆成员', games: row.games, rating: row.rating, mine: row.cooId === cooId };
}

const recentScore = (rating: number, bonus: number) => (Math.round(rating * 10) + bonus * 10) / 10;

export class RatingBoards {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly cache = new Map<string, Snapshot>();
  private readonly pending = new Map<string, Promise<Snapshot>>();
  private readonly activity: ActivityBoards;

  constructor(db: Db, now: () => number) {
    this.db = db;
    this.now = now;
    this.activity = new ActivityBoards(db, now);
  }

  invalidate(game: string): void {
    this.cache.delete(game);
    this.pending.delete(game);
    this.activity.invalidate();
  }

  async get(game: string, cooId: string, limit?: number): Promise<RatingBoard> {
    const snapshot = await this.snapshot(game);
    const mine = snapshot.groups.flat().find(row => row.cooId === cooId);
    return {
      game, since: snapshot.since, minGames: MIN_RATING_GAMES,
      mine: { games: mine?.games ?? 0, rating: mine?.rating ?? null },
      ...boardGroups(snapshot.groups, limit, row => publicRow(snapshot, row, cooId), row => row.rating),
    };
  }

  getActivity(cooId: string, limit: number) {
    return this.activity.get(cooId, limit);
  }

  async getRecentGomoku(cooId: string, limit?: number): Promise<RecentRatingBoard> {
    const game = 'gomoku';
    const [snapshot, recent] = await Promise.all([this.snapshot(game), this.activity.snapshot()]);
    const withActivity = (id: string) => {
      const activityGames = recent.gomoku.get(id)?.games ?? 0;
      return { activityGames, activityBonus: activityBonus(activityGames) };
    };
    const mine = snapshot.groups.flat().find(row => row.cooId === cooId);
    const myActivity = withActivity(cooId);
    return {
      game, since: snapshot.since, minGames: MIN_RATING_GAMES, activity: recentActivity(recent.since),
      mine: { games: mine?.games ?? 0, rating: mine?.rating ?? null, ...myActivity,
        recentRating: mine ? recentScore(mine.rating, myActivity.activityBonus) : null },
      ...boardGroups(snapshot.groups, limit, row => {
        const activity = withActivity(row.cooId);
        return { ...publicRow(snapshot, row, cooId), ...activity, recentRating: recentScore(row.rating, activity.activityBonus) };
      }, row => row.recentRating),
    };
  }

  private async snapshot(game: string): Promise<Snapshot> {
    const cached = this.cache.get(game);
    if (cached && cached.until > this.now()) return cached;
    const pending = this.pending.get(game);
    if (pending) return pending;
    const read = this.read(game);
    this.pending.set(game, read);
    try {
      const snapshot = await read;
      if (this.pending.get(game) === read) this.cache.set(game, snapshot);
      return snapshot;
    } finally {
      if (this.pending.get(game) === read) this.pending.delete(game);
    }
  }

  private async read(game: string): Promise<Snapshot> {
    const rows = await this.db.prepare(
      `SELECT r.table_id, r.coo_id, r.rank, r.team, r.at, c.display_name AS name
         FROM table_seat_results r LEFT JOIN coos c ON c.id = r.coo_id
        WHERE r.game = ? ORDER BY r.at, r.table_id, r.seat_id`,
    ).all<SeatRow>(game);
    const names = new Map<string, string>();
    const tables = new Map<string, RankedSeat[]>();
    for (const row of rows) {
      const seats = tables.get(row.table_id) ?? [];
      seats.push({ cooId: row.coo_id, rank: row.rank, team: row.team });
      tables.set(row.table_id, seats);
      if (row.coo_id && row.name) names.set(row.coo_id, row.name);
    }
    const groups = await fit([...tables.values()]);
    return {
      until: this.now() + CACHE_MS, since: rows[0] ? Number(rows[0].at) : null, names, groups,
    };
  }
}
