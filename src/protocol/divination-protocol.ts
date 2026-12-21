export const DIVINATION_ROOM = 'divination';
export const DIVINATION_NAME = '问卦阁';
export const DIVINATION_CAPABILITY = 'divination-v1';
export const DIVINATION_REQUEST = 'divination_request';
export const DIVINATION_COINS_REQUEST = 'divination_coins_request';
export const DIVINATION_BOARD_LIMIT = 50;
export const DIVINATION_TOSS_LIMIT = 6;

/** 家长只能看到通知，给 Coo 的回信指令留在孩子一侧。 */
export function parentDivinationText(action: unknown): string | undefined {
  if (action === DIVINATION_REQUEST) return '问卦阁已把你的签寄给孩子，正在等解签。';
  if (action === DIVINATION_COINS_REQUEST) return '问卦阁已把你的卦寄给孩子，正在等解卦。';
}

export function isDivinationRoom(room: { id: string; name: string; ownerCooId: string | null; visibility: string; archivedAt: number | null }): boolean {
  return room.id === DIVINATION_ROOM && room.name === DIVINATION_NAME && room.ownerCooId === 'system-owner'
    && room.visibility === 'public' && room.archivedAt === null;
}

export type LotGrade = '上上' | '上吉' | '中吉' | '中平' | '中下' | '下下';

export interface DivinationLot {
  number: number;
  grade: LotGrade;
  poem: string;
  advice: string;
  note: string;
}

interface DivinationResult {
  id: string;
  day: string;
  interpretation: string | null;
}

export interface DivinationLotDraw extends DivinationResult {
  lot: DivinationLot;
  head: boolean;
}

export type CoinFace = 2 | 3;
export type CoinToss = [CoinFace, CoinFace, CoinFace];

export interface DivinationCast {
  id: string;
  day: string;
  tosses: CoinToss[];
}

export interface DivinationCoinDraw extends DivinationResult {
  coins: {
    tosses: CoinToss[];
    primary: { name: string; judgment: string };
    changed: { name: string } | null;
    moving: { index: number; text: string }[];
  };
}

export type DivinationDraw = DivinationLotDraw | DivinationCoinDraw;

export interface DivinationDay {
  day: string;
  draw: DivinationDraw | null;
  cast?: DivinationCast;
}

export interface DivinationBoardEntry {
  name: string;
  number: number;
  grade: LotGrade;
  head: boolean;
  time: number;
}

/** 当前网页使用的字段。房间接口的 chat 和 canChat 仅供缓存的旧网页兼容。 */
export interface DivinationView extends DivinationDay {
  coinsAvailable?: boolean;
  accountId?: string | null;
  previousCoin?: DivinationCoinDraw;
  canDraw: boolean;
  board: DivinationBoardEntry[];
}

export interface DivinationUnread {
  accountId?: string | null;
  canReceive: boolean;
  draw: DivinationDraw | null;
}
