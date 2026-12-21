import type { FourColourCard, FourColour } from './four-colour-rules.ts';

export type FourColourPublic = {
  game: string;
  label: '四彩牌';
  host: string;
  status: 'open' | 'playing' | 'ended';
  seats: {
    id: string;
    name: string;
    kind: 'pet' | 'human' | undefined;
    count: number;
  }[];
  top: FourColourCard | null;
  colour: FourColour | null;
  direction: 1 | -1;
  stockCount: number;
  last: string;
  callLastCard: boolean;
  pendingCall: string | null;
  turn: string | undefined;
  deadline: number | undefined;
  winners: string[] | undefined;
};

export type FourColourPrivate = FourColourPublic & {
  seat: string;
  yourTurn: boolean;
  hand: FourColourCard[];
  playable: number[];
  actions: string[];
  drawn: number | null;
};
