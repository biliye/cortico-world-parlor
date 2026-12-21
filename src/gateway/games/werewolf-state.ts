import { TableError, type TableErrorCode } from '../../protocol/table-engine.ts';
import type { WerewolfRole, WerewolfSeatCount } from '../../protocol/games/werewolf.ts';

export type SeatKind = 'pet' | 'human';

export interface WSeat {
  seatNo: number;
  id: string;
  name: string;
  kind: SeatKind;
  clientVersion?: string;
  role?: WerewolfRole;
  alive: boolean;
  deathDay?: number;
  deathPhase?: 'night' | 'day';
  deathCause?: 'wolf' | 'poison' | 'wolf_poison' | 'vote' | 'shot';
  shotUsed?: boolean;
}

export type PhaseKind = 'reveal' | 'night' | 'speech' | 'vote' | 'shoot' | 'ended';

export interface Phase {
  kind: PhaseKind;
  /** 夜间内部半段：a = 狼队+预言家，b = 女巫。只在 kind=night 有意义。 */
  half?: 'a' | 'b';
  /** New nights split the wolf actions without changing the seer/guard window. */
  wolfChatUntil?: number;
  wolfVoteWindowId?: string;
  /** 顺序发言的小类。 */
  speechKind?: 'day' | 'pk' | 'lastwords';
  /** 投票轮次：day = 白天投票，pk = 平票复投。 */
  voteVariant?: 'day' | 'pk';
  /** 发言队列（座号）与当前位置；shoot 时是猎人座号；pk 投票时是 PK 席位。 */
  queue: number[];
  index: number;
  stage: 'speak' | 'read' | 'act';
  /** 本人/本窗口截止。夜间对外只报天亮时刻（= b 段截止）。 */
  deadline: number;
  /** 阅读期截止（发言提交/过麦后）。 */
  readUntil: number;
  windowId: string;
}

export interface SpeechEntry {
  day: number;
  kind: 'day' | 'pk' | 'lastwords';
  seatNo: number;
  text: string;
  passed: boolean;
}

export interface VoteRound {
  day: number;
  variant: 'day' | 'pk';
  entries: Array<{ seatNo: number; target: number | null; timeout: boolean }>;
  exiled?: number;
  tie?: number[];
}

export interface DeathRecord {
  seatNo: number;
  day: number;
  phase: 'night' | 'day';
  cause: 'wolf' | 'poison' | 'wolf_poison' | 'vote' | 'shot';
}

export interface InspectionRecord { day: number; target: number; result: 'wolf' | 'good' }

export interface NightRecord {
  day: number;
  kill: number | null;
  saved: boolean;
  guarded?: number | null;
  poison?: number;
  wolfChats: Array<{ seatNo: number; text: string }>;
  killVotes: Array<[number, number | null]>;
  inspections: Array<{ target: number; result: 'wolf' | 'good' }>;
  deaths: Array<{ seatNo: number; cause: string }>;
}

export interface WorkingNight {
  day: number;
  wolfChats: Array<{ seatNo: number; text: string }>;
  /** 每个狼席位最近一次成功发言的时间，随牌桌事务保存。 */
  wolfChatLastAt: Map<number, number>;
  /** Absolute time for one teammate-chat notification per Coo; null means sent. */
  wolfChatReminders: Map<number, number | null>;
  killVotes: Map<number, number | null>;
  inspect: { target: number; result: 'wolf' | 'good' } | null;
  inspectDone: boolean;
  /** A 段锁定；B 段据此给女巫刀口。null = 空刀。 */
  kill: number | null;
  saved: boolean;
  guarded?: number | null;
  poison?: number;
  witchDone: boolean;
}

export interface Durations {
  revealMs: number;
  wolfChatMs: number;
  wolfVoteMs: number;
  witchMs: number;
  wolfChatGapMs: number;
  humanSpeechMs: number;
  cooSpeechMs: number;
  readMs: number;
  voteMs: number;
  shootMs: number;
}

/** 正式时长：对外页的规则页直接引用这一份，改这里就两边一起改。 */
export const DEFAULT_DURATIONS: Durations = {
  revealMs: 15_000,
  wolfChatMs: 90_000,
  wolfVoteMs: 30_000,
  witchMs: 60_000,
  wolfChatGapMs: 1_000,
  humanSpeechMs: 180_000,
  cooSpeechMs: 60_000,
  readMs: 20_000,
  voteMs: 60_000,
  shootMs: 60_000,
};

/** 测试以 turnMs 为基准，夜间前半段按正式时长的比例分配狼聊和刀票。 */
export const scaledDurations = (base: number): Durations => {
  const defaultNightAMs = DEFAULT_DURATIONS.wolfChatMs + DEFAULT_DURATIONS.wolfVoteMs;
  const wolfChatMs = Math.max(1, Math.floor(base * DEFAULT_DURATIONS.wolfChatMs / defaultNightAMs));
  return {
    revealMs: base,
    wolfChatMs,
    wolfVoteMs: base - wolfChatMs,
    witchMs: base,
    wolfChatGapMs: Math.max(1, Math.round(base * DEFAULT_DURATIONS.wolfChatGapMs / DEFAULT_DURATIONS.witchMs)),
    humanSpeechMs: base * 3,
    cooSpeechMs: base,
    readMs: Math.max(1, Math.round(base / 3)),
    voteMs: base,
    shootMs: base,
  };
};

export const SPEECH_LIMIT = 300;
export const WOLF_CHAT_LIMIT = 150;
export const WOLF_CHAT_MESSAGES = 2;
export const WOLF_CHAT_PREVIEW = 8;

export interface WerewolfTableOptions {
  host: { id: string; name: string; kind?: 'pet' | 'human'; clientVersion?: string };
  now: number;
  requireHuman?: boolean;
  seatCount?: WerewolfSeatCount;
  /** 测试基准时长；不传用正式默认（真人 180 秒 / Coo 60 秒 / 阅读 20 秒）。 */
  turnMs?: number;
  rng?: () => number;
}

export class WerewolfError extends TableError {
  constructor(code: TableErrorCode, message: string) {
    super(code, message);
    this.name = 'WerewolfError';
  }
}
