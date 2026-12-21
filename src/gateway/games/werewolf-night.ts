import type { TableEvent, TableStep } from '../../protocol/table-engine.ts';
import { WEREWOLF_MAX_DAYS, cleanSpeech, judgeOutcome, tallyVotes } from '../../protocol/games/werewolf.ts';
import { type WSeat, type DeathRecord, WOLF_CHAT_LIMIT, WerewolfError } from './werewolf-state.ts';
import type { WerewolfTableContext } from './werewolf-table.ts';

export function actNight(this: WerewolfTableContext, seat: WSeat, move: string, action: { text?: unknown; target?: unknown }, now: number): TableStep {
  const half = this.phase.half ?? 'a';
  if (half === 'a') {
    const role = seat.role;
    if (move === 'wolf_chat' || move === 'wolf_kill') {
      if (role !== 'wolf') throw new WerewolfError('not_turn', '这个动作只有狼人能做');
      const night = this.night!;
      const chatUntil = this.phase.wolfChatUntil;
      if (chatUntil !== undefined) {
        if (move === 'wolf_chat' && now >= chatUntil) throw new WerewolfError('expired', '狼队聊天已结束');
        if (move === 'wolf_kill' && !this.phase.wolfVoteWindowId) throw new WerewolfError('not_turn', '狼队聊天结束后才能交刀票');
      }
      this.requireWindowNotDone(seat, move === 'wolf_chat'
        ? chatUntil === undefined && this.wolfChatRemaining(seat) <= 0
        : night.killVotes.has(seat.seatNo));
      const previousMove = this.pendingMoveFor(seat);
      if (move === 'wolf_chat') {
        let text: string;
        try {
          text = cleanSpeech(action.text, WOLF_CHAT_LIMIT);
        } catch (error) {
          throw new WerewolfError('bad_action', (error as Error).message);
        }
        if (chatUntil !== undefined) {
          const lastAt = night.wolfChatLastAt.get(seat.seatNo);
          if (lastAt !== undefined && now - lastAt < this.durations.wolfChatGapMs) {
            throw new WerewolfError('rate_limited', '这条狼聊未发送。请等一秒后重发');
          }
          night.wolfChatLastAt.set(seat.seatNo, now);
          const due = now + Math.min(5_000, Math.max(1, Math.floor(this.durations.wolfChatMs / 6)));
          if (due < chatUntil) {
            for (const mate of this.aliveSeats()) {
              if (mate !== seat && mate.role === 'wolf' && mate.kind === 'pet' && !night.wolfChatReminders.has(mate.seatNo)) {
                night.wolfChatReminders.set(mate.seatNo, due);
              }
            }
          }
        }
        night.wolfChats.push({ seatNo: seat.seatNo, text });
      } else {
        const target = this.parseTarget(action.target);
        if (target !== undefined && !this.seatByNo(target)?.alive) {
          throw new WerewolfError('bad_action', '刀票只能投给还存活的玩家');
        }
        night.killVotes.set(seat.seatNo, target ?? null);
      }
      this.lastAction = { seatNo: seat.seatNo, kind: move };
      // 兼容旧夜晚：同一窗口里首条私聊后仍欠刀票时提示一次。
      const decision = previousMove === 'wolf_chat' && this.pendingMoveFor(seat) === 'wolf_kill';
      const refresh = this.aliveSeats().filter((entry) => entry.role === 'wolf' && (!decision || entry !== seat));
      return this.nightRefresh(decision ? [seat.seatNo] : [], refresh.map((entry) => entry.seatNo));
    }
    if (move === 'guard') {
      if (role !== 'guard') throw new WerewolfError('not_turn', '这个动作只有守卫能做');
      this.requireWindowNotDone(seat, this.night!.guarded !== undefined);
      const target = this.parseTarget(action.target);
      if (target !== undefined) {
        if (!this.seatByNo(target)?.alive) throw new WerewolfError('bad_action', '只能守护还存活的玩家');
        if (target === this.nightLog.at(-1)?.guarded) {
          throw new WerewolfError('bad_action', '不能连续两晚守护同一人');
        }
      }
      this.night!.guarded = target ?? null;
      this.lastAction = { seatNo: seat.seatNo, kind: move };
      return this.nightRefresh([seat.seatNo], []);
    }
    if (move === 'inspect') {
      if (role !== 'seer') throw new WerewolfError('not_turn', '这个动作只有预言家能做');
      this.requireWindowNotDone(seat, this.night!.inspectDone);
      const target = this.parseTarget(action.target);
      if (target === undefined) {
        // 显式不查验：也算交过这个夜晚的槽。
        this.night!.inspectDone = true;
        this.lastAction = { seatNo: seat.seatNo, kind: move };
        return this.nightRefresh([seat.seatNo], []);
      }
      this.requireAliveOther(target, seat, '查验');
      const victim = this.seatByNo(target)!;
      const result: 'wolf' | 'good' = victim.role === 'wolf' ? 'wolf' : 'good';
      this.night!.inspect = { target, result };
      this.night!.inspectDone = true;
      this.inspections.push({ day: this.day, target, result });
      this.lastAction = { seatNo: seat.seatNo, kind: move };
      return this.nightRefresh([seat.seatNo], []);
    }
    throw new WerewolfError('bad_action', '夜晚阶段能做的动作：狼人 wolf_chat / wolf_kill，预言家 inspect，守卫 guard');
  }
  // —— B 段：女巫 ——
  if (move !== 'witch') throw new WerewolfError('bad_action', '这个阶段只有女巫能用药（move: witch）');
  if (seat.role !== 'witch') throw new WerewolfError('not_turn', '这个动作只有女巫能做');
  this.requireWindowNotDone(seat, this.night!.witchDone);
  const choice = typeof (action as { choice?: unknown }).choice === 'string' ? (action as { choice: string }).choice : '';
  if (choice !== 'none' && choice !== 'save' && choice !== 'poison') {
    throw new WerewolfError('bad_action', 'choice 只能是 none / save / poison');
  }
  if (choice === 'save') {
    if (this.potions.antidote <= 0) throw new WerewolfError('bad_action', '解药已经用掉了');
    if (this.night!.kill === null) throw new WerewolfError('bad_action', '今夜没有刀口，救不了人');
    if (this.day !== 1 && this.night!.kill === seat.seatNo) {
      throw new WerewolfError('bad_action', '自救只有第一夜可以，之后不能自救');
    }
    this.potions.antidote -= 1;
    this.night!.saved = true;
    this.potionLog.push({ day: this.day, choice: 'save', target: this.night!.kill });
  } else if (choice === 'poison') {
    if (this.potions.poison <= 0) throw new WerewolfError('bad_action', '毒药已经用掉了');
    const target = this.requireAliveOther(this.parseTarget(action.target), seat, '毒药');
    this.potions.poison -= 1;
    this.night!.poison = target;
    this.potionLog.push({ day: this.day, choice: 'poison', target });
  }
  this.night!.witchDone = true;
  this.lastAction = { seatNo: seat.seatNo, kind: move };
  return this.nightRefresh([seat.seatNo], []);
}

// —— 夜间与天亮 ——

export function nightRefresh(this: WerewolfTableContext, views: number[], refresh: number[]): TableStep {
  return { events: [], views: this.seatIdsByNo(views), refreshViews: this.seatIdsByNo(refresh) };
}

export function seatIdsByNo(this: WerewolfTableContext, seatNos: number[]): string[] {
  return seatNos
    .map((seatNo) => this.seatByNo(seatNo))
    .filter((seat): seat is WSeat => !!seat)
    .map((seat) => seat.id);
}

/**
 * 天亮：结算死亡（刀/毒/刀毒同中）、亮死亡名单、排猎人开枪。
 * 一批死亡与可触发的开枪全部处理完，才判胜负、排遗言与白天。
 */
export function resolveNight(this: WerewolfTableContext, now: number): TableStep {
  const night = this.night!;
  const events: TableEvent[] = [];
  // 单独守护或救治能挡住狼刀，同时生效则仍然中刀。
  const protectedByGuard = night.kill !== null && night.guarded === night.kill;
  const wolfKilled = night.kill !== null && night.saved === protectedByGuard;
  const causeOf = (seatNo: number): DeathRecord['cause'] => {
    const killed = night.kill === seatNo && wolfKilled;
    const poisoned = night.poison === seatNo;
    if (killed && poisoned) return 'wolf_poison';
    if (killed) return 'wolf';
    return 'poison';
  };
  const dead: number[] = [];
  if (night.kill !== null && wolfKilled) dead.push(night.kill);
  if (night.poison !== undefined && !dead.includes(night.poison)) dead.push(night.poison);
  // 刀毒同中时只有一个死条目，cause 合并成 wolf_poison（见 causeOf）。
  for (const seatNo of dead) {
    this.kill(seatNo, this.day, 'night', causeOf(seatNo));
    // 遗言资格：首夜出局（含首夜被枪带走的，后面开枪时再补）各有一次。
    if (this.day === 1) this.pendingLastWords.push(seatNo);
  }
  this.nightLog.push({
    day: night.day,
    kill: night.kill,
    saved: night.saved,
    ...(night.guarded !== undefined ? { guarded: night.guarded } : {}),
    ...(night.poison !== undefined ? { poison: night.poison } : {}),
    wolfChats: night.wolfChats.map((entry) => ({ ...entry })),
    killVotes: [...night.killVotes.entries()],
    inspections: night.inspect ? [{ ...night.inspect }] : [],
    deaths: dead.map((seatNo) => ({ seatNo, cause: causeOf(seatNo) })),
  });
  if (dead.length > 0) {
    const list = dead.sort((left, right) => left - right).map((seatNo) => this.labelOf(seatNo)).join('、');
    events.push({
      type: 'parlor.table.werewolf.dawn',
      scope: { kind: 'room' },
      text: `天亮了。昨夜 ${list} 出局。`,
      data: { game: this.game, day: this.day, deaths: dead.sort((left, right) => left - right) },
    });
  } else {
    events.push({
      type: 'parlor.table.werewolf.dawn',
      scope: { kind: 'room' },
      text: '天亮了，昨夜是平安夜。',
      data: { game: this.game, day: this.day, deaths: [] },
    });
  }
  this.night = null;
  // 猎人触发：夜里被刀（非中毒）的猎人。
  for (const seatNo of dead) {
    const seat = this.seatByNo(seatNo)!;
    if (seat.role === 'hunter' && seat.deathCause !== 'poison' && seat.deathCause !== 'wolf_poison' && !seat.shotUsed) {
      this.pendingShoots.push(seatNo);
    }
  }
  return this.proceedAfterDeaths(now, events);
}

/** 击杀登记：出局、记因；白天放逐/枪杀在此一并处理。 */
export function kill(this: WerewolfTableContext, seatNo: number, day: number, phase: 'night' | 'day', cause: DeathRecord['cause']): void {
  const seat = this.seatByNo(seatNo)!;
  seat.alive = false;
  seat.deathDay = day;
  seat.deathPhase = phase;
  seat.deathCause = cause;
  this.deaths.push({ seatNo, day, phase, cause });
}

/**
 * 一批死亡后的推进：猎人窗口 → 判胜负 → 遗言 → 白天/入夜。
 * 事件由调用方累积进来。
 */
export function proceedAfterDeaths(this: WerewolfTableContext, now: number, events: TableEvent[]): TableStep {
  if (this.pendingShoots.length > 0) {
    const hunterNo = this.pendingShoots[0];
    const hunter = this.seatByNo(hunterNo)!;
    hunter.shotUsed = true;
    events.push({
      type: 'parlor.table.werewolf.hunter',
      scope: { kind: 'room' },
      text: `${this.labelOf(hunterNo)} 亮出了猎人身份！`,
      data: { game: this.game, hunter: hunterNo },
    });
    this.phase = {
      kind: 'shoot', queue: [hunterNo], index: 0, stage: 'act',
      deadline: now + this.durations.shootMs, readUntil: 0,
      windowId: this.nextWindowId(),
    };
    return { events, views: this.seatIdsByNo([hunterNo]), refreshViews: this.allSeatIds() };
  }
  return this.afterShoots(now, events);
}

/** 开枪全部处理完（或没有）：判胜负 → 遗言 → 白天。 */
export function afterShoots(this: WerewolfTableContext, now: number, events: TableEvent[]): TableStep {
  const alive = new Map(this.aliveSeats().map((seat) => [seat.seatNo, seat.role!]));
  const outcome = judgeOutcome(alive);
  if (outcome) return this.reveal(now, events, outcome);
  if (this.pendingLastWords.length > 0) {
    // 取走整个队列：放逐遗言走夜晚、天亮遗言走白天，都不许把残留带进下一天。
    const queue = [...this.pendingLastWords];
    this.pendingLastWords = [];
    return this.beginSpeech(now, events, 'lastwords', queue);
  }
  return this.beginDaySpeech(now, events);
}

export function toNextNight(this: WerewolfTableContext, now: number, events: TableEvent[]): TableStep {
  if (this.day >= WEREWOLF_MAX_DAYS) {
    return this.reveal(now, events, 'draw');
  }
  return this.beginNight(now, events, this.day + 1);
}

export function beginNight(this: WerewolfTableContext, now: number, events: TableEvent[], day: number): TableStep {
  this.day = day;
  this.night = {
    day,
    wolfChats: [],
    wolfChatLastAt: new Map(),
    wolfChatReminders: new Map(),
    killVotes: new Map(),
    inspect: null,
    inspectDone: false,
    kill: null,
    saved: false,
    witchDone: false,
  };
  this.phase = {
    kind: 'night', half: 'a', queue: [], index: 0, stage: 'act',
    wolfChatUntil: now + this.durations.wolfChatMs,
    deadline: now + this.durations.wolfChatMs + this.durations.wolfVoteMs, readUntil: 0,
    windowId: this.nextWindowId(),
  };
  events.push({
    type: 'parlor.table.werewolf.night',
    scope: { kind: 'room' },
    text: `第 ${day} 夜来临，天亮前所有人保持安静。`,
    data: { game: this.game, day },
  });
  const actors = this.aliveSeats()
    .filter((seat) => seat.role === 'wolf' || seat.role === 'seer' || seat.role === 'guard')
    .map((seat) => seat.seatNo);
  return { events, views: this.seatIdsByNo(actors), refreshViews: this.allSeatIds() };
}

/** A 段到点：锁定刀口（相对多数唯一，否则空刀），进入 B 段。对外没有事件。 */
export function closeNightA(this: WerewolfTableContext, now: number): TableStep {
  const night = this.night!;
  const targets = new Set(this.aliveSeats().map((seat) => seat.seatNo));
  const tally = tallyVotes(night.killVotes, targets);
  night.kill = tally.exiled ?? null;
  this.phase = {
    ...this.phase,
    half: 'b',
    wolfChatUntil: undefined,
    wolfVoteWindowId: undefined,
    deadline: now + this.durations.witchMs,
    windowId: this.nextWindowId(),
  };
  const witch = this.aliveSeats().find((seat) => seat.role === 'witch');
  const witchCanAct = !!witch && (this.potions.antidote > 0 || this.potions.poison > 0);
  return {
    events: [],
    views: witchCanAct ? this.seatIdsByNo([witch!.seatNo]) : [],
    refreshViews: this.aliveSeats().filter(seat => seat.role === 'wolf').map(seat => seat.id),
  };
}
