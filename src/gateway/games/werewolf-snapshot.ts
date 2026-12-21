import type { TableStatus } from '../../protocol/table-engine.ts';
import { ROLE_LABELS, WEREWOLF_SEAT_COUNT, isWerewolfSeatCount, type WerewolfRole } from '../../protocol/games/werewolf.ts';
import type { WSeat, PhaseKind, SpeechEntry, VoteRound, DeathRecord, NightRecord, WorkingNight } from './werewolf-state.ts';
import type { WerewolfTableContext } from './werewolf-table.ts';

// —— 存档 ——

export function exportState(this: WerewolfTableContext): unknown {
  return {
    version: this.stateVersion,
    status: this.status,
    host: this.host,
    requireHuman: this.requireHuman,
    seatCount: this.seatCount,
    day: this.day,
    dayStart: this.dayStart,
    windowSeq: this.windowSeq,
    phase: { ...this.phase, queue: [...this.phase.queue] },
    seats: this.seats.map((seat) => ({ ...seat })),
    speeches: this.speeches.map((entry) => ({ ...entry })),
    voteRounds: this.voteRounds.map((round) => ({ ...round, entries: round.entries.map((entry) => ({ ...entry })) })),
    deaths: this.deaths.map((entry) => ({ ...entry })),
    pendingLastWords: [...this.pendingLastWords],
    pendingShoots: [...this.pendingShoots],
    lastWordsFromExile: this.lastWordsFromExile,
    night: this.night
      ? {
        ...this.night,
        // 旧版本恢复存档时仍用此字段判断是否已发过狼聊。
        wolfChatDone: [...new Set(this.night.wolfChats.map((entry) => entry.seatNo))],
        wolfChatLastAt: [...this.night.wolfChatLastAt.entries()],
        wolfChatReminders: [...this.night.wolfChatReminders.entries()],
        killVotes: [...this.night.killVotes.entries()],
        inspect: this.night.inspect ? { ...this.night.inspect } : null,
      }
      : null,
    nightLog: this.nightLog.map((record) => ({ ...record })),
    inspections: this.inspections.map((entry) => ({ ...entry })),
    potions: { ...this.potions },
    potionLog: this.potionLog.map((entry) => ({ ...entry })),
    ballots: [...this.ballots.entries()],
    result: this.result ? { ...this.result } : null,
  };
}

export function restoreState(this: WerewolfTableContext, state: unknown): void {
  const raw = state as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') throw new Error('狼人杀存档不是对象');
  if (raw.version !== this.stateVersion) throw new Error(`不认识的狼人杀存档版本：${String(raw.version)}`);
  if (raw.host !== this.host) throw new Error('狼人杀存档的主持席位对不上');
  if (raw.status !== 'open' && raw.status !== 'playing' && raw.status !== 'ended') {
    throw new Error(`狼人杀存档的状态不对：${String(raw.status)}`);
  }
  const seatCount = raw.seatCount === undefined ? WEREWOLF_SEAT_COUNT : raw.seatCount;
  if (!isWerewolfSeatCount(seatCount)) throw new Error('狼人杀存档的开局人数不对');
  const seats = raw.seats as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(seats) || seats.length === 0 || seats.length > seatCount) {
    throw new Error('狼人杀存档缺席位或席位数量不对');
  }
  const parsed: WSeat[] = seats.map((entry) => {
    const seatNo = Number(entry.seatNo);
    if (!Number.isSafeInteger(seatNo) || seatNo < 1 || seatNo > seatCount) throw new Error('狼人杀存档的座号不对');
    if (typeof entry.id !== 'string' || typeof entry.name !== 'string') throw new Error('狼人杀存档的席位形状不对');
    const role = entry.role === undefined ? undefined : entry.role as WerewolfRole;
    if (role !== undefined && !(role in ROLE_LABELS)) throw new Error(`狼人杀存档的角色不对：${String(entry.role)}`);
    return {
      seatNo,
      id: entry.id,
      name: entry.name,
      kind: entry.kind === 'human' ? 'human' as const : 'pet' as const,
      ...(typeof entry.clientVersion === 'string' ? { clientVersion: entry.clientVersion } : {}),
      ...(role !== undefined ? { role } : {}),
      alive: entry.alive === true,
      ...(Number.isSafeInteger(entry.deathDay) ? { deathDay: entry.deathDay as number } : {}),
      ...(entry.deathPhase === 'night' || entry.deathPhase === 'day' ? { deathPhase: entry.deathPhase } : {}),
      ...(entry.deathCause !== undefined && typeof entry.deathCause === 'string'
        ? { deathCause: entry.deathCause as DeathRecord['cause'] } : {}),
      ...(entry.shotUsed === true ? { shotUsed: true } : {}),
    };
  });
  const ids = new Set(parsed.map((seat) => seat.id));
  if (ids.size !== parsed.length) throw new Error('狼人杀存档的席位有重复');
  this.seats.splice(0, this.seats.length, ...parsed);
  this.status = raw.status as TableStatus;
  // 旧存档开桌时采用的是必须有真人的规则。
  this.requireHuman = raw.requireHuman !== false;
  this.seatCount = seatCount;
  this.day = Number(raw.day);
  this.dayStart = Number(raw.dayStart);
  this.windowSeq = Number(raw.windowSeq);
  if (!Number.isSafeInteger(this.day) || !Number.isSafeInteger(this.dayStart) || !Number.isSafeInteger(this.windowSeq)) {
    throw new Error('狼人杀存档的日夜计数不对');
  }
  const phase = raw.phase as Record<string, unknown> | undefined;
  if (!phase || typeof phase !== 'object') throw new Error('狼人杀存档缺阶段');
  this.phase = {
    kind: phase.kind as PhaseKind,
    ...(phase.half === 'a' || phase.half === 'b' ? { half: phase.half } : {}),
    ...(typeof phase.wolfChatUntil === 'number' ? { wolfChatUntil: phase.wolfChatUntil } : {}),
    ...(typeof phase.wolfVoteWindowId === 'string' ? { wolfVoteWindowId: phase.wolfVoteWindowId } : {}),
    ...(phase.speechKind === 'day' || phase.speechKind === 'pk' || phase.speechKind === 'lastwords'
      ? { speechKind: phase.speechKind } : {}),
    ...(phase.voteVariant === 'day' || phase.voteVariant === 'pk' ? { voteVariant: phase.voteVariant } : {}),
    queue: Array.isArray(phase.queue) ? phase.queue.map(Number) : [],
    index: Number(phase.index) || 0,
    stage: phase.stage === 'speak' ? 'speak' : phase.stage === 'read' ? 'read' : 'act',
    deadline: Number(phase.deadline) || 0,
    readUntil: Number(phase.readUntil) || 0,
    windowId: typeof phase.windowId === 'string' ? phase.windowId : 'w0',
  };
  this.speeches = Array.isArray(raw.speeches)
    ? (raw.speeches as Array<Record<string, unknown>>).map((entry) => ({
      day: Number(entry.day), kind: entry.kind as SpeechEntry['kind'],
      seatNo: Number(entry.seatNo), text: String(entry.text ?? ''), passed: entry.passed === true,
    }))
    : [];
  this.voteRounds = Array.isArray(raw.voteRounds)
    ? (raw.voteRounds as Array<Record<string, unknown>>).map((round) => ({
      day: Number(round.day), variant: round.variant as VoteRound['variant'],
      entries: Array.isArray(round.entries)
        ? (round.entries as Array<Record<string, unknown>>).map((entry) => ({
          seatNo: Number(entry.seatNo),
          target: entry.target === null || entry.target === undefined ? null : Number(entry.target),
          timeout: entry.timeout === true,
        }))
        : [],
      ...(Number.isSafeInteger(round.exiled) ? { exiled: round.exiled as number } : {}),
      ...(Array.isArray(round.tie) ? { tie: (round.tie as unknown[]).map(Number) } : {}),
    }))
    : [];
  this.deaths = Array.isArray(raw.deaths)
    ? (raw.deaths as Array<Record<string, unknown>>).map((entry) => ({
      seatNo: Number(entry.seatNo), day: Number(entry.day),
      phase: entry.phase === 'day' ? 'day' as const : 'night' as const,
      cause: entry.cause as DeathRecord['cause'],
    }))
    : [];
  this.pendingLastWords = Array.isArray(raw.pendingLastWords) ? (raw.pendingLastWords as unknown[]).map(Number) : [];
  this.pendingShoots = Array.isArray(raw.pendingShoots) ? (raw.pendingShoots as unknown[]).map(Number) : [];
  this.lastWordsFromExile = raw.lastWordsFromExile === true;
  this.night = raw.night && typeof raw.night === 'object'
    ? {
      day: Number((raw.night as Record<string, unknown>).day),
      wolfChats: ((raw.night as Record<string, unknown>).wolfChats as Array<Record<string, unknown>> ?? []).map((entry) => ({
        seatNo: Number(entry.seatNo), text: String(entry.text ?? ''),
      })),
      wolfChatLastAt: new Map((raw.night as { wolfChatLastAt?: Array<[number, number]> }).wolfChatLastAt ?? []),
      wolfChatReminders: new Map((raw.night as { wolfChatReminders?: Array<[number, number | null]> }).wolfChatReminders ?? []),
      killVotes: new Map(((((raw.night as Record<string, unknown>).killVotes) as Array<[unknown, unknown]>) ?? [])
        .map(([voter, target]) => [Number(voter), target === null || target === undefined ? null : Number(target)] as [number, number | null])),
      inspect: (raw.night as Record<string, unknown>).inspect
        ? {
          target: Number(((raw.night as Record<string, unknown>).inspect as Record<string, unknown>).target),
          result: ((raw.night as Record<string, unknown>).inspect as Record<string, unknown>).result as 'wolf' | 'good',
        }
        : null,
      inspectDone: (raw.night as Record<string, unknown>).inspectDone === true,
      kill: ((raw.night as Record<string, unknown>).kill === null || (raw.night as Record<string, unknown>).kill === undefined)
        ? null
        : Number((raw.night as Record<string, unknown>).kill),
      saved: (raw.night as Record<string, unknown>).saved === true,
      guarded: (raw.night as WorkingNight).guarded,
      poison: Number.isSafeInteger((raw.night as Record<string, unknown>).poison)
        ? Number((raw.night as Record<string, unknown>).poison)
        : undefined,
      witchDone: (raw.night as Record<string, unknown>).witchDone === true,
    }
    : null;
  this.nightLog = Array.isArray(raw.nightLog) ? (raw.nightLog as NightRecord[]).map((record) => ({ ...record })) : [];
  this.inspections = Array.isArray(raw.inspections)
    ? (raw.inspections as Array<Record<string, unknown>>).map((entry) => ({
      day: Number(entry.day), target: Number(entry.target), result: entry.result as 'wolf' | 'good',
    }))
    : [];
  const potions = raw.potions as Record<string, unknown> | undefined;
  this.potions = { antidote: Number(potions?.antidote ?? 1), poison: Number(potions?.poison ?? 1) };
  this.potionLog = Array.isArray(raw.potionLog)
    ? (raw.potionLog as Array<Record<string, unknown>>).map((entry) => ({
      day: Number(entry.day), choice: entry.choice as 'save' | 'poison', target: Number(entry.target),
    }))
    : [];
  this.ballots = new Map((Array.isArray(raw.ballots) ? raw.ballots as Array<[unknown, unknown]> : [])
    .map(([voter, target]) => [Number(voter), target === null || target === undefined ? null : Number(target)] as [number, number | null]));
  this.result = raw.result && typeof raw.result === 'object'
    ? {
      outcome: (raw.result as Record<string, unknown>).outcome as 'good' | 'wolf' | 'draw',
      winners: Array.isArray((raw.result as Record<string, unknown>).winners)
        ? ((raw.result as Record<string, unknown>).winners as unknown[]).map(String)
        : [],
    }
    : undefined;
  this.lastAction = undefined;
}
