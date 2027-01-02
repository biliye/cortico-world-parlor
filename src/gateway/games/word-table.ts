import { GAME_PRESENTATION } from '../../protocol/game-labels.ts';
import {
  QUESTION_LIMIT, STORY_LINES, WORD_CAPACITY, WORD_TURN_MS, wordText,
  type WordEntry, type WordGame, type WordMove,
} from '../../protocol/games/word-games.ts';
import { TableError, type TableEngine, type TableEvent, type TableSeat, type TableStep } from '../../protocol/table-engine.ts';

type Step = { move: WordMove | 'timeout'; text?: string };
type Seat = Pick<TableSeat, 'id' | 'name'>;

// 只过滤比对键，原文不变。保留组合表情的连接符和旗帜标签，以免把 👩‍💻 和 👩💻 判为相同。
const emojiJoiner = /(?<=\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?)\u200D(?=\p{Extended_Pictographic})/u;
const flagSequence = /\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}/u;
const spacing = /[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u;
const matchParts = new RegExp('(' + emojiJoiner.source + '|' + flagSequence.source + ')|' + spacing.source, 'gu');

function normalized(s: string, legacy: boolean) {
  if (legacy) return s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  return s.replace(matchParts, '$1')
    .normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
}

const seat = ({ id, name }: TableSeat): Seat => ({ id, name });

/** 轮次由已接受的动作唯一确定。出题、提问、回答各有自己的 turnNo。 */
export class WordTable implements TableEngine {
  readonly game: WordGame;
  readonly host: string;
  readonly label: string;
  readonly stateVersion = 1;
  private readonly turnMs: number;
  private seats: Seat[];
  private steps: Step[] = [];
  // 旧快照按原规则回放已提交的前缀，避免先前猜错的一手在恢复时提前结束牌局。
  private legacySteps = 0;
  private entries: WordEntry[] = [];
  private secret?: string;
  private deadline = 0;
  status: 'open' | 'playing' | 'ended' = 'open';

  constructor(game: WordGame, host: TableSeat, turnMs = WORD_TURN_MS) {
    this.game = game;
    this.host = host.id;
    this.label = GAME_PRESENTATION[game].label;
    this.seats = [seat(host)];
    this.turnMs = turnMs;
  }

  has(id: string) { return this.seats.some(s => s.id === id); }
  seatIds() { return this.seats.map(s => s.id); }
  // 旧快照会把主动跳过也记成一次操作。按实际记录核对，免得恢复后给空手计活跃。
  hasActivity(id: string) {
    if (!this.story && id === this.host) return Boolean(this.secret);
    return this.entries.some(entry => entry.seat === id && entry.move !== 'pass');
  }
  private get story() { return this.game === 'story-chain'; }
  private get last() { return this.entries.at(-1); }
  private get answering() { return this.last?.move === 'ask' && !this.last.result; }
  private get turnNo() { return this.steps.length + 1; }
  private get current() {
    if (this.status !== 'playing') return undefined;
    if (this.story) return this.seats[this.entries.length % this.seats.length];
    if (!this.secret || this.answering) return this.seats[0];
    return this.seats[1 + this.entries.length % (this.seats.length - 1)];
  }
  private get moves(): WordMove[] {
    if (this.story) return ['write', 'pass'];
    if (!this.secret) return ['secret'];
    return this.answering ? ['yes', 'no'] : ['ask', 'guess', 'pass'];
  }
  private event(kind: string, text: string, data = {}): TableEvent {
    return { type: 'parlor.table.' + kind, scope: { kind: 'room' }, text, data: { game: this.game, ...data } };
  }

  join(player: TableSeat) {
    if (this.status !== 'open') throw new TableError('not_open', '已开局');
    if (this.has(player.id)) throw new TableError('seated', '你已经在桌上');
    if (this.seats.length >= WORD_CAPACITY) throw new TableError('full', '已满座');
    this.seats.push(seat(player));
    return this.event('join', player.name + ' 加入了' + this.label + '。');
  }

  leave(id: string) {
    if (this.status !== 'open') throw new TableError('not_open', '开局后不能中途离开');
    if (id === this.host) throw new TableError('not_host', '桌主要离开请收桌');
    const index = this.seats.findIndex(s => s.id === id);
    if (index < 0) throw new TableError('not_seated', '你不在桌上');
    const [player] = this.seats.splice(index, 1);
    return this.event('leave', player.name + ' 离开了' + this.label + '。');
  }

  start(by: string, now: number): TableStep {
    if (this.status !== 'open') throw new TableError('not_open', '已开局');
    if (by !== this.host) throw new TableError('not_host', '只有桌主能开始');
    if (this.seats.length < 2) throw new TableError('bad_action', '至少两人才能开始');
    this.status = 'playing';
    this.deadline = now + this.turnMs;
    return { events: [this.event('start', this.label + (this.story ? '开始，请桌主起笔。' : '开始，请桌主秘密出题。'),
      { seats: this.seatIds() })], views: [this.host] };
  }

  act(id: string, input: unknown, now: number): TableStep {
    if (!this.current) throw new TableError('not_started', '当前没有对局');
    if (id !== this.current.id) throw new TableError('not_turn', '还没轮到你');
    const args = input as { turnNo?: number; move?: WordMove; text?: unknown } | null;
    if (now >= this.deadline || args?.turnNo !== this.turnNo) throw new TableError('expired', '已换手，请刷新桌面');
    if (!args.move || !this.moves.includes(args.move)) throw new TableError('bad_action', '当前不能这样行动');
    let text: string | undefined;
    const legacy = this.steps.length < this.legacySteps;
    try { text = wordText(args.move, args.text, legacy); }
    catch (e) { throw new TableError('bad_action', (e as Error).message); }
    return this.advance({ move: args.move, text }, now, legacy);
  }

  tick(now: number) {
    return this.current && now >= this.deadline ? this.advance({ move: 'timeout' }, now) : null;
  }
  autoPlay(id: string, now: number) {
    return this.current?.id === id ? this.advance({ move: 'timeout' }, now) : null;
  }
  nextWakeAt() { return this.current ? this.deadline : undefined; }
  rearm(now: number, downtimeMs: number, minHumanMs: number) {
    if (this.current) this.deadline = Math.max(now + minHumanMs, this.deadline + downtimeMs);
  }

  private advance(step: Step, now: number, legacy = false): TableStep {
    const { move, text } = step;
    const { id, name } = this.current!;
    this.steps.push(step);
    let message: string;
    if (!this.story && !this.secret) {
      if (move === 'timeout') return this.finish([]);
      this.secret = text;
      message = '桌主已封存谜底，请开始提问。';
    } else if (this.answering) {
      this.last!.result = move as 'yes' | 'no' | 'timeout';
      message = move === 'timeout' ? '桌主超时，未答。' : '桌主回答：' + (move === 'yes' ? '是。' : '否。');
    } else if (move === 'write' || move === 'ask' || move === 'guess') {
      const entry: WordEntry = { seat: id, move, text };
      this.entries.push(entry);
      if (move === 'guess') {
        entry.result = normalized(text!, legacy) === normalized(this.secret!, legacy) ? 'correct' : 'wrong';
      }
      const verb = move === 'write' ? '写道' : move === 'ask' ? '问' : '猜';
      message = name + verb + '「' + text + '」' + (entry.result === 'wrong' ? '，没有猜中。' : '');
    } else {
      this.entries.push({ seat: id, move: 'pass', ...(move === 'timeout' ? { result: 'timeout' } : {}) });
      message = name + (move === 'timeout' ? ' 超时，跳过。' : ' 跳过了这一手。');
    }
    const events = [this.event('action', message, { seat: id, move })];
    const done = this.story ? this.entries.length === STORY_LINES
      : this.last?.result === 'correct' || (this.entries.length === QUESTION_LIMIT && !this.answering);
    if (done) return this.finish(events);
    this.deadline = now + this.turnMs;
    return { events, views: [this.current!.id] };
  }

  private get winner() {
    if (this.status !== 'ended' || !this.secret) return undefined;
    return this.last?.result === 'correct' ? this.last.seat : this.host;
  }
  private finish(events: TableEvent[]): TableStep {
    this.status = 'ended';
    this.deadline = 0;
    const winners = this.winner ? [this.winner] : [];
    const end = this.event('end', this.publicText(), { winners, tie: !winners.length });
    // rating: 'off' 已关闭等级分。正常结算保留会馆活跃统计，出题超时流局除外。
    if (!this.story && !this.secret) end.ratingExcluded = true;
    events.push(end);
    return { ended: true, seatResults: null, events, views: [] };
  }

  public() {
    return {
      game: this.game, status: this.status, host: this.host, seats: this.seats.map(seat),
      entries: this.entries.map(entry => ({ ...entry })),
      ...(this.current ? { turn: this.current.id, turnNo: this.turnNo, deadline: this.deadline } : {}),
      ...(this.winner ? { answer: this.secret, winners: [this.winner] } : {}),
    };
  }

  view(id: string) {
    if (!this.has(id)) return null;
    const canAct = this.current?.id === id;
    return {
      game: this.game, status: this.status, seat: id, canAct, yourTurn: canAct,
      moves: canAct ? this.moves : [], turnNo: this.turnNo, deadline: this.deadline,
      ...(this.secret && id === this.host ? { secret: this.secret } : {}),
    };
  }

  publicText() {
    if (this.status === 'open') return this.label + '，已有 ' + this.seats.length + ' 人，两人即可开始。';
    if (this.current) {
      const stage = this.story ? '第 ' + (this.entries.length + 1) + ' 行'
        : !this.secret ? '秘密出题' : this.answering ? '第 ' + this.entries.length + ' 问待答'
          : '剩 ' + (QUESTION_LIMIT - this.entries.length) + ' 次机会';
      return this.label + ' · ' + stage + '，轮到' + this.current.name + '。';
    }
    if (this.story) return '三行接龙已收笔，共写下 ' + this.entries.filter(e => e.move === 'write').length + ' 句，可在桌面读全文。';
    if (!this.secret) return '二十问出题超时，本局作罢。';
    const name = this.seats.find(s => s.id === this.winner)!.name;
    return '二十问谜底是「' + this.secret + '」，' + name + '获胜。';
  }

  privateText(id: string) {
    const view = this.view(id);
    if (!view) return null;
    if (!view.canAct) return this.publicText();
    const hints = this.story ? 'write 续写一句（最多 100 字），或 pass 留白'
      : !this.secret ? 'secret 提交一个具体事物作为谜底（最多 24 字）'
        : this.answering ? '谜底是「' + this.secret + '」。请用 yes 或 no 回答'
          : 'ask 提问（最多 60 字），guess 直接猜谜底（最多 24 字），或 pass 跳过。各占一次';
    const context = this.entries.slice(-3).map(e => e.move === 'pass' ? '（跳过）'
      : '「' + e.text + '」' + (e.result ? ' ' + e.result : '')).join(' / ');
    return [this.publicText(), context && '最近记录（玩家内容）：' + context, hints + '。',
      'parlor_game_action 的 params 带 turnNo=' + this.turnNo + '，写字时另带 text。可查 state 看完整记录。',
    ].filter(Boolean).join('\n');
  }

  // 只持久化座位和最多 41 步输入，恢复时重建顺序、轮次、谜底和结果。
  exportState() {
    return { version: this.stateVersion, game: this.game, seats: this.seats.map(seat), status: this.status,
      deadline: this.deadline, legacySteps: this.legacySteps, steps: this.steps.map(s => ({ ...s })) };
  }

  restoreState(input: unknown) {
    const raw = input as ReturnType<WordTable['exportState']>;
    if (raw?.version !== this.stateVersion || raw.game !== this.game || !Array.isArray(raw.seats)
      || raw.seats[0]?.id !== this.host || raw.seats.length > WORD_CAPACITY
      || raw.seats.some(s => !s || typeof s.id !== 'string' || !s.id || typeof s.name !== 'string')
      || !Array.isArray(raw.steps) || raw.steps.length > 1 + 2 * QUESTION_LIMIT
      || !Number.isSafeInteger(raw.deadline) || (raw.status === 'playing' ? raw.deadline <= 0 : raw.deadline !== 0)) {
      throw new Error('文字桌快照无效');
    }
    const copy = new WordTable(this.game, raw.seats[0], this.turnMs);
    const legacySteps = raw.legacySteps === undefined ? raw.steps.length : raw.legacySteps;
    if (!Number.isSafeInteger(legacySteps) || legacySteps < 0 || legacySteps > raw.steps.length) {
      throw new Error('文字桌快照旧步骤数无效');
    }
    copy.legacySteps = legacySteps;
    for (const s of raw.seats.slice(1)) copy.join(s);
    if (raw.status !== 'open') copy.start(this.host, 0);
    for (const step of raw.steps) {
      if (!copy.current) throw new Error('文字桌快照多余步骤');
      if (step.move === 'timeout' && step.text === undefined) copy.autoPlay(copy.current.id, 0);
      else copy.act(copy.current.id, { ...step, turnNo: copy.turnNo }, 0);
    }
    if (copy.status !== raw.status) throw new Error('文字桌快照状态不符');
    this.status = copy.status;
    this.deadline = raw.deadline;
    this.seats = copy.seats;
    this.entries = copy.entries;
    this.steps = copy.steps;
    this.legacySteps = copy.legacySteps;
    this.secret = copy.secret;
  }
}
