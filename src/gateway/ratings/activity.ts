import type { Db } from '../db/db.ts';
import { jsonObject } from '../storage/json.ts';
import type { ActivityBoard, RecentRatingBoard } from './types.ts';

const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const DAYS = 14;
const DAILY_LIMIT = 3;
const OPPONENT_DAILY_LIMIT = 2;
const CACHE_MS = 30_000;
const TIERS = [{ games: 3, bonus: 5 }, { games: 8, bonus: 10 }, { games: 15, bonus: 15 }] as const;

export const ACTIVITY_RESULTS_SQL = `
  SELECT t.game, f.at, f.payload_json FROM table_finalizations f JOIN tables t ON t.id = f.table_id
   WHERE f.kind = 'result' AND f.at >= ? AND f.at <= ? ORDER BY f.at, f.table_id
`;

type ActivityStats = { games: number; activeDays: number };
interface Player extends ActivityStats {
  day: number;
  dailyGames: number;
  opponents: Map<string, number>;
}

interface ActivityPlayer {
  cooId: string;
  team: string | null;
}

interface ActivitySnapshot {
  since: number;
  until: number;
  hall: ReadonlyMap<string, ActivityStats>;
  gomoku: ReadonlyMap<string, ActivityStats>;
}

const beijingDay = (at: number) => Math.floor((at + BEIJING_OFFSET_MS) / DAY_MS);
const activityWindow = (since: number) => ({ days: DAYS, dailyLimit: DAILY_LIMIT, opponentDailyLimit: OPPONENT_DAILY_LIMIT, since });

export function activityBonus(games: number): number {
  let bonus = 0;
  for (const tier of TIERS) if (games >= tier.games) bonus = tier.bonus;
  return bonus;
}

export function recentActivity(since: number): RecentRatingBoard['activity'] {
  return { ...activityWindow(since), tiers: TIERS };
}

function countTable(standings: Map<string, Player>, players: readonly ActivityPlayer[], day: number): void {
  for (const { cooId, team } of players) {
    const player = standings.get(cooId) ?? { games: 0, activeDays: 0, day, dailyGames: 0, opponents: new Map() };
    if (player.day !== day) {
      player.day = day;
      player.dailyGames = 0;
      player.opponents.clear();
    }
    if (player.dailyGames >= DAILY_LIMIT) continue;
    const opponents = players.filter(other => other.cooId !== cooId && (team === null || team !== other.team));
    const available = opponents.filter(({ cooId: other }) => (player.opponents.get(other) ?? 0) < OPPONENT_DAILY_LIMIT);
    if (!available.length) continue;
    for (const { cooId: other } of available) player.opponents.set(other, (player.opponents.get(other) ?? 0) + 1);
    if (player.dailyGames === 0) player.activeDays++;
    player.dailyGames++;
    player.games++;
    standings.set(cooId, player);
  }
}

export class ActivityBoards {
  private cached?: ActivitySnapshot;
  private pending?: { since: number; read: Promise<ActivitySnapshot> };

  constructor(private readonly db: Db, private readonly now: () => number) {}

  invalidate(): void {
    this.cached = undefined;
    this.pending = undefined;
  }

  async get(cooId: string, limit: number): Promise<ActivityBoard> {
    const { hall, since } = await this.snapshot();
    let position = 0;
    let previous: ActivityStats | undefined;
    const compare = (a: ActivityStats, b: ActivityStats) => b.games - a.games || b.activeDays - a.activeDays;
    const ranked = [...hall].map(([id, { games, activeDays }]) => ({ id, games, activeDays }))
      .sort((a, b) => compare(a, b) || a.id.localeCompare(b.id));
    const rows: ActivityBoard['rows'] = [];
    let mine: ActivityBoard['mine'] = { games: 0, activeDays: 0, position: null };
    const visible = ranked.slice(0, limit);
    const names = new Map(visible.length ? (await this.db.prepare(
      `SELECT id, display_name FROM coos WHERE id IN (${visible.map(() => '?').join(', ')})`,
    ).all<{ id: string; display_name: string }>(...visible.map(row => row.id))).map(row => [row.id, row.display_name]) : []);
    for (const [index, row] of ranked.entries()) {
      if (!previous || compare(previous, row) !== 0) position = index + 1;
      previous = row;
      const isMine = row.id === cooId;
      if (isMine) mine = { games: row.games, activeDays: row.activeDays, position };
      if (index < limit) rows.push({
        name: names.get(row.id) || '会馆成员', position, games: row.games, activeDays: row.activeDays, mine: isMine,
      });
    }
    return { ...activityWindow(since), rows, mine, truncated: ranked.length > limit };
  }

  async snapshot(): Promise<ActivitySnapshot> {
    const now = this.now();
    const since = (beijingDay(now) - DAYS + 1) * DAY_MS - BEIJING_OFFSET_MS;
    if (this.cached?.since === since && this.cached.until > now) return this.cached;
    if (this.pending?.since === since) return this.pending.read;
    const pending = { since, read: this.read(since, now) };
    this.pending = pending;
    try {
      const snapshot = await pending.read;
      if (this.pending === pending) this.cached = snapshot;
      return snapshot;
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }

  private async read(since: number, now: number): Promise<ActivitySnapshot> {
    const rows = await this.db.prepare(ACTIVITY_RESULTS_SQL)
      .all<{ game: string; at: number | string; payload_json: unknown }>(since, now);
    const hall = new Map<string, Player>();
    const gomoku = new Map<string, Player>();
    for (const row of rows) {
      const players = jsonObject<{ activityPlayers?: ActivityPlayer[] }>(row.payload_json)?.activityPlayers;
      if (!Array.isArray(players) || players.length < 2) continue;
      const day = beijingDay(Number(row.at));
      countTable(hall, players, day);
      if (row.game === 'gomoku') countTable(gomoku, players, day);
    }
    return { since, until: now + CACHE_MS, hall, gomoku };
  }
}
