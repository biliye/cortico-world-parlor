import type { TableStatus } from '../table-engine.ts';
import type { MahjongGame, MAHJONG_ACTIONS } from './mahjong-rules.ts';

export type Phase = 'waiting' | 'exchange' | 'missing' | 'discard' | 'claim' | 'result';

export type MahjongPublic = {
  game: MahjongGame;
  status: TableStatus;
  host: string;
  capacity: number;
  phase: Phase;
  dealer: string;
  turn: string | undefined;
  wallCount: number;
  deadline: number | undefined;
  lastDiscard: number;
  direction: number | undefined;
  seats: {
    count: number;
    river: {
      claimedBy?: string[] | undefined;
      tile: number;
      order: number;
      taken?: 'pung' | 'kong' | 'hu';
    }[];
    melds: {
      kind: 'pung' | 'kong';
      tile: number | null;
    }[];
    missing: number | null;
    win: {
      tile: number;
      from: number | null;
    } | null;
    revealed: number[] | undefined;
    score: number;
    id: string;
    name: string;
    kind?: 'pet' | 'human';
    clientVersion?: string;
  }[];
  startBlockers: string[];
};

export type MahjongPrivate = {
  game: MahjongGame;
  seat: string;
  status: TableStatus;
  phase: Phase;
  windowId: string;
  deadline: number | undefined;
  yourTurn: boolean;
  hand: number[];
  missing: number | null;
  drawn: number | null;
  ownMelds: {
    kind: 'pung' | 'kong';
    tile: number;
    from: number | null;
  }[];
  actions: (typeof MAHJONG_ACTIONS)[number][];
  unseen: number[];
  discardable: number[];
  kongs: number[];
  hints: {
    tile: number;
    waits: number[];
    total: number;
    reason: string;
  }[];
};
