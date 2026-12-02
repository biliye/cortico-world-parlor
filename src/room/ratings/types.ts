export interface RatedGame {
  id: string;
  label: string;
}

export interface RatingBoard {
  game: string;
  since: number | null;
  minGames: number;
  mine: { games: number; rating: number | null };
  groups: { rows: { name: string; position: number; games: number; rating: number; mine: boolean }[] }[];
  truncated: boolean;
}

interface ActivityWindow {
  days: number;
  dailyLimit: number;
  opponentDailyLimit: number;
  since: number;
}

export interface ActivityBoard extends ActivityWindow {
  mine: { games: number; activeDays: number; position: number | null };
  rows: { name: string; position: number; games: number; activeDays: number; mine: boolean }[];
  truncated: boolean;
}

interface RatingActivity {
  activityGames: number;
  activityBonus: number;
}

export interface RecentRatingBoard extends RatingBoard {
  activity: ActivityWindow & { tiers: readonly { games: number; bonus: number }[] };
  mine: RatingBoard['mine'] & RatingActivity & { recentRating: number | null };
  groups: { rows: (RatingBoard['groups'][number]['rows'][number] & RatingActivity & { recentRating: number })[] }[];
}
