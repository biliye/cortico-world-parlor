import type { TableEvent, TableStep } from '../../protocol/table-engine.ts';
import { tallyVotes } from '../../protocol/games/werewolf.ts';
import type { Phase, VoteRound } from './werewolf-state.ts';
import type { WerewolfTableContext } from './werewolf-table.ts';

export function beginSpeech(this: WerewolfTableContext, now: number, events: TableEvent[], kind: 'day' | 'pk' | 'lastwords', queue: number[]): TableStep {
  const phase: Phase = {
    kind: 'speech', speechKind: kind, queue, index: 0, stage: 'speak',
    deadline: now + this.speechMsFor(queue[0]), readUntil: 0,
    windowId: this.nextWindowId(),
  };
  this.phase = phase;
  const label = kind === 'lastwords' ? '遗言' : kind === 'pk' ? 'PK 发言' : '发言';
  events.push({
    type: 'parlor.table.werewolf.speech_open',
    scope: { kind: 'room' },
    text: `轮到 ${this.labelOf(queue[0])} ${label}。`,
    data: { game: this.game, day: this.day, kind, seatNo: queue[0] },
  });
  return { events, views: this.seatIdsByNo([queue[0]]), refreshViews: this.allSeatIds() };
}

export function beginDaySpeech(this: WerewolfTableContext, now: number, events: TableEvent[]): TableStep {
  // 每天起点向后一位，跳过已出局。
  const start = ((this.dayStart - 1 + (this.day - 1)) % this.seatCount) + 1;
  const queue: number[] = [];
  for (let offset = 0; offset < this.seatCount; offset++) {
    const seatNo = ((start - 1 + offset) % this.seatCount) + 1;
    const seat = this.seatByNo(seatNo)!;
    if (seat.alive) queue.push(seatNo);
  }
  this.pendingLastWords = [];
  if (queue.length === 0) return this.beginVote(now, events, 'day', []);
  return this.beginSpeech(now, events, 'day', queue);
}

/** 发言提交/过麦共用：写公开事件，进入阅读期。 */
export function closeSpeech(this: WerewolfTableContext, now: number, entry: { seatNo: number; text: string; passed: boolean }): TableStep {
  const phase = this.phase;
  const kind = phase.speechKind!;
  this.speeches.push({ day: this.day, kind, seatNo: entry.seatNo, text: entry.text, passed: entry.passed });
  const who = this.labelOf(entry.seatNo);
  const label = kind === 'lastwords' ? '遗言' : kind === 'pk' ? 'PK 发言' : '发言';
  const body = entry.passed ? `${who} 过麦，没有发言。` : `【第${this.day}天·${label}】${who}：${entry.text}`;
  const event: TableEvent = {
    type: 'parlor.table.werewolf.speech',
    scope: { kind: 'room' },
    text: body,
    data: { game: this.game, day: this.day, kind, seatNo: entry.seatNo, text: entry.text, passed: entry.passed,
      actorSeatId: this.seatByNo(entry.seatNo)!.id, actorName: this.seatByNo(entry.seatNo)!.name },
  };
  this.lastAction = { seatNo: entry.seatNo, kind: entry.passed ? 'pass_speech' : 'speak' };
  phase.stage = 'read';
  phase.readUntil = now + this.durations.readMs;
  return { events: [event], views: [], refreshViews: this.allSeatIds() };
}

/** 阅读期结束：下一位发言，或进入投票。 */
export function advanceSpeech(this: WerewolfTableContext, now: number): TableStep | null {
  const phase = this.phase;
  const events: TableEvent[] = [];
  phase.index += 1;
  if (phase.index < phase.queue.length) {
    const next = phase.queue[phase.index];
    phase.stage = 'speak';
    phase.deadline = now + this.speechMsFor(next);
    phase.windowId = this.nextWindowId();
    const label = phase.speechKind === 'lastwords' ? '遗言' : phase.speechKind === 'pk' ? 'PK 发言' : '发言';
    events.push({
      type: 'parlor.table.werewolf.speech_open',
      scope: { kind: 'room' },
      text: `轮到 ${this.labelOf(next)} ${label}。`,
      data: { game: this.game, day: this.day, kind: phase.speechKind, seatNo: next },
    });
    return { events, views: this.seatIdsByNo([next]), refreshViews: this.allSeatIds() };
  }
  if (phase.speechKind === 'day') return this.beginVote(now, events, 'day', []);
  if (phase.speechKind === 'pk') return this.beginVote(now, events, 'pk', phase.queue);
  // 遗言说完：白天放逐后的遗言接下一夜（设计稿流程「放逐→遗言→入夜」）；
  // 天亮后的首夜遗言接白天正常发言。不区分的话放逐后会在同一天原地再打一整轮。
  if (this.lastWordsFromExile) {
    this.lastWordsFromExile = false;
    return this.toNextNight(now, events);
  }
  return this.beginDaySpeech(now, events);
}

export function speechMsFor(this: WerewolfTableContext, seatNo: number): number {
  const seat = this.seatByNo(seatNo);
  return seat?.kind === 'human' ? this.durations.humanSpeechMs : this.durations.cooSpeechMs;
}

// —— 投票 ——

export function beginVote(this: WerewolfTableContext, now: number, events: TableEvent[], variant: 'day' | 'pk', pkSeats: number[]): TableStep {
  this.ballots.clear();
  this.phase = {
    kind: 'vote', voteVariant: variant, queue: [...pkSeats], index: 0, stage: 'act',
    deadline: now + this.durations.voteMs, readUntil: 0,
    windowId: this.nextWindowId(),
  };
  const voters = variant === 'day'
    ? this.aliveSeats().map((seat) => seat.seatNo)
    : this.aliveSeats().filter((seat) => !pkSeats.includes(seat.seatNo)).map((seat) => seat.seatNo);
  events.push({
    type: 'parlor.table.werewolf.vote_open',
    scope: { kind: 'room' },
    text: variant === 'day'
      ? `第${this.day}天投票开始，${Math.round(this.durations.voteMs / 1000)} 秒后统一揭晓。`
      : `平票复投开始（只有非 PK 的存活者能投），${Math.round(this.durations.voteMs / 1000)} 秒后统一揭晓。`,
    data: { game: this.game, day: this.day, variant },
  });
  return { events, views: this.seatIdsByNo(voters), refreshViews: this.allSeatIds() };
}

/** 到点统一揭晓：放逐 / 平票 PK / 无人放逐。 */
export function resolveVote(this: WerewolfTableContext, now: number): TableStep {
  const variant = this.phase.voteVariant!;
  const entries = this.aliveSeats()
    .filter((seat) => variant === 'day' || !this.phase.queue.includes(seat.seatNo))
    .map((seat) => ({
      seatNo: seat.seatNo,
      target: this.ballots.get(seat.seatNo) ?? null,
      timeout: !this.ballots.has(seat.seatNo),
    }));
  this.ballots.clear();
  const allowed = variant === 'day'
    ? new Set(this.aliveSeats().map((seat) => seat.seatNo))
    : new Set(this.phase.queue);
  const tally = tallyVotes(new Map(entries.map((entry) => [entry.seatNo, entry.target])), allowed);
  const round: VoteRound = { day: this.day, variant, entries };
  const events: TableEvent[] = [];
  const detail = entries
    .map((entry) => `${entry.seatNo}号→${entry.target === null ? (entry.timeout ? '（超时弃票）' : '弃票') : `${entry.target}号`}`)
    .join('，');
  if (tally.exiled !== undefined) {
    round.exiled = tally.exiled;
    events.push({
      type: 'parlor.table.werewolf.vote',
      scope: { kind: 'room' },
      text: `第${this.day}天${variant === 'pk' ? '复投' : '投票'}结果：${detail}。${this.labelOf(tally.exiled)} 被放逐出局。`,
      data: { game: this.game, day: this.day, variant, entries, exiled: tally.exiled },
    });
    this.voteRounds.push(round);
    return this.resolveExile(now, events, tally.exiled);
  }
  if (tally.tie.length > 0) {
    round.tie = [...tally.tie];
    this.voteRounds.push(round);
    events.push({
      type: 'parlor.table.werewolf.vote',
      scope: { kind: 'room' },
      text: `第${this.day}天${variant === 'pk' ? '复投' : '投票'}结果：${detail}。最高票平票，${tally.tie.map((seatNo) => this.labelOf(seatNo)).join('、')} 进入 PK。`,
      data: { game: this.game, day: this.day, variant, entries, tie: tally.tie },
    });
    if (variant === 'pk') {
      // 复投再平：当天无人放逐。
      events.push({
        type: 'parlor.table.werewolf.vote',
        scope: { kind: 'room' },
        text: '复投仍然平票，今天没人被放逐。',
        data: { game: this.game, day: this.day, variant, nobody: true },
      });
      return this.toNextNight(now, events);
    }
    return this.beginSpeech(now, events, 'pk', [...tally.tie]);
  }
  this.voteRounds.push(round);
  events.push({
    type: 'parlor.table.werewolf.vote',
    scope: { kind: 'room' },
    text: `第${this.day}天${variant === 'pk' ? '复投' : '投票'}结果：${detail || '没有有效票'}。今天没人被放逐。`,
    data: { game: this.game, day: this.day, variant, entries, nobody: true },
  });
  return this.toNextNight(now, events);
}

/** 放逐结算：登记死亡 → 猎人 → 判胜负 → 遗言 → 入夜。 */
export function resolveExile(this: WerewolfTableContext, now: number, events: TableEvent[], seatNo: number): TableStep {
  this.kill(seatNo, this.day, 'day', 'vote');
  this.pendingLastWords.push(seatNo);
  // 这批遗言是白天放逐带来的：说完接下一夜，而不是原地再开一轮白天发言。
  this.lastWordsFromExile = true;
  const seat = this.seatByNo(seatNo)!;
  if (seat.role === 'hunter' && !seat.shotUsed) {
    this.pendingShoots.push(seatNo);
  }
  return this.proceedAfterDeaths(now, events);
}
