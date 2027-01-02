import type { TableEngine } from '../../protocol/table-engine.ts';
import type { GameId } from '../../protocol/game-labels.ts';
import { GAME_SPECS, type GameSpec } from '../../protocol/game-specs.ts';
import type { WerewolfSeatCount } from '../../protocol/games/werewolf.ts';
import { DiceTable } from '../../shared-games/dice-table.ts';
import { DoudizhuTable } from '../../shared-games/doudizhu-table.ts';
import { Monopoly2dTable } from './monopoly2d-table.ts';
import { GomokuTable } from './gomoku-table.ts';
import { XiangqiTable } from './xiangqi-table.ts';
import { GoTable } from './go-table.ts';
import { WerewolfTable } from './werewolf-table.ts';
import { AeroplaneTable } from './aeroplane-table.ts';
import { MahjongTable } from './mahjong-table.ts';
import { FourColourTable } from './four-colour-table.ts';
import { WordTable } from './word-table.ts';

export interface GameCreateContext {
  /** 开桌者：id/name 之外带服务端席位类型与客户端能力版本（狼人杀开局校验用）。 */
  host: { id: string; name: string; kind?: 'pet' | 'human'; clientVersion?: string };
  now: number;
  requireHuman?: boolean;
  seatCount?: WerewolfSeatCount;
  /** 开桌时给的「每回合多久」（测试里调短）；只有用得上它的游戏才读。 */
  turnMs?: number;
  /**
   * 先手座位的下标，由宿主在开桌时随机给出（见 `GameDefinition.randomizeFirstSeat`）。
   * 不传就是 0，即「开桌的人先手」的旧行为。
   */
  firstSeat?: number;
}

export type GameDefinition = GameSpec & { create(ctx: GameCreateContext): TableEngine };

const factories: Record<GameId, GameDefinition['create']> = {
  'story-chain': ({ host, turnMs }) => new WordTable('story-chain', host, turnMs),
  'twenty-questions': ({ host, turnMs }) => new WordTable('twenty-questions', host, turnMs),
  dice: (ctx) => new DiceTable({
    host: ctx.host,
    now: ctx.now,
    ...(ctx.turnMs ? { turnMs: ctx.turnMs } : {}),
  }),
  ddz: (ctx) => new DoudizhuTable({ host: ctx.host, now: ctx.now, firstBidder: ctx.firstSeat }),
  werewolf: (ctx) => new WerewolfTable({
    host: ctx.host,
    now: ctx.now,
    requireHuman: ctx.requireHuman,
    seatCount: ctx.seatCount,
    ...(ctx.turnMs ? { turnMs: ctx.turnMs } : {}),
  }),
  monopoly2d: (ctx) => new Monopoly2dTable({
    host: ctx.host,
    now: ctx.now,
    ...(ctx.turnMs ? { rollMs: ctx.turnMs } : {}),
  }),
  gomoku: ({ host, turnMs, firstSeat }) => new GomokuTable(host, turnMs, firstSeat),
  xiangqi: ({ host, turnMs, firstSeat }) => new XiangqiTable(host, turnMs, firstSeat),
  go: ({ host, turnMs, firstSeat }) => new GoTable(host, turnMs, firstSeat),
  aeroplane: ({ host, turnMs }) => new AeroplaneTable({ host, turnMs }),
  'mahjong-sichuan': ({ host, turnMs, firstSeat }) => new MahjongTable('mahjong-sichuan', host, turnMs, firstSeat),
  'mahjong-guangdong': ({ host, turnMs, firstSeat }) => new MahjongTable('mahjong-guangdong', host, turnMs, firstSeat),
  'four-colour': ({ host, turnMs }) => new FourColourTable(host, turnMs),
};

export const GAME_LIST: readonly GameDefinition[] = GAME_SPECS.map(spec => ({
  ...spec, create: factories[spec.id as GameId],
}));

const BY_ID = new Map(GAME_LIST.map((game) => [game.id, game]));
const BY_ACTION = new Map(GAME_LIST.map((game) => [game.actionType, game]));

export const gameById = (id: string): GameDefinition | null => BY_ID.get(id) ?? null;

/** 动作类型 → 游戏；`/v1/action` 用它把 body 交给对的那张桌子。 */
export const gameByActionType = (type: string): GameDefinition | null => BY_ACTION.get(type) ?? null;

export const gameIds = (): string[] => GAME_LIST.map((game) => game.id);

export const gameLabelOf = (id: string): string => BY_ID.get(id)?.label ?? id;
