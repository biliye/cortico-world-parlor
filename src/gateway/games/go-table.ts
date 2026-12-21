import { TableError, type TableEngine, type TableEvent, type TableSeat, type TableStatus, type TableStep } from '../../protocol/table-engine.ts';
import { serverClockShort } from '../../protocol/clock.ts';
import {
  GO_COO_MS, GO_HUMAN_MS, GO_MAX_PLIES, GO_POINTS, colorName, indexOf, isPoint, opposite,
  positionKey, scoreGo, suggestGo, tryPlace, type GoColor, type GoHint, type GoMove,
} from '../../protocol/games/go-rules.ts';

type Score = ReturnType<typeof scoreGo>;
type Result = { winner: GoColor; cause: 'score' | 'limit' | 'resign'; score?: Score };
type Last = { color: GoColor; point: GoMove; captured: number };

class GoMatch {
  board = Array<number>(GO_POINTS).fill(0);
  moves: GoMove[] = [];
  seen = new Set([positionKey(this.board)]);
  captures = { 1: 0, 2: 0 };
  last: Last | undefined;
  result: Result | undefined;

  get turn(): GoColor { return this.moves.length % 2 === 0 ? 1 : 2; }

  play(point: GoMove): Last {
    const color = this.turn;
    let captured = 0;
    if (point) {
      const move = tryPlace(this.board, indexOf(point), color, this.seen);
      if (move.error !== undefined) throw new TableError('bad_action', move.error);
      this.board = move.board;
      this.seen.add(move.key);
      captured = move.captured.length;
      this.captures[color] += captured;
    }
    const twoPasses = point === null && this.moves.at(-1) === null;
    this.moves.push(point ? { ...point } : null);
    this.last = { color, point: point ? { ...point } : null, captured };
    if (twoPasses || this.moves.length === GO_MAX_PLIES) {
      const score = scoreGo(this.board);
      this.result = { winner: score.black > score.whiteTotal ? 1 : 2, cause: twoPasses ? 'score' : 'limit', score };
    }
    return this.last;
  }
}

export class GoTable implements TableEngine {
  readonly game = 'go';
  readonly label = '围棋';
  readonly stateVersion = 1;
  readonly host: string;
  status: TableStatus = 'open';
  private seats: TableSeat[];
  private blackIndex: number;
  private deadline = 0;
  private readonly turnMs?: number;
  private match = new GoMatch();
  private hint?: GoHint;

  constructor(host: TableSeat, turnMs?: number, firstSeat = 0) {
    this.host = host.id;
    this.seats = [{ ...host }];
    this.turnMs = turnMs;
    this.blackIndex = firstSeat === 1 ? 1 : 0;
  }

  private seatOf(color: GoColor): TableSeat { return this.seats[color === 1 ? this.blackIndex : 1 - this.blackIndex]; }
  private get turnSeat(): TableSeat { return this.seatOf(this.match.turn); }
  private canAct(seatId: string): boolean { return this.status === 'playing' && this.turnSeat.id === seatId; }
  private advance(now: number): TableStep['views'] {
    const seat = this.turnSeat;
    this.deadline = now + (this.turnMs ?? (seat.kind === 'human' ? GO_HUMAN_MS : GO_COO_MS));
    return [seat.id];
  }

  has(seatId: string): boolean { return this.seats.some(seat => seat.id === seatId); }
  seatIds(): string[] { return this.seats.map(seat => seat.id); }

  private event(type: string, text: string, data: Record<string, unknown> = {}): TableEvent {
    return { type: `parlor.table.${type}`, scope: { kind: 'room' }, text, data: { game: this.game, ...data } };
  }

  join(seat: TableSeat): TableEvent {
    if (this.status !== 'open') throw new TableError('not_open', '围棋已开局');
    if (this.has(seat.id)) throw new TableError('seated', '你已经入座');
    if (this.seats.length === 2) throw new TableError('full', '围棋桌已满');
    this.seats.push({ ...seat });
    return this.event('join', `${seat.name} 坐到了围棋桌。`, { seat: seat.id });
  }

  leave(seatId: string): TableEvent {
    if (this.status !== 'open') throw new TableError('not_open', '开局后由宿主处理离桌');
    if (!this.has(seatId)) throw new TableError('not_seated', '你没有入座');
    if (seatId === this.host) throw new TableError('not_host', '桌主离开请收桌');
    this.seats = this.seats.filter(seat => seat.id !== seatId);
    return this.event('left', '一位玩家离开了围棋桌。', { seat: seatId });
  }

  start(by: string, now: number): TableStep {
    if (by !== this.host) throw new TableError('not_host', '只有桌主可以开局');
    if (this.status !== 'open' || this.seats.length !== 2) throw new TableError('not_open', '需要两席坐满才能开局');
    this.status = 'playing';
    return { events: [this.event('start', `围棋开局，${this.turnSeat.name} 执黑先行。`)], views: this.advance(now) };
  }

  private recommendation(): GoHint {
    const { board, turn, seen, moves } = this.match;
    return this.hint ??= suggestGo(board, turn, seen, moves.length, moves.at(-1) === null);
  }

  act(seatId: string, value: unknown, now: number): TableStep {
    if (this.status !== 'playing') throw new TableError('not_started', '围棋桌当前不可走棋');
    if (!this.canAct(seatId)) throw new TableError('not_turn', '还没轮到你');
    if (now >= this.deadline) throw new TableError('expired', '本手已超时');
    const { action, row, col } = (value ?? {}) as Record<string, unknown>;
    const point = { row, col };
    if (action === 'place' && isPoint(point)) return this.play(point, now, false);
    if (row === undefined && col === undefined) {
      if (action === 'pass') return this.play(null, now, false);
      if (action === 'play_hint') return this.play(this.recommendation().point, now, false);
      if (action === 'resign') {
        this.match.result = { winner: opposite(this.match.turn), cause: 'resign' };
        return this.end([this.event('resign', `${this.turnSeat.name} 认输了。`, { seat: seatId })]);
      }
    }
    throw new TableError('bad_action', '落子须给 0–8 的行列；停着、采纳建议和认输不带坐标');
  }

  private play(point: GoMove, now: number, automatic: boolean): TableStep {
    const seat = this.turnSeat;
    const last = this.match.play(point);
    this.hint = undefined;
    const move = point ? `落子 ${point.row},${point.col}` : '停着';
    const capture = last.captured ? `，提 ${last.captured} 子` : '';
    const events = [this.event('action', `${seat.name}${automatic ? '（托管）' : ''}${move}${capture}。`, { move: last, seat: seat.id })];
    if (this.match.result) return this.end(events);
    return { events, views: this.advance(now) };
  }

  private end(events: TableEvent[]): TableStep {
    this.status = 'ended';
    this.deadline = 0;
    this.hint = undefined;
    const result = this.match.result!;
    const winner = this.seatOf(result.winner).id;
    events.push(this.event('end', this.publicText(), { winners: [winner], cause: result.cause, score: result.score }));
    return { events, views: [], ended: true, seatResults: null };
  }

  autoPlay(seatId: string, now: number): TableStep | null {
    return this.canAct(seatId) ? this.play(this.recommendation().point, now, true) : null;
  }

  tick(now: number): TableStep | null {
    return this.status === 'playing' && now >= this.deadline ? this.autoPlay(this.turnSeat.id, now) : null;
  }

  nextWakeAt(): number | undefined { return this.status === 'playing' ? this.deadline : undefined; }
  rearm(now: number, downtimeMs: number, minHumanMs: number): void {
    if (this.status === 'playing') this.deadline = now + Math.max(this.deadline - (now - downtimeMs), minHumanMs);
  }

  public() {
    const { board, moves, last, captures, result } = this.match;
    return {
      game: this.game, host: this.host, status: this.status, board: board.slice(), plies: moves.length,
      seats: this.seats.map((seat, i) => ({ ...seat, color: i === this.blackIndex ? 1 : 2 })),
      last: last && { ...last, point: last.point && { ...last.point } }, captures: { ...captures },
      turn: this.status === 'playing' ? this.turnSeat.id : undefined, deadline: this.nextWakeAt(),
      winner: result && this.seatOf(result.winner).id, cause: result?.cause, score: result?.score && { ...result.score },
      startBlockers: this.seats.length === 2 ? [] : ['等待第二位玩家入座'],
    };
  }

  view(seatId: string) {
    if (!this.has(seatId)) return null;
    const canAct = this.canAct(seatId);
    const hint = canAct ? this.recommendation() : undefined;
    return { ...this.public(), seat: seatId, canAct, yourTurn: canAct, hint: hint && { ...hint, point: hint.point && { ...hint.point } } };
  }

  publicText(): string {
    if (this.status === 'open') return '围棋等人中，两席坐满开局。';
    const { result, moves, turn } = this.match;
    if (!result) return `围棋第 ${moves.length + 1} 手，轮到 ${this.turnSeat.name}（${colorName(turn)}）。`;
    const winner = this.seatOf(result.winner).name;
    if (!result.score) return `${winner} 获胜（对手认输）。`;
    const { black, whiteTotal } = result.score;
    return `${winner} 获胜（${result.cause === 'limit' ? '手数上限，' : ''}黑 ${black} · 白 ${whiteTotal} 含贴目）。`;
  }

  privateText(seatId: string): string | null {
    return this.has(seatId) ? this.publicText() : null;
  }

  turnNotification(seatId: string, tableId: string, revision: number) {
    if (!this.canAct(seatId)) return null;
    const { point, reason } = this.recommendation();
    const { last, moves, turn } = this.match;
    const previous = last ? last.point ? `上手 ${last.point.row},${last.point.col}${last.captured ? ` 提 ${last.captured} 子` : ''}。` : '上手停着。' : '';
    const suggestion = point ? `落子 ${point.row},${point.col}` : '停着';
    const action = { table: tableId, revision, action: 'play_hint', params: {} };
    return {
      text: `【围棋第 ${moves.length + 1} 手】你执${colorName(turn)}，${serverClockShort(this.deadline)} 截止。${previous}建议${suggestion}（${reason}）。可直接执行 parlor_game_action ${JSON.stringify(action)}`,
      view: {
        game: this.game, seat: seatId, status: this.status, deadline: this.deadline,
        turnNo: moves.length + 1, color: turn, hintPoint: point && { ...point },
      },
    };
  }

  exportState() {
    return {
      version: this.stateVersion, status: this.status, deadline: this.deadline, blackIndex: this.blackIndex,
      seats: this.seats.map(seat => ({ ...seat })), moves: this.match.moves.map(point => point && { ...point }),
      resigned: this.match.result?.cause === 'resign',
    };
  }

  restoreState(value: unknown): void {
    const state = value as ReturnType<GoTable['exportState']> | null;
    if (!state || state.version !== this.stateVersion || !['open', 'playing', 'ended'].includes(state.status)
      || !Array.isArray(state.seats) || state.seats.length < 1 || state.seats.length > 2
      || state.seats[0]?.id !== this.host || new Set(state.seats.map(seat => seat?.id)).size !== state.seats.length
      || state.seats.some(seat => typeof seat?.id !== 'string' || !seat.id || typeof seat.name !== 'string')
      || (state.blackIndex !== 0 && state.blackIndex !== 1)
      || !Array.isArray(state.moves) || state.moves.length > GO_MAX_PLIES || typeof state.resigned !== 'boolean'
      || !Number.isSafeInteger(state.deadline) || (state.status === 'playing' ? state.deadline <= 0 : state.deadline !== 0)
      || (state.status === 'open' ? state.moves.length !== 0 : state.seats.length !== 2)) {
      throw new Error('围棋存档格式错误');
    }
    const match = new GoMatch();
    for (const point of state.moves) {
      if (match.result || (point !== null && !isPoint(point))) throw new Error('围棋存档含非法走法');
      match.play(point);
    }
    if (state.resigned && !match.result) match.result = { winner: opposite(match.turn), cause: 'resign' };
    if ((state.status === 'ended') !== !!match.result || state.resigned !== (match.result?.cause === 'resign')) {
      throw new Error('围棋存档状态与棋谱不一致');
    }
    this.match = match;
    this.seats = state.seats.map(seat => ({ ...seat }));
    this.blackIndex = state.blackIndex;
    this.status = state.status;
    this.deadline = state.deadline;
    this.hint = undefined;
  }
}
