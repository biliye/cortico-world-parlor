import {
  WEREWOLF_MIN_CLIENT, WEREWOLF_SEAT_COUNT, cleanSpeech, dealRoles, factionOf, versionAtLeast,
  type WerewolfSeatCount,
} from '../../protocol/games/werewolf.ts';
import { randomInt } from 'node:crypto';
import type { TableEngine, TableEvent, TableSeat, TableStatus, TableStep } from '../../protocol/table-engine.ts';
import {
  type WSeat, type Phase, type SpeechEntry, type VoteRound, type DeathRecord,
  type InspectionRecord, type NightRecord, type WorkingNight, type Durations, DEFAULT_DURATIONS,
  scaledDurations, SPEECH_LIMIT, type WerewolfTableOptions, WerewolfError,
} from './werewolf-state.ts';
import {
  actNight, nightRefresh, seatIdsByNo, resolveNight, kill, proceedAfterDeaths, afterShoots,
  toNextNight, beginNight, closeNightA,
} from './werewolf-night.ts';
import {
  beginSpeech, beginDaySpeech, closeSpeech, advanceSpeech, speechMsFor, beginVote,
  resolveVote, resolveExile,
} from './werewolf-day.ts';
import {
  wolfChatRemaining, windowIdFor, pendingMoveFor, offlineReminder, view, myDeadline,
  publicDeadline, submittedOf, publicView, phaseLabel, wolfChatPage, wolfChatPreview, tableLog,
  privateText, endedText, publicText,
} from './werewolf-views.ts';
import { exportState, restoreState } from './werewolf-snapshot.ts';

export { type Durations, DEFAULT_DURATIONS, type WerewolfTableOptions, WerewolfError } from './werewolf-state.ts';

class WerewolfTable implements TableEngine {
  readonly game = 'werewolf';
  readonly label = '狼人杀';
  readonly stateVersion = 1;
  status: TableStatus = 'open';
  readonly host: string;

  private readonly rng: () => number;
  readonly durations: Durations;
  requireHuman: boolean;
  seatCount: WerewolfSeatCount;
  readonly seats: WSeat[] = [];
  phase: Phase = { kind: 'reveal', queue: [], index: 0, stage: 'act', deadline: 0, readUntil: 0, windowId: 'w0' };
  day = 0;
  dayStart = 1;
  windowSeq = 0;
  speeches: SpeechEntry[] = [];
  voteRounds: VoteRound[] = [];
  deaths: DeathRecord[] = [];
  pendingLastWords: number[] = [];
  pendingShoots: number[] = [];
  /** 遗言队列说完后的去向：true = 白天放逐后的遗言（接夜晚）；false = 天亮后的遗言（接白天发言）。 */
  lastWordsFromExile = false;
  night: WorkingNight | null = null;
  nightLog: NightRecord[] = [];
  inspections: InspectionRecord[] = [];
  potions = { antidote: 1, poison: 1 };
  potionLog: Array<{ day: number; choice: 'save' | 'poison'; target: number }> = [];
  /** 当前投票窗口的票（座号 → 目标/弃）。 */
  ballots = new Map<number, number | null>();
  result?: { outcome: 'good' | 'wolf' | 'draw'; winners: string[] };
  /** 刚动作过的席位与动作：给「回执附带私视图」用，不进存档。 */
  lastAction?: { seatNo: number; kind: string };

  constructor(options: WerewolfTableOptions) {
    this.host = options.host.id;
    this.requireHuman = options.requireHuman === true;
    this.seatCount = options.seatCount ?? WEREWOLF_SEAT_COUNT;
    this.rng = options.rng ?? ((): number => randomInt(0, 0x7fffffff) / 0x7fffffff);
    this.durations = options.turnMs ? scaledDurations(options.turnMs) : DEFAULT_DURATIONS;
    this.seats.push({
      seatNo: 1,
      id: options.host.id,
      name: options.host.name,
      kind: options.host.kind === 'human' ? 'human' : 'pet',
      ...(options.host.clientVersion ? { clientVersion: options.host.clientVersion } : {}),
      alive: true,
    });
  }

  // —— 契约：席位 ——

  has(seatId: string): boolean {
    return this.seats.some((seat) => seat.id === seatId);
  }

  seatIds(): string[] {
    return this.seats.map((seat) => seat.id);
  }

  seatOf(seatId: string): WSeat | undefined {
    return this.seats.find((seat) => seat.id === seatId);
  }

  seatByNo(seatNo: number): WSeat | undefined {
    return this.seats.find((seat) => seat.seatNo === seatNo);
  }

  aliveSeats(): WSeat[] {
    return this.seats.filter((seat) => seat.alive).sort((left, right) => left.seatNo - right.seatNo);
  }

  allSeatIds(): string[] {
    return this.seats.map((seat) => seat.id);
  }

  labelOf(seatNo: number): string {
    const seat = this.seatByNo(seatNo);
    return seat ? `${seatNo}号 ${seat.name}` : `${seatNo}号`;
  }

  /** 只更新等人桌本席位的能力；缺头不擦掉原记录，已开局不改。 */
  updateClientVersion(seatId: string, version: string): boolean {
    const seat = this.seatOf(seatId);
    if (this.status !== 'open' || !seat || seat.kind !== 'pet' || seat.clientVersion === version) return false;
    seat.clientVersion = version;
    return true;
  }

  startBlockers(): string[] {
    const issues: string[] = [];
    if (this.seats.length !== this.seatCount) {
      issues.push(`狼人杀要正好 ${this.seatCount} 个人，现在 ${this.seats.length} 个`);
    }
    const pets = this.seats.filter((seat) => seat.kind === 'pet');
    if (this.requireHuman && !this.seats.some((seat) => seat.kind === 'human')) {
      issues.push('这张狼人杀桌要求至少一名真人入座');
    }
    if (!pets.length) issues.push('狼人杀要至少一只 Coo 同桌');
    const stale = pets.filter((seat) => !versionAtLeast(seat.clientVersion, WEREWOLF_MIN_CLIENT));
    if (stale.length) {
      issues.push(`这些 Coo 的客厅扩展低于狼人杀最低版本 ${WEREWOLF_MIN_CLIENT}：${stale.map((seat) => `${seat.seatNo}号 ${seat.name}`).join('、')}。请让他们更新到最新版，重启宿主并重新加载会话工具后再开局。`);
    }
    return issues;
  }

  join(seat: TableSeat): TableEvent {
    if (this.status !== 'open') throw new WerewolfError('not_open', '这张桌子已经开始了');
    if (this.has(seat.id)) throw new WerewolfError('seated', '你已经在桌上了');
    if (this.seats.length >= this.seatCount) {
      throw new WerewolfError('full', `狼人杀固定 ${this.seatCount} 席，已经坐满了`);
    }
    const kind = seat.kind === 'human' ? 'human' : 'pet';
    const used = new Set(this.seats.map((entry) => entry.seatNo));
    let seatNo = 1;
    while (used.has(seatNo)) seatNo += 1;
    this.seats.push({
      seatNo,
      id: seat.id,
      name: seat.name,
      kind,
      ...(seat.clientVersion ? { clientVersion: seat.clientVersion } : {}),
      alive: true,
    });
    return {
      type: 'parlor.table.join',
      scope: { kind: 'room' },
      text: `${seat.name} 坐到了狼人杀桌的 ${seatNo} 号位。`,
      data: { game: this.game, seat: seat.id, seatNo },
    };
  }

  /** 未开局时离桌；开局后不能离（宿主先挡，这里兜一层）。 */
  leave(seatId: string): TableEvent {
    if (this.status !== 'open') throw new WerewolfError('not_open', '这张桌子已经开始，不能中途离开');
    const index = this.seats.findIndex((seat) => seat.id === seatId);
    if (index < 0) throw new WerewolfError('not_seated', '你不在桌上');
    if (seatId === this.host) throw new WerewolfError('not_host', '开桌的人要走请把桌子收掉');
    const [seat] = this.seats.splice(index, 1);
    return {
      type: 'parlor.table.left',
      scope: { kind: 'room' },
      text: `${seat.name} 离开了狼人杀桌。`,
      data: { game: this.game, seat: seat.id },
    };
  }

  // —— 契约：开局 ——

  start(by: string, now: number): TableStep {
    if (this.status !== 'open') throw new WerewolfError('not_open', '这张桌子已经开始了');
    if (by !== this.host) throw new WerewolfError('not_host', '只有开桌的人可以开始');
    const blocked = this.startBlockers()[0];
    if (blocked) throw new WerewolfError('not_open', blocked);
    this.status = 'playing';
    const roles = dealRoles(this.rng, this.seatCount);
    this.seats.forEach((seat, index) => { seat.role = roles[index]; });
    this.day = 1;
    this.dayStart = 1 + Math.floor(this.rng() * this.seatCount);
    const names = this.seats.map((seat) => `${seat.seatNo}号 ${seat.name}`).join('、');
    const events: TableEvent[] = [
      {
        type: 'parlor.table.start',
        scope: { kind: 'room' },
        text: `狼人杀开局：${names}。先看身份 ${Math.round(this.durations.revealMs / 1000)} 秒，之后进入第 1 夜。`,
        data: { game: this.game },
      },
    ];
    this.beginReveal(now);
    return { events, views: this.seats.map((seat) => seat.id) };
  }

  private beginReveal(now: number): void {
    this.phase = {
      kind: 'reveal', queue: [], index: 0, stage: 'act',
      deadline: now + this.durations.revealMs, readUntil: 0,
      windowId: this.nextWindowId(),
    };
  }

  nextWindowId(): string {
    this.windowSeq += 1;
    return `w${this.windowSeq}`;
  }

  // —— 契约：动作 ——

  /**
   * 窗口制入口。宿主（window 模式）不做整桌 revision 校验，这里在
   * 「最新已提交快照」上校验 windowId 与动作槽：窗口变了、槽占了的都拒绝。
   */
  act(seatId: string, input: unknown, now: number): TableStep {
    if (this.status !== 'playing') throw new WerewolfError('not_started', '这张桌子没在玩');
    const seat = this.seatOf(seatId);
    if (!seat) throw new WerewolfError('not_seated', '你不在桌上');
    const action = (input ?? {}) as { move?: unknown; windowId?: unknown; text?: unknown; target?: unknown };
    const move = typeof action.move === 'string' ? action.move : '';
    const windowId = typeof action.windowId === 'string' ? action.windowId : '';
    if (!windowId) throw new WerewolfError('bad_action', '缺少 windowId：先看一眼桌面（parlor_game_info {op:"state"}），动作要带上窗口号');
    if (windowId !== this.windowIdFor(seat)) {
      throw new WerewolfError('expired', '这个窗口已经结束了：桌面进入了新阶段，重新看一眼再提交');
    }
    // 设计稿 §4：服务端 now >= deadline 即超时，恰好到点不接受——不靠「tick 是否已执行」，
    // 免得截止后、下一秒 tick 前挤进来的动作偷偷改变结算结果。超时的默认动作由 tick 统一做。
    if (this.phase.deadline > 0 && now >= this.phase.deadline) {
      throw new WerewolfError('expired', '这个窗口的截止时刻已过：这次提交不算，服务器按超时处理');
    }
    switch (this.phase.kind) {
      case 'reveal':
        throw new WerewolfError('bad_action', '现在是看身份阶段，不用做任何操作');
      case 'night':
        return this.actNight(seat, move, action, now);
      case 'speech':
        return this.actSpeech(seat, move, action, now);
      case 'vote':
        return this.actVote(seat, move, action, now);
      case 'shoot':
        return this.actShoot(seat, move, action, now);
      default:
        throw new WerewolfError('bad_action', '这局已经结束了');
    }
  }

  requireWindowNotDone(seat: WSeat, done: boolean): void {
    if (done) throw new WerewolfError('bad_action', '这个窗口里你的动作已经交过了，等下一次叫你');
    if (!seat.alive) throw new WerewolfError('not_turn', '你已经出局，不能行动');
  }

  parseTarget(target: unknown): number | undefined {
    if (target === undefined || target === null) return undefined;
    const value = Number(target);
    if (!Number.isSafeInteger(value)) throw new WerewolfError('bad_action', `目标要用座号（1～${this.seatCount} 的整数）`);
    return value;
  }

  requireAliveOther(target: number | undefined, actor: WSeat, what: string): number {
    if (target === undefined) throw new WerewolfError('bad_action', `${what}要给一个座号`);
    const victim = this.seatByNo(target);
    if (!victim) throw new WerewolfError('bad_action', `没有 ${target} 号这个座位`);
    if (!victim.alive) throw new WerewolfError('bad_action', `${this.labelOf(target)} 已经出局了`);
    if (victim.seatNo === actor.seatNo) throw new WerewolfError('bad_action', `${what}不能选自己`);
    return target;
  }

  // werewolf-night
  private actNight = actNight;

  private actSpeech(seat: WSeat, move: string, action: { text?: unknown }, now: number): TableStep {
    const phase = this.phase;
    if (phase.stage !== 'speak') throw new WerewolfError('bad_action', '现在是阅读时间，等下一位发言');
    const current = phase.queue[phase.index];
    if (current !== seat.seatNo) {
      throw new WerewolfError('not_turn', `现在轮到 ${this.labelOf(current)} 发言，还没轮到你`);
    }
    const kindLabel = phase.speechKind === 'lastwords' ? '遗言' : phase.speechKind === 'pk' ? 'PK 发言' : '发言';
    if (move === 'pass_speech') {
      return this.closeSpeech(now, { seatNo: seat.seatNo, text: '', passed: true });
    }
    if (move !== 'speak') throw new WerewolfError('bad_action', `发言机会只能用 speak（说一句）或 pass_speech（过麦）；每次 ${kindLabel}只有一条`);
    let text: string;
    try {
      text = cleanSpeech(action.text, SPEECH_LIMIT);
    } catch (error) {
      // 非法正文不消耗机会：转成 bad_action 报给客户端，窗口原样保留。
      throw new WerewolfError('bad_action', (error as Error).message);
    }
    return this.closeSpeech(now, { seatNo: seat.seatNo, text, passed: false });
  }

  private actVote(seat: WSeat, move: string, action: { target?: unknown }, now: number): TableStep {
    if (move !== 'vote') throw new WerewolfError('bad_action', '投票窗口只能用 move: vote');
    if (!seat.alive) throw new WerewolfError('not_turn', '你已经出局，不能投票');
    // 平票复投只有非 PK 的存活者能投；PK 席位连弃票都不交。
    if (this.phase.voteVariant === 'pk' && this.phase.queue.includes(seat.seatNo)) {
      throw new WerewolfError('not_turn', '你在 PK 名单里，这一轮复投不参与投票');
    }
    if (this.ballots.has(seat.seatNo)) throw new WerewolfError('bad_action', '你已经投过了；提交后不能改');
    const target = this.parseTarget(action.target);
    if (target !== undefined) {
      const victim = this.seatByNo(target);
      if (!victim || !victim.alive) throw new WerewolfError('bad_action', '只能投给还存活的玩家');
      if (victim.seatNo === seat.seatNo) throw new WerewolfError('bad_action', '不能投自己');
      if (this.phase.voteVariant === 'pk' && !this.phase.queue.includes(target)) {
        throw new WerewolfError('bad_action', '平票复投只能投给进入 PK 的席位，或弃票');
      }
    }
    this.ballots.set(seat.seatNo, target ?? null);
    this.lastAction = { seatNo: seat.seatNo, kind: move };
    return { events: [], views: [], refreshViews: [seat.id] };
  }

  private actShoot(seat: WSeat, move: string, action: { target?: unknown }, now: number): TableStep {
    if (move !== 'shoot') throw new WerewolfError('bad_action', '这个窗口只能用 move: shoot 开枪或放弃');
    if (this.phase.queue[0] !== seat.seatNo) throw new WerewolfError('not_turn', '现在不是你的开枪窗口');
    const target = this.parseTarget(action.target);
    if (target === undefined) {
      // 放弃开枪。
      return this.resolveShoot(now, null, {
        type: 'parlor.table.werewolf.shot',
        scope: { kind: 'room' },
        text: `${this.labelOf(seat.seatNo)}（猎人）放弃了开枪。`,
        data: { game: this.game, hunter: seat.seatNo, gaveUp: true },
      });
    }
    this.requireAliveOther(target, seat, '开枪');
    return this.resolveShoot(now, target, {
      type: 'parlor.table.werewolf.shot',
      scope: { kind: 'room' },
      text: `${this.labelOf(seat.seatNo)}（猎人）开枪带走了 ${this.labelOf(target)}！`,
      data: { game: this.game, hunter: seat.seatNo, target },
    });
  }

  // werewolf-night
  nightRefresh = nightRefresh;
  seatIdsByNo = seatIdsByNo;
  private resolveNight = resolveNight;
  kill = kill;
  proceedAfterDeaths = proceedAfterDeaths;
  afterShoots = afterShoots;

  // werewolf-day
  beginSpeech = beginSpeech;
  beginDaySpeech = beginDaySpeech;
  private closeSpeech = closeSpeech;
  private advanceSpeech = advanceSpeech;
  speechMsFor = speechMsFor;
  beginVote = beginVote;
  private resolveVote = resolveVote;
  resolveExile = resolveExile;

  // werewolf-night
  toNextNight = toNextNight;
  beginNight = beginNight;

  // —— 猎人开枪 ——

  private resolveShoot(now: number, target: number | null, event: TableEvent): TableStep {
    const events: TableEvent[] = [event];
    if (target !== null) {
      this.kill(target, this.day, 'day', 'shot');
      // 首夜被枪带走的也有遗言（首夜出局者包括首夜猎人带走者）。
      if (this.day === 1) this.pendingLastWords.push(target);
      const victim = this.seatByNo(target)!;
      if (victim.role === 'hunter' && !victim.shotUsed) this.pendingShoots.push(target);
    }
    this.pendingShoots.shift();
    if (this.pendingShoots.length > 0) {
      const next = this.pendingShoots[0];
      const nextHunter = this.seatByNo(next)!;
      nextHunter.shotUsed = true;
      events.push({
        type: 'parlor.table.werewolf.hunter',
        scope: { kind: 'room' },
        text: `${this.labelOf(next)} 亮出了猎人身份！`,
        data: { game: this.game, hunter: next },
      });
      this.phase = {
        kind: 'shoot', queue: [next], index: 0, stage: 'act',
        deadline: now + this.durations.shootMs, readUntil: 0,
        windowId: this.nextWindowId(),
      };
      return { events, views: this.seatIdsByNo([next]), refreshViews: this.allSeatIds() };
    }
    return this.afterShoots(now, events);
  }

  // —— 终局 ——

  reveal(now: number, events: TableEvent[], outcome: 'good' | 'wolf' | 'draw'): TableStep {
    const winners = outcome === 'draw'
      ? []
      : this.seats.filter((seat) => factionOf(seat.role!) === (outcome === 'wolf' ? 'wolf' : 'good')).map((seat) => seat.id);
    this.result = { outcome, winners };
    this.status = 'ended';
    this.lastWordsFromExile = false;
    this.phase = { kind: 'ended', queue: [], index: 0, stage: 'act', deadline: 0, readUntil: 0, windowId: this.nextWindowId() };
    const verdict = outcome === 'good'
      ? '好人阵营胜利：狼人全部出局！'
      : outcome === 'wolf'
        ? '狼人阵营胜利：屠边达成（村民全出局，或神职全出局）。'
        : '平局：十二个白天过去仍不分胜负，或者全员同时出局。';
    events.push({
      type: 'parlor.table.end',
      scope: { kind: 'room' },
      text: `狼人杀终局。${verdict}`,
      ...(outcome === 'good' && this.seats.every((seat) => seat.role !== 'wolf' || seat.deathCause === 'wolf')
        ? { ratingExcluded: true } : {}),
      data: {
        game: this.game,
        outcome,
        winners,
        tie: outcome === 'draw',
        roles: this.seats.map((seat) => ({ seatNo: seat.seatNo, name: seat.name, role: seat.role, alive: seat.alive })),
      },
    });
    const seatResults = this.seats.map(seat => ({
      seatId: seat.id,
      rank: outcome === 'draw' || winners.includes(seat.id) ? 1 : winners.length + 1,
      team: factionOf(seat.role!),
    }));
    return { events, views: this.allSeatIds(), refreshViews: [], ended: true, seatResults };
  }

  // —— 契约：时钟 ——

  tick(now: number): TableStep | null {
    if (this.status !== 'playing') return null;
    const phase = this.phase;
    switch (phase.kind) {
      case 'reveal':
        if (now < phase.deadline) return null;
        return this.beginNight(now, [], 1);
      case 'night':
        if (now >= phase.deadline) return phase.half === 'a' ? this.closeNightA(now) : this.resolveNight(now);
        if (phase.half !== 'a' || phase.wolfChatUntil === undefined || phase.wolfVoteWindowId) return null;
        if (now >= phase.wolfChatUntil) {
          phase.wolfVoteWindowId = this.nextWindowId();
          return this.nightRefresh(this.aliveSeats().filter(seat => seat.role === 'wolf').map(seat => seat.seatNo), []);
        }
        const due: number[] = [];
        for (const [seatNo, at] of this.night!.wolfChatReminders) {
          if (at !== null && now >= at) {
            this.night!.wolfChatReminders.set(seatNo, null);
            due.push(seatNo);
          }
        }
        return due.length ? this.nightRefresh(due, []) : null;
      case 'speech':
        if (phase.stage === 'speak') {
          if (now < phase.deadline) return null;
          const seatNo = phase.queue[phase.index];
          return this.closeSpeech(now, { seatNo, text: '', passed: true });
        }
        if (now < phase.readUntil) return null;
        return this.advanceSpeech(now);
      case 'vote':
        if (now < phase.deadline) return null;
        return this.resolveVote(now);
      case 'shoot': {
        if (now < phase.deadline) return null;
        return this.resolveShoot(now, null, {
          type: 'parlor.table.werewolf.shot',
          scope: { kind: 'room' },
          text: `${this.labelOf(phase.queue[0])}（猎人）超时，放弃开枪。`,
          data: { game: this.game, hunter: phase.queue[0], gaveUp: true, timeout: true },
        });
      }
      default:
        return null;
    }
  }

  /**
   * 引擎自己知道的下一个「真的会推进」的时刻。夜晚分 A/B 两段：公开截止是天亮
   * （B 段结束），但 A 段结束时就要锁刀口——所以这里给的是阶段内部的截止，
   * 不是 `publicDeadline()`。发言段还有「读完三秒进入下一位」的 readUntil。
   */
  nextWakeAt(): number | undefined {
    if (this.status !== 'playing') return undefined;
    const phase = this.phase;
    switch (phase.kind) {
      case 'reveal':
      case 'vote':
      case 'shoot':
        return phase.deadline;
      case 'night': {
        if (phase.half !== 'a' || phase.wolfChatUntil === undefined || phase.wolfVoteWindowId) return phase.deadline;
        let wakeAt = phase.wolfChatUntil;
        for (const at of this.night!.wolfChatReminders.values()) {
          if (at !== null) wakeAt = Math.min(wakeAt, at);
        }
        return wakeAt;
      }
      case 'speech':
        return phase.stage === 'speak' ? phase.deadline : phase.readUntil;
      default:
        return undefined;
    }
  }

  // werewolf-night
  private closeNightA = closeNightA;

  /** 每秒由宿主调用；窗口制下没有单一 turn，托管席位只在顺序发言/开枪时立刻代走。 */
  autoPlay(seatId: string, now: number): TableStep | null {
    if (this.status !== 'playing') return null;
    const seat = this.seatOf(seatId);
    if (!seat) return null;
    const phase = this.phase;
    if (phase.kind === 'speech' && phase.stage === 'speak' && phase.queue[phase.index] === seat.seatNo) {
      return this.closeSpeech(now, { seatNo: seat.seatNo, text: '', passed: true });
    }
    if (phase.kind === 'shoot' && phase.queue[0] === seat.seatNo) {
      return this.resolveShoot(now, null, {
        type: 'parlor.table.werewolf.shot',
        scope: { kind: 'room' },
        text: `${this.labelOf(seat.seatNo)}（猎人）被托管，放弃开枪。`,
        data: { game: this.game, hunter: seat.seatNo, gaveUp: true, auto: true },
      });
    }
    return null;
  }

  /**
   * 短停机续局：所有截止平移停机时长；当前窗口剩余不足 minHumanMs 时给足。
   * 连续重启只按本次停机平移，不叠加。
   */
  rearm(now: number, downtimeMs: number, minHumanMs: number): void {
    if (this.status !== 'playing') return;
    const shift = (at: number): number => {
      const remaining = at - (now - downtimeMs);
      return now + Math.max(remaining, minHumanMs);
    };
    this.phase.deadline = shift(this.phase.deadline);
    const chatUntil = this.phase.wolfChatUntil;
    if (this.phase.half === 'a' && chatUntil !== undefined && !this.phase.wolfVoteWindowId) {
      this.phase.wolfChatUntil = shift(chatUntil);
      this.phase.deadline = this.phase.wolfChatUntil + this.durations.wolfVoteMs;
      for (const [seatNo, at] of this.night!.wolfChatReminders) {
        if (at !== null) this.night!.wolfChatReminders.set(seatNo, at + downtimeMs);
      }
    }
    if (this.phase.readUntil > 0) this.phase.readUntil = shift(this.phase.readUntil);
  }

  /** 狼人杀进行中锁普通桌聊：发言走游戏动作，封住不限次数的旁路。 */
  chatLocked(): boolean {
    return this.status === 'playing';
  }

  // werewolf-views
  wolfChatRemaining = wolfChatRemaining;
  windowIdFor = windowIdFor;
  pendingMoveFor = pendingMoveFor;
  offlineReminder: OmitThisParameter<typeof offlineReminder> = offlineReminder;
  view: OmitThisParameter<typeof view> = view;
  myDeadline = myDeadline;
  publicDeadline = publicDeadline;
  submittedOf = submittedOf;
  public: OmitThisParameter<typeof publicView> = publicView;
  phaseLabel = phaseLabel;
  wolfChatPage = wolfChatPage;
  wolfChatPreview = wolfChatPreview;
  tableLog: OmitThisParameter<typeof tableLog> = tableLog;
  privateText: OmitThisParameter<typeof privateText> = privateText;
  endedText = endedText;
  publicText: OmitThisParameter<typeof publicText> = publicText;

  // werewolf-snapshot
  exportState: OmitThisParameter<typeof exportState> = exportState;
  restoreState: OmitThisParameter<typeof restoreState> = restoreState;
}

/** 模块间共用同一个实例，调用方只看原有公开接口。 */
export type WerewolfTableContext = WerewolfTable;
type PublicWerewolfTable = Pick<WerewolfTable,
  'game' | 'label' | 'stateVersion' | 'status' | 'host' | 'has' | 'seatIds' |
  'updateClientVersion' | 'join' | 'leave' | 'start' | 'act' | 'tick' | 'nextWakeAt' |
  'autoPlay' | 'rearm' | 'chatLocked' | 'offlineReminder' | 'view' | 'public' |
  'tableLog' | 'privateText' | 'publicText' | 'exportState' | 'restoreState'
>;
const PublicWerewolfTable: new (options: WerewolfTableOptions) => PublicWerewolfTable = WerewolfTable;
export { PublicWerewolfTable as WerewolfTable };
