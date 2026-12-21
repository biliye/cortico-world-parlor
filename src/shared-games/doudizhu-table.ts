/**
 * 斗地主牌桌：3 席，17+17+17 一发，底牌 3 张。
 * 空位由脚本陪练补（它们不是房间席位，不会被叫醒）；轮到的席位超时就按最小合法出牌代打。
 * 隐藏手牌只进各席位自己的私视图；公开事件只有牌数、上一手与结算。
 */
import { randomInt } from 'node:crypto';
import { serverClockLabel } from '../protocol/clock.ts';
import {
  TableError, secondsLeft,
  type TableEngine, type TableEvent, type TableSeat, type TableStatus, type TableStep,
} from '../protocol/table-engine.ts';
import {
  canBeat, DECK, deal, formatCards, isCard, moveLabel, parseMove, scoreRound, sortCards, sortPhys,
  type Card, type Move, type PhysCard,
} from '../protocol/games/doudizhu.ts';
import { chooseBid, chooseMove, type BotContext } from './doudizhu-bot.ts';
import { buildAssist, formatCounts, subtractCards, type DoudizhuAssist } from './doudizhu-assist.ts';

export interface DoudizhuTableOptions {
  host: TableSeat;
  now: number;
  turnMs?: number;
  bidMs?: number;
  botDelayMs?: number;
  rng?: () => number;
  /** 谁先叫地主：宿主在开桌时随机给出（0–2）；不传就是开桌的人，旧行为。 */
  firstBidder?: number;
}

export type DoudizhuAction =
  | { move: 'bid'; call?: boolean }
  | { move: 'play'; cards?: string[] }
  | { move: 'pass' };

type Role = 'landlord' | 'farmer';

interface Seat {
  id: string;
  name: string;
  bot: boolean;
  hand: Card[];
  /** 与 hand 逐张对齐的花色，只给网页画牌面用。 */
  cards: PhysCard[];
  role: Role | null;
  plays: number;
}

interface LastPlay {
  seat: string;
  move: Move;
  /** 这手实际打出去的牌（带花色）。 */
  cards: PhysCard[];
}

const SEAT_COUNT = 3;
/** 出牌与叫地主的时长；对外页的规则页直接引用这一份。 */
export const DEFAULT_TURN_MS = 60_000;
export const DEFAULT_BID_MS = 30_000;
const DEFAULT_BOT_DELAY_MS = 1500;
const BOT_NAMES = ['陪练甲', '陪练乙'];
const MAX_REDEALS = 5;

/** 主牌点数是从实际出牌派生的；旧存档可能把较小附件误存成主牌。 */
const restoreMove = (value: unknown): Move => {
  const cards = (value as { cards?: unknown } | null)?.cards;
  const parsed = Array.isArray(cards) ? parseMove(cards) : null;
  if (!parsed) throw new Error('斗地主存档的出牌牌型不合法');
  return parsed;
};

export class DoudizhuTable implements TableEngine {
  readonly game = 'ddz';
  readonly label = '斗地主';
  readonly stateVersion = 1;
  readonly host: string;
  status: TableStatus = 'open';

  private readonly turnMs: number;
  private readonly bidMs: number;
  private readonly botDelayMs: number;
  private readonly rng: () => number;
  /** 本局第一个叫地主的位置：开桌时由宿主随机给出，要活过快照重建。 */
  private firstBidder: number;
  private readonly seats: Seat[] = [];
  private hands: [Card[], Card[], Card[]] = [[], [], []];
  private handCards: [PhysCard[], PhysCard[], PhysCard[]] = [[], [], []];
  private bottom: Card[] = [];
  private bottomCards: PhysCard[] = [];
  private dealer = 0;
  private bidIndex = 0;
  private bids = 0;
  private redeals = 0;
  private turnId?: string;
  private deadline = 0;
  private lastPlay?: LastPlay;
  private passes = 0;
  /** 这一轮每个席位最后打出的那手（过牌就清掉）；新一轮开始清空。 */
  private roundPlays = new Map<string, LastPlay>();
  /** 这一轮已经「不要」的席位。 */
  private roundPasses = new Set<string>();
  private bombs = 0;
  private result = '';

  constructor(options: DoudizhuTableOptions) {
    this.host = options.host.id;
    this.turnMs = options.turnMs ?? DEFAULT_TURN_MS;
    this.bidMs = options.bidMs ?? DEFAULT_BID_MS;
    this.botDelayMs = options.botDelayMs ?? DEFAULT_BOT_DELAY_MS;
    this.rng = options.rng ?? (() => randomInt(0, 2 ** 31) / 2 ** 31);
    const firstBidder = options.firstBidder === undefined ? 0 : Math.floor(options.firstBidder);
    this.firstBidder = Number.isSafeInteger(firstBidder) && firstBidder >= 0 && firstBidder < SEAT_COUNT ? firstBidder : 0;
    this.seats.push({
      id: options.host.id, name: options.host.name, bot: false, hand: [], cards: [], role: null, plays: 0,
    });
  }

  has(seatId: string): boolean {
    return this.seats.some((seat) => seat.id === seatId);
  }

  seatIds(): string[] {
    return this.seats.map((seat) => seat.id);
  }

  join(seat: TableSeat): TableEvent {
    if (this.status !== 'open') throw new TableError('not_open', '这张桌子已经开始了');
    if (this.has(seat.id)) throw new TableError('seated', '你已经在桌上了');
    if (this.seats.length >= SEAT_COUNT) throw new TableError('full', '斗地主最多 3 个人');
    this.seats.push({ id: seat.id, name: seat.name, bot: false, hand: [], cards: [], role: null, plays: 0 });
    return {
      type: 'parlor.table.join',
      scope: { kind: 'room' },
      text: `${seat.name} 坐到了斗地主桌。`,
      data: { game: this.game, seat: seat.id },
    };
  }

  leave(seatId: string): TableEvent {
    if (this.status !== 'open') throw new TableError('not_open', '这张桌子已经开始，不能中途离开');
    const index = this.seats.findIndex((seat) => seat.id === seatId);
    if (index < 0) throw new TableError('not_seated', '你不在桌上');
    if (seatId === this.host) throw new TableError('not_host', '开桌的人要走请把桌子收掉');
    const [seat] = this.seats.splice(index, 1);
    return {
      type: 'parlor.table.left',
      scope: { kind: 'room' },
      text: `${seat.name} 离开了斗地主桌。`,
      data: { game: this.game, seat: seat.id },
    };
  }

  start(by: string, now: number): TableStep {
    if (this.status !== 'open') throw new TableError('not_open', '这张桌子已经开始了');
    if (by !== this.host) throw new TableError('not_host', '只有开桌的人可以开始');
    while (this.seats.length < SEAT_COUNT) {
      const index = this.seats.filter((seat) => seat.bot).length;
      this.seats.push({
        id: `bot${index + 1}`,
        name: BOT_NAMES[index] ?? `陪练${index + 1}`,
        bot: true,
        hand: [],
        cards: [],
        role: null,
        plays: 0,
      });
    }
    this.dealRound();
    // 谁先叫地主由开桌时定下的 firstBidder 决定，开桌的人不再默认占这个位置。
    this.dealer = this.firstBidder;
    this.bidIndex = this.dealer;
    this.turnId = this.seats[this.bidIndex].id;
    const first = this.seats[this.bidIndex];
    const names = this.seats.map((seat) => (seat.bot ? `${seat.name}（脚本）` : seat.name)).join('、');
    const events: TableEvent[] = [{
      type: 'parlor.table.start',
      scope: { kind: 'room' },
      text: `斗地主开始了：${names}。${first.name} 先叫地主。`,
      data: { game: this.game, seats: this.seatIds() },
    }];
    this.arm(now);
    return { events, views: this.turnViews() };
  }

  act(seatId: string, input: unknown, now: number): TableStep {
    const action = (input ?? {}) as DoudizhuAction;
    if (this.status === 'bidding') {
      if (action.move !== 'bid') throw new TableError('bad_action', '现在是在叫地主：用 move:"bid" 加 call:true|false');
      return this.bid(seatId, action.call === true, now, false);
    }
    if (this.status === 'playing') {
      if (action.move === 'play') {
        return this.play(seatId, Array.isArray(action.cards) ? action.cards : [], now, false);
      }
      if (action.move === 'pass') return this.pass(seatId, now, false);
      throw new TableError('bad_action', '只能出牌（play）或过（pass）');
    }
    throw new TableError('not_started', '这张桌子没在玩');
  }

  tick(now: number): TableStep | null {
    if (this.status !== 'bidding' && this.status !== 'playing') return null;
    if (now < this.deadline) return null;
    const seat = this.currentSeat();
    if (!seat) return null;
    if (this.status === 'bidding') {
      // 超时的真人不替他叫地主：不叫更保守，也不会把底牌塞给没在的人。
      return this.bid(seat.id, seat.bot ? chooseBid(seat.hand) : false, now, !seat.bot);
    }
    const picked = chooseMove(seat.hand, this.lastPlay?.move ?? null, this.botContext(seat));
    // 脚本陪练正常出牌；人类席位是超时，回执里要说明。
    if (picked && picked.length > 0) return this.play(seat.id, picked, now, !seat.bot);
    return this.pass(seat.id, now, !seat.bot);
  }

  /** 斗地主只有一个截止（叫地主 30 秒 / 出牌 60 秒，陪练是 1.5 秒），到点由 tick 代打。 */
  nextWakeAt(): number | undefined {
    if (this.status !== 'bidding' && this.status !== 'playing') return undefined;
    return this.deadline;
  }

  view(seatId: string): unknown | null {
    const seat = this.seats.find((entry) => entry.id === seatId);
    if (!seat) return null;
    const assist = this.status === 'playing' && this.turnId === seat.id ? this.assistFor(seat) : undefined;
    return {
      game: this.game,
      seat: seat.id,
      name: seat.name,
      status: this.status,
      role: seat.role,
      hand: sortCards(seat.hand),
      handCards: [...seat.cards],
      cardsLeft: this.cardsLeft(),
      yourTurn: this.status !== 'ended' && this.turnId === seat.id,
      turn: this.turnId,
      deadline: this.deadline || undefined,
      landlord: this.landlord()?.id,
      lastPlay: this.lastPlay
        ? {
          seat: this.lastPlay.seat,
          cards: [...this.lastPlay.move.cards],
          playedCards: [...this.lastPlay.cards],
          label: moveLabel(this.lastPlay.move),
        }
        : null,
      multiplier: 2 ** this.bombs,
      hint: this.hintFor(seat, assist),
      assist,
      /** 有上一手才能过；自己领出时必须出牌。 */
      canPass: this.status === 'playing' && this.turnId === seat.id && !!this.lastPlay,
    };
  }

  public(): unknown {
    const landlord = this.landlord();
    const winner = this.status === 'ended' ? this.seats.find((seat) => seat.hand.length === 0) : undefined;
    return {
      game: this.game,
      status: this.status,
      host: this.host,
      seats: this.seats.map((seat) => ({
        id: seat.id, name: seat.name, bot: seat.bot, role: seat.role, cardsLeft: seat.hand.length,
      })),
      turn: this.turnId,
      deadline: this.deadline || undefined,
      landlord: landlord?.id,
      multiplier: 2 ** this.bombs,
      bottom: landlord ? [...this.bottom] : undefined,
      bottomCards: landlord ? [...this.bottomCards] : undefined,
      /** 这一轮每家打出并留在桌面上的牌；过牌的人不在里面，看 passed。 */
      plays: this.seats
        .filter((seat) => this.roundPlays.has(seat.id))
        .map((seat) => {
          const entry = this.roundPlays.get(seat.id)!;
          return {
            seat: seat.id,
            cards: [...entry.move.cards],
            playedCards: [...entry.cards],
            label: moveLabel(entry.move),
          };
        }),
      passed: this.seats.filter((seat) => this.roundPasses.has(seat.id)).map((seat) => seat.id),
      lastPlay: this.lastPlay
        ? {
          seat: this.lastPlay.seat,
          cards: [...this.lastPlay.move.cards],
          playedCards: [...this.lastPlay.cards],
          label: moveLabel(this.lastPlay.move),
        }
        : null,
      result: this.result || undefined,
      // 终局事件可能已滚出回放窗口；公开结果由存档中的最终牌局重建。
      ...(winner ? this.roundResult(winner) : {}),
    };
  }

  privateText(seatId: string, now: number): string | null {
    const seat = this.seats.find((entry) => entry.id === seatId);
    if (!seat) return null;
    if (this.status === 'ended') return `【斗地主·结束】${this.result}`;
    if (this.status === 'open') return '【斗地主桌】还没有开始。';
    const turn = this.currentSeat();
    const yourTurn = this.turnId === seat.id;
    const lines: string[] = [];
    if (this.status === 'bidding') {
      lines.push(yourTurn
        ? `【斗地主·叫你当地主】你的 ${seat.hand.length} 张牌：${formatCards(seat.hand)}`
        : `【斗地主·等 ${turn?.name ?? '？'} 叫地主】你的 ${seat.hand.length} 张牌：${formatCards(seat.hand)}`);
      if (yourTurn) {
        lines.push(`截止 ${serverClockLabel(this.deadline)}，还剩 ${secondsLeft(this.deadline, now)} 秒：parlor_game_action {action:"bid",params:{call:true}} 叫地主；call:false 不叫。`);
        lines.push('底牌 3 张会亮给所有人；叫的人拿走底牌并当地主。');
      } else {
        lines.push(`等 ${turn?.name ?? '？'} 决定。`);
      }
      return lines.join('\n');
    }
    const landlord = this.landlord();
    lines.push(yourTurn
      ? `【斗地主·轮到你】你的牌（${seat.hand.length} 张）：${formatCards(seat.hand)}`
      : `【斗地主·等 ${turn?.name ?? '？'} 出牌】你的牌（${seat.hand.length} 张）：${formatCards(seat.hand)}`);
    lines.push(`你是${seat.role === 'landlord' ? '地主' : '农民'}；地主是 ${landlord?.name ?? '？'}；倍数 x${2 ** this.bombs}。`);
    if (this.lastPlay) {
      const owner = this.seats.find((entry) => entry.id === this.lastPlay!.seat);
      lines.push(`上一手：${owner?.name ?? '？'} 出了 ${formatCards(this.lastPlay.move.cards)}（${moveLabel(this.lastPlay.move)}）。`);
      if (yourTurn) lines.push(`截止 ${serverClockLabel(this.deadline)}，还剩 ${secondsLeft(this.deadline, now)} 秒：parlor_game_action {action:"play",params:{cards:[…]}} 压过它；出不了就 parlor_game_action {action:"pass",params:{}}。`);
    } else if (yourTurn) {
      lines.push(`这一轮你先出，什么牌型都行。截止 ${serverClockLabel(this.deadline)}，还剩 ${secondsLeft(this.deadline, now)} 秒：parlor_game_action {action:"play",params:{cards:[…]}}。`);
    } else {
      lines.push('等上一手结算。');
    }
    if (yourTurn) {
      const played = this.playedCards();
      const assist = this.assistFor(seat);
      const next = this.seats[(this.seats.indexOf(seat) + 1) % SEAT_COUNT];
      const previous = this.seats[(this.seats.indexOf(seat) + SEAT_COUNT - 1) % SEAT_COUNT];
      const label = (entry: Seat): string => `${entry.name}（${entry.role === 'landlord' ? '地主' : '农民'}，剩 ${entry.hand.length} 张）`;
      lines.push(`座次：下家 ${label(next)}；上家 ${label(previous)}。`);
      lines.push(`本局累计已出：${formatCounts(played)}。`);
      lines.push(`其他两家合计未出：${formatCounts(subtractCards(DECK, [...played, ...seat.hand]))}。未列点数为 0；两家合计不代表个人手牌，农民的两家中包含队友。`);
      lines.push('合法建议（规则排序，第一项为建议；不是全部出法，也不是胜率）：');
      assist.suggestions.forEach((suggestion, index) => {
        const { move: action, ...params } = suggestion.action;
        lines.push(`${index + 1}. ${suggestion.label}：${suggestion.reason}。parlor_game_action ${JSON.stringify({ action, params })}`);
      });
      lines.push('可直接采用建议，也可另选合法出法；无需重新统计记牌。');
    }
    return lines.join('\n');
  }

  publicText(): string {
    if (this.status === 'open') {
      return `【斗地主桌】还开着，桌上：${this.seats.map((seat) => seat.name).join('、')}。`;
    }
    if (this.status === 'bidding') {
      return `【斗地主】叫地主中，轮到 ${this.currentSeat()?.name ?? '？'}。`;
    }
    if (this.status === 'ended') return `【斗地主】结束：${this.result}`;
    const turn = this.currentSeat()?.name ?? '？';
    const landlord = this.landlord()?.name ?? '？';
    const left = this.seats.map((seat) => `${seat.name} ${seat.hand.length} 张`).join('、');
    const last = this.lastPlay
      ? `上一手：${this.seats.find((seat) => seat.id === this.lastPlay!.seat)?.name ?? '？'} 出了 ${formatCards(this.lastPlay.move.cards)}（${moveLabel(this.lastPlay.move)}）。`
      : '新一轮，还没人出牌。';
    return `【斗地主】进行中，轮到 ${turn}；地主 ${landlord}；倍数 x${2 ** this.bombs}；剩牌：${left}。${last}`;
  }

  exportState(): unknown {
    return {
      version: this.stateVersion,
      host: this.host,
      status: this.status,
      seats: this.seats.map((seat) => ({
        id: seat.id, name: seat.name, bot: seat.bot,
        hand: [...seat.hand], cards: seat.cards.map((card) => ({ ...card })),
        role: seat.role, plays: seat.plays,
      })),
      hands: this.hands.map((hand) => [...hand]),
      handCards: this.handCards.map((cards) => cards.map((card) => ({ ...card }))),
      bottom: [...this.bottom],
      bottomCards: this.bottomCards.map((card) => ({ ...card })),
      dealer: this.dealer,
      firstBidder: this.firstBidder,
      bidIndex: this.bidIndex,
      bids: this.bids,
      redeals: this.redeals,
      turnId: this.turnId ?? null,
      deadline: this.deadline,
      lastPlay: this.lastPlay
        ? { seat: this.lastPlay.seat, move: { ...this.lastPlay.move, cards: [...this.lastPlay.move.cards] }, cards: this.lastPlay.cards.map((card) => ({ ...card })) }
        : null,
      passes: this.passes,
      roundPlays: [...this.roundPlays.entries()].map(([id, entry]) => [id, {
        seat: entry.seat,
        move: { ...entry.move, cards: [...entry.move.cards] },
        cards: entry.cards.map((card) => ({ ...card })),
      }]),
      roundPasses: [...this.roundPasses],
      bombs: this.bombs,
      result: this.result,
    };
  }

  restoreState(state: unknown): void {
    const raw = state as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') throw new Error('斗地主存档不是对象');
    if (raw.version !== this.stateVersion) throw new Error(`不认识的斗地主存档版本：${String(raw.version)}`);
    if (raw.host !== this.host) throw new Error('斗地主存档的主持席位对不上');
    if (raw.status !== 'open' && raw.status !== 'bidding' && raw.status !== 'playing' && raw.status !== 'ended') {
      throw new Error(`斗地主存档的状态不对：${String(raw.status)}`);
    }
    const rawSeats = raw.seats;
    if (!Array.isArray(rawSeats) || rawSeats.length === 0) throw new Error('斗地主存档缺席位');
    const seats = rawSeats.map((entry) => {
      const seat = entry as Record<string, unknown>;
      if (typeof seat.id !== 'string' || typeof seat.name !== 'string') throw new Error('斗地主存档的席位形状不对');
      if (!Array.isArray(seat.hand) || !Array.isArray(seat.cards)) throw new Error('斗地主存档的手牌形状不对');
      return {
        id: seat.id,
        name: seat.name,
        bot: seat.bot === true,
        hand: seat.hand.filter(isCard),
        cards: seat.cards.map((card) => card as PhysCard),
        role: seat.role === 'landlord' || seat.role === 'farmer' ? seat.role : null,
        plays: typeof seat.plays === 'number' ? seat.plays : 0,
      } as Seat;
    });
    this.seats.splice(0, this.seats.length, ...seats);
    const hands = raw.hands;
    if (!Array.isArray(hands) || hands.length !== SEAT_COUNT) throw new Error('斗地主存档的牌堆形状不对');
    this.hands = hands.map((hand) => (Array.isArray(hand) ? hand.filter(isCard) : [])) as [Card[], Card[], Card[]];
    const handCards = raw.handCards;
    this.handCards = (Array.isArray(handCards) && handCards.length === SEAT_COUNT ? handCards : [[], [], []])
      .map((cards) => (Array.isArray(cards) ? cards as PhysCard[] : [])) as [PhysCard[], PhysCard[], PhysCard[]];
    this.bottom = Array.isArray(raw.bottom) ? raw.bottom.filter(isCard) : [];
    this.bottomCards = Array.isArray(raw.bottomCards) ? raw.bottomCards as PhysCard[] : [];
    // 先叫席位也要活过快照重建：开桌抽定之后、开局之前，引擎会被 hydrate 一次。
    // 旧快照没有这个字段，按 0（桌主先叫）恢复，跟新开桌的默认值一致。
    const rawFirstBidder = raw.firstBidder;
    this.firstBidder = Number.isSafeInteger(rawFirstBidder) && (rawFirstBidder as number) >= 0 && (rawFirstBidder as number) < SEAT_COUNT
      ? rawFirstBidder as number : 0;
    this.dealer = typeof raw.dealer === 'number' ? raw.dealer : 0;
    this.bidIndex = typeof raw.bidIndex === 'number' ? raw.bidIndex : 0;
    this.bids = typeof raw.bids === 'number' ? raw.bids : 0;
    this.redeals = typeof raw.redeals === 'number' ? raw.redeals : 0;
    this.turnId = typeof raw.turnId === 'string' ? raw.turnId : undefined;
    this.deadline = typeof raw.deadline === 'number' ? raw.deadline : 0;
    this.passes = typeof raw.passes === 'number' ? raw.passes : 0;
    this.bombs = typeof raw.bombs === 'number' ? raw.bombs : 0;
    this.result = typeof raw.result === 'string' ? raw.result : '';
    this.roundPlays.clear();
    for (const pair of Array.isArray(raw.roundPlays) ? raw.roundPlays : []) {
      const [id, entry] = pair as [unknown, unknown];
      const row = entry as Record<string, unknown>;
      if (typeof id !== 'string' || !row || typeof row !== 'object') throw new Error('斗地主存档的轮次出牌形状不对');
      this.roundPlays.set(id, {
        seat: String(row.seat ?? id),
        move: restoreMove(row.move),
        cards: Array.isArray(row.cards) ? row.cards as PhysCard[] : [],
      });
    }
    this.roundPasses.clear();
    for (const id of Array.isArray(raw.roundPasses) ? raw.roundPasses : []) {
      if (typeof id === 'string') this.roundPasses.add(id);
    }
    const last = raw.lastPlay as Record<string, unknown> | null;
    this.lastPlay = last && typeof last === 'object'
      ? {
        seat: String(last.seat ?? ''),
        move: restoreMove(last.move),
        cards: Array.isArray(last.cards) ? last.cards as PhysCard[] : [],
      }
      : undefined;
    this.status = raw.status;
  }

  rearm(now: number, downtimeMs: number, minHumanMs: number): void {
    if (this.status !== 'bidding' && this.status !== 'playing') return;
    const seat = this.currentSeat();
    if (!seat) return;
    if (seat.bot) {
      this.deadline = now + this.botDelayMs;
      return;
    }
    const remaining = Math.max(0, this.deadline - (now - downtimeMs));
    this.deadline = now + Math.max(remaining, minHumanMs);
  }

  autoPlay(seatId: string, now: number): TableStep | null {
    if (this.status !== 'bidding' && this.status !== 'playing') return null;
    if (this.turnId !== seatId) return null;
    const seat = this.seats.find((entry) => entry.id === seatId);
    if (!seat) return null;
    if (this.status === 'bidding') return this.bid(seat.id, chooseBid(seat.hand), now, true);
    const picked = chooseMove(seat.hand, this.lastPlay?.move ?? null, this.botContext(seat));
    if (picked && picked.length > 0) return this.play(seat.id, picked, now, true);
    return this.pass(seat.id, now, true);
  }

  private dealRound(): void {
    const dealt = deal(this.rng);
    this.hands = dealt.hands;
    this.handCards = dealt.handCards;
    this.bottom = dealt.bottom;
    this.bottomCards = dealt.bottomCards;
    this.seats.forEach((seat, index) => {
      seat.hand = sortCards(this.hands[index] ?? []);
      seat.cards = this.handCards[index] ?? [];
      seat.role = null;
      seat.plays = 0;
    });
    this.bidIndex = this.dealer;
    this.bids = 0;
    this.status = 'bidding';
    this.turnId = this.seats[this.bidIndex].id;
    this.lastPlay = undefined;
    this.passes = 0;
    this.roundPlays.clear();
    this.roundPasses.clear();
    this.bombs = 0;
    this.result = '';
    this.turnId = this.seats[this.bidIndex].id;
  }

  private bid(seatId: string, call: boolean, now: number, auto: boolean): TableStep {
    if (this.status !== 'bidding') throw new TableError('not_started', '现在不是在叫地主');
    const seat = this.seats.find((entry) => entry.id === seatId);
    if (!seat) throw new TableError('not_seated', '你不在桌上');
    if (this.turnId !== seatId) throw new TableError('not_turn', '还没轮到你叫地主');
    const events: TableEvent[] = [{
      type: 'parlor.table.action',
      scope: { kind: 'room' },
      text: `${seat.name} ${call ? '叫地主' : '不叫'}${auto ? '（超时）' : ''}。`,
      data: { game: this.game, seat: seat.id, action: 'bid', call },
    }];
    if (call) {
      this.crown(this.seats.indexOf(seat));
      events.push({
        type: 'parlor.table.action',
        scope: { kind: 'room' },
        text: `底牌是 ${formatCards(this.bottom)}，${seat.name} 当地主，先出牌。`,
        data: { game: this.game, landlord: seat.id, bottom: [...this.bottom] },
      });
      this.arm(now);
      return { events, views: this.turnViews() };
    }
    this.bids += 1;
    if (this.bids < SEAT_COUNT) {
      this.bidIndex = (this.bidIndex + 1) % SEAT_COUNT;
      this.turnId = this.seats[this.bidIndex].id;
      this.arm(now);
      return { events, views: this.turnViews() };
    }
    this.redeals += 1;
    if (this.redeals > MAX_REDEALS) {
      const forced = this.seats[this.dealer];
      this.crown(this.dealer);
      events.push({
        type: 'parlor.table.action',
        scope: { kind: 'room' },
        text: `${MAX_REDEALS} 次都没人叫，按约定 ${forced.name} 直接当地主。底牌是 ${formatCards(this.bottom)}。`,
        data: { game: this.game, landlord: forced.id, bottom: [...this.bottom], forced: true },
      });
      this.arm(now);
      return { events, views: this.turnViews() };
    }
    this.dealer = (this.dealer + 1) % SEAT_COUNT;
    this.dealRound();
    const first = this.seats[this.bidIndex];
    events.push({
      type: 'parlor.table.action',
      scope: { kind: 'room' },
      text: `三家都不叫，重新发牌；这回 ${first.name} 先叫。`,
      data: { game: this.game, redeal: true },
    });
    this.arm(now);
    return { events, views: this.turnViews() };
  }

  private crown(index: number): void {
    const seat = this.seats[index];
    for (const entry of this.seats) entry.role = entry.id === seat.id ? 'landlord' : 'farmer';
    seat.hand = sortCards([...seat.hand, ...this.bottom]);
    seat.cards = sortPhys([...seat.cards, ...this.bottomCards]);
    this.status = 'playing';
    this.turnId = seat.id;
    this.lastPlay = undefined;
    this.passes = 0;
    this.roundPlays.clear();
    this.roundPasses.clear();
  }

  private play(seatId: string, cards: readonly string[], now: number, auto: boolean): TableStep {
    if (this.status !== 'playing') throw new TableError('not_started', '这张桌子没在玩');
    const seat = this.seats.find((entry) => entry.id === seatId);
    if (!seat) throw new TableError('not_seated', '你不在桌上');
    if (this.turnId !== seatId) throw new TableError('not_turn', '还没轮到你出牌');
    const entry = parseMove(cards);
    if (!entry) throw new TableError('bad_action', `这不是合法的牌型：${formatCards(cards as Card[])}`);
    this.ensureHolding(seat, entry.cards);
    if (!canBeat(entry, this.lastPlay?.move ?? null)) {
      throw new TableError('bad_action', '这手牌压不过上一手');
    }
    const played = this.discard(seat, entry.cards);
    seat.plays += 1;
    if (entry.type === 'bomb' || entry.type === 'rocket') this.bombs += 1;
    this.lastPlay = { seat: seat.id, move: entry, cards: played };
    this.roundPlays.set(seat.id, this.lastPlay);
    this.passes = 0;
    const events: TableEvent[] = [{
      type: 'parlor.table.action',
      scope: { kind: 'room' },
      text: `${seat.name} ${auto ? '超时，自动' : ''}出了 ${formatCards(entry.cards)}（${moveLabel(entry)}）。`,
      data: { game: this.game, seat: seat.id, action: 'play', cards: entry.cards, label: moveLabel(entry) },
    }];
    if (seat.hand.length === 0) {
      return this.finish(seat, events);
    }
    return this.advance(now, events, seat);
  }

  private pass(seatId: string, now: number, auto: boolean): TableStep {
    if (this.status !== 'playing') throw new TableError('not_started', '这张桌子没在玩');
    const seat = this.seats.find((entry) => entry.id === seatId);
    if (!seat) throw new TableError('not_seated', '你不在桌上');
    if (this.turnId !== seatId) throw new TableError('not_turn', '还没轮到你');
    if (!this.lastPlay) throw new TableError('bad_action', '这一轮你先出，必须出牌');
    this.passes += 1;
    this.roundPasses.add(seat.id);
    this.roundPlays.delete(seat.id);
    const last = this.lastPlay;
    const events: TableEvent[] = [{
      type: 'parlor.table.action',
      scope: { kind: 'room' },
      text: `${seat.name} ${auto ? '超时，' : ''}过。`,
      data: { game: this.game, seat: seat.id, action: 'pass' },
    }];
    if (this.passes >= SEAT_COUNT - 1) {
      const leader = this.seats.find((entry) => entry.id === last.seat)!;
      this.lastPlay = undefined;
      this.passes = 0;
      this.roundPlays.clear();
      this.roundPasses.clear();
      this.turnId = leader.id;
      events.push({
        type: 'parlor.table.action',
        scope: { kind: 'room' },
        text: `两家都不要，${leader.name} 重新领出。`,
        data: { game: this.game, seat: leader.id, action: 'lead' },
      });
      this.arm(now);
      return { events, views: this.turnViews() };
    }
    return this.advance(now, events, seat);
  }

  private advance(now: number, events: TableEvent[], from: Seat): TableStep {
    const next = this.seats[(this.seats.indexOf(from) + 1) % SEAT_COUNT];
    this.turnId = next.id;
    this.arm(now);
    return { events, views: this.turnViews() };
  }

  private roundResult(winner: Seat) {
    const landlord = this.landlord()!;
    const landlordWon = winner.role === 'landlord';
    const farmers = this.seats.filter((seat) => seat.role === 'farmer');
    const score = scoreRound({
      landlordWon,
      bombs: this.bombs,
      farmerPlays: farmers.reduce((sum, seat) => sum + seat.plays, 0),
      landlordPlays: landlord.plays,
    });
    return {
      landlord: landlord.id,
      winners: (landlordWon ? [landlord] : farmers).map((seat) => seat.id),
      multiplier: score.multiplier,
      spring: score.spring,
      antiSpring: score.antiSpring,
      revealed: this.seats.map((seat) => ({
        id: seat.id, name: seat.name, cards: [...seat.hand], handCards: seat.cards.map((card) => ({ ...card })),
      })),
    };
  }

  private finish(winner: Seat, events: TableEvent[]): TableStep {
    const landlord = this.landlord()!;
    const result = this.roundResult(winner);
    this.status = 'ended';
    this.turnId = undefined;
    this.deadline = 0;
    const side = winner.role === 'landlord' ? '地主赢' : '农民赢';
    const extra = result.spring ? '，春天' : result.antiSpring ? '，反春' : '';
    this.result = `${side}；地主 ${landlord.name}，倍数 x${result.multiplier}${extra}。`;
    events.push({
      type: 'parlor.table.end',
      scope: { kind: 'room' },
      text: `斗地主结束：${this.result}手牌：${this.seats.map((seat) => `${seat.name} 剩 ${formatCards(seat.hand) || '无'}`).join('；')}。`,
      data: {
        game: this.game,
        ...result,
      },
    });
    const seatResults = this.seats.map(seat => ({
      seatId: seat.id,
      rank: result.winners.includes(seat.id) ? 1 : result.winners.length + 1,
      team: seat.role === 'landlord' ? 'landlord' : 'farmers',
    }));
    return { events, views: [], ended: true, seatResults };
  }

  private ensureHolding(seat: Seat, cards: readonly Card[]): void {
    const counts = new Map<Card, number>();
    for (const card of seat.hand) counts.set(card, (counts.get(card) ?? 0) + 1);
    for (const card of cards) {
      const left = counts.get(card) ?? 0;
      if (left <= 0) throw new TableError('bad_action', `你手里没有这张牌：${card}`);
      counts.set(card, left - 1);
    }
  }

  /** 抽走这手牌。hand 与 cards 逐张对齐，所以同一个下标在两处一起删；返回删掉的实体牌。 */
  private discard(seat: Seat, cards: readonly Card[]): PhysCard[] {
    const played: PhysCard[] = [];
    for (const card of cards) {
      const index = seat.hand.indexOf(card);
      if (index < 0) continue;
      seat.hand.splice(index, 1);
      const [removed] = seat.cards.splice(index, 1);
      if (removed) played.push(removed);
    }
    return played;
  }

  private currentSeat(): Seat | undefined {
    return this.seats.find((seat) => seat.id === this.turnId);
  }

  private landlord(): Seat | undefined {
    return this.seats.find((seat) => seat.role === 'landlord');
  }

  private botContext(seat: Seat): BotContext {
    const last = this.lastPlay
      ? this.seats.find((entry) => entry.id === this.lastPlay!.seat)
      : undefined;
    const opponents = this.seats.filter((entry) => entry.role !== seat.role);
    return {
      role: seat.role ?? 'farmer',
      lastPlayBy: last?.role ?? undefined,
      minOpponentLeft: Math.min(...opponents.map((entry) => entry.hand.length)),
    };
  }

  /** 54 张牌扣除三家当前余牌，恰好是已经公开打出的牌；兼容现有存档，无新增秘密。 */
  private playedCards(): Card[] {
    return subtractCards(DECK, this.seats.flatMap((seat) => seat.hand));
  }

  private assistFor(seat: Seat): DoudizhuAssist {
    const next = this.seats[(this.seats.indexOf(seat) + 1) % SEAT_COUNT];
    return buildAssist(seat.hand, this.playedCards(), this.lastPlay?.move ?? null, {
      ...this.botContext(seat),
      opponentCardsLeft: this.seats.filter((other) => other.role !== seat.role).map((other) => other.hand.length),
      nextRole: next.role ?? undefined,
      nextCardsLeft: next.hand.length,
    });
  }

  /** 轮到自己时给网页一个可点的建议；不轮到时没有。 */
  private hintFor(seat: Seat, assist?: DoudizhuAssist): { bid?: boolean; cards?: Card[]; label?: string; pass?: boolean; passReason?: string } | undefined {
    if (this.status !== 'bidding' && this.status !== 'playing') return undefined;
    if (this.turnId !== seat.id) return undefined;
    if (this.status === 'bidding') return { bid: chooseBid(seat.hand) };
    const cards = chooseMove(seat.hand, this.lastPlay?.move ?? null, this.botContext(seat));
    if (!cards?.length) {
      // 陪练可能为了留炸弹或让队友而过牌；网页提示仍须给出可压牌。
      const legal = assist?.suggestions.find(entry => entry.action.move === 'play');
      if (legal?.action.move !== 'play') return { pass: true };
      const first = assist?.suggestions[0];
      return { cards: legal.action.cards, label: legal.label, ...(first?.action.move === 'pass' ? { passReason: first.reason } : {}) };
    }
    const entry = parseMove(cards);
    return { cards: [...cards], ...(entry ? { label: moveLabel(entry) } : {}) };
  }

  private cardsLeft(): Record<string, number> {
    return Object.fromEntries(this.seats.map((seat) => [seat.id, seat.hand.length]));
  }

  private turnViews(): string[] {
    const seat = this.currentSeat();
    return seat && !seat.bot ? [seat.id] : [];
  }

  private arm(now: number): void {
    const seat = this.currentSeat();
    if (!seat) {
      this.deadline = 0;
      return;
    }
    this.deadline = now + (seat.bot
      ? this.botDelayMs
      : this.status === 'bidding' ? this.bidMs : this.turnMs);
  }
}
