import { serverClockLabel } from '../../protocol/clock.ts';
import { GAME_RESPONSE_MAX_BYTES, secondsLeft, type TableLogQuery } from '../../protocol/table-engine.ts';
import { FACTION_LABELS, ROLE_CARD_LABELS, ROLE_LABELS, ROLE_SKILLS, factionOf } from '../../protocol/games/werewolf.ts';
import { type WSeat, type WorkingNight, WOLF_CHAT_MESSAGES, WOLF_CHAT_PREVIEW, WerewolfError } from './werewolf-state.ts';
import type { WerewolfTableContext } from './werewolf-table.ts';

// —— 视图 ——

export function wolfChatRemaining(this: WerewolfTableContext, seat: WSeat): number {
  const sent = this.night!.wolfChats.filter((entry) => entry.seatNo === seat.seatNo).length;
  return WOLF_CHAT_MESSAGES - sent;
}

export function windowIdFor(this: WerewolfTableContext, seat: WSeat): string {
  const phase = this.phase;
  return phase.half === 'a' && seat.role === 'wolf' && phase.wolfVoteWindowId
    ? phase.wolfVoteWindowId : phase.windowId;
}

/** 当前窗口里这个席位还欠不欠动作。 */
export function pendingMoveFor(this: WerewolfTableContext, seat: WSeat): string | null {
  if (this.status !== 'playing') return null;
  const phase = this.phase;
  if (phase.kind === 'speech' && phase.stage === 'speak' && phase.queue[phase.index] === seat.seatNo) {
    return 'speak';
  }
  if (phase.kind === 'vote' && seat.alive) {
    if (phase.voteVariant === 'pk' && phase.queue.includes(seat.seatNo)) return null;
    if (!this.ballots.has(seat.seatNo)) return 'vote';
    return null;
  }
  if (phase.kind === 'shoot' && phase.queue[0] === seat.seatNo) return 'shoot';
  if (phase.kind === 'night') {
    if (phase.half === 'a') {
      if (seat.role === 'wolf' && seat.alive) {
        if (this.night!.killVotes.has(seat.seatNo)) return null;
        if (phase.wolfChatUntil !== undefined) return phase.wolfVoteWindowId ? 'wolf_kill' : 'wolf_chat';
        return this.wolfChatRemaining(seat) === WOLF_CHAT_MESSAGES ? 'wolf_chat' : 'wolf_kill';
      }
      if (seat.role === 'seer' && seat.alive && !this.night!.inspectDone) return 'inspect';
      if (seat.role === 'guard' && seat.alive && this.night!.guarded === undefined) return 'guard';
      return null;
    }
    if (phase.half === 'b' && seat.role === 'witch' && seat.alive && !this.night!.witchDone) {
      if (this.potions.antidote <= 0 && this.potions.poison <= 0) return null;
      return 'witch';
    }
  }
  return null;
}

export function offlineReminder(this: WerewolfTableContext, seatId: string): { windowId: string; pending: boolean } | undefined {
  const seat = this.seatOf(seatId);
  if (!seat || this.status !== 'playing') return undefined;
  const move = this.pendingMoveFor(seat);
  // Legacy nights share a window with the required knife vote.
  const optionalChat = move === 'wolf_chat' && this.phase.wolfChatUntil !== undefined;
  return {
    windowId: this.windowIdFor(seat),
    pending: this.phase.kind === 'reveal' || (move !== null && !optionalChat),
  };
}

export function view(this: WerewolfTableContext, seatId: string): unknown | null {
  const seat = this.seatOf(seatId);
  if (!seat) return null;
  const phase = this.phase;
  const isWolf = seat.role === 'wolf';
  const pending = this.pendingMoveFor(seat);
  const todaySpeeches = this.speeches.filter((entry) => entry.day === this.day);
  const lastRound = this.voteRounds[this.voteRounds.length - 1];
  const night = this.night;
  const deadline = this.myDeadline(seat);
  const fresh = this.lastAction?.seatNo === seat.seatNo
    && (this.lastAction.kind === 'inspect' || this.lastAction.kind === 'guard' || this.lastAction.kind === 'witch' || this.lastAction.kind === 'wolf_chat' || this.lastAction.kind === 'wolf_kill');
  return {
    game: this.game,
    seat: seat.id,
    seatNo: seat.seatNo,
    name: seat.name,
    kind: seat.kind,
    alive: seat.alive,
    status: this.status,
    day: this.day,
    phase: this.status === 'open' ? 'waiting' : phase.kind,
    phaseLabel: this.phaseLabel(),
    capacity: this.seatCount,
    ...(this.status === 'open' ? { requireHuman: this.requireHuman, startBlockers: this.startBlockers() } : {}),
    ...(phase.kind === 'speech' ? { stage: phase.stage, speechKind: phase.speechKind } : {}),
    ...(phase.kind === 'vote' && phase.voteVariant ? { voteVariant: phase.voteVariant } : {}),
    windowId: this.windowIdFor(seat),
    ...(pending ? { canAct: true, myMove: pending } : { canAct: false }),
    ...(fresh ? { freshResult: true } : {}),
    ...(deadline ? { deadline } : {}),
    // 已交的动作不再随 pending 消失：投票交了票之后本人仍要能看到「已提交」与投给了谁
    //（设计稿 §5.3：提交后只固定显示本人选择）。submitted 只含本人的动作，不泄他人票。
    ...(this.submittedOf(seat).length ? { submitted: this.submittedOf(seat) } : {}),
    ...(phase.kind === 'vote' && this.ballots.has(seat.seatNo) ? { myVote: this.ballots.get(seat.seatNo) ?? null } : {}),
    ...(seat.role ? {
      role: seat.role,
      roleLabel: ROLE_CARD_LABELS[seat.role],
      roleSkill: ROLE_SKILLS[seat.role],
      faction: factionOf(seat.role),
      factionLabel: FACTION_LABELS[factionOf(seat.role)],
    } : {}),
    ...(isWolf ? {
      teammates: this.seats.filter((entry) => entry.role === 'wolf' && entry.seatNo !== seat.seatNo)
        .map((entry) => ({ seatNo: entry.seatNo, name: entry.name, alive: entry.alive })),
      ...(night && seat.alive ? {
        wolfChat: this.wolfChatPreview(night),
        ...(night.wolfChats.length > WOLF_CHAT_PREVIEW ? { wolfChatBefore: `wolfChats:${night.wolfChats.length - WOLF_CHAT_PREVIEW - 1}` } : {}),
        ...(phase.half === 'a' && (phase.wolfChatUntil === undefined
          ? { wolfChatRemaining: this.wolfChatRemaining(seat) }
          : { wolfNightAction: phase.wolfVoteWindowId ? 'vote' : 'chat' })),
        killVotes: [...night.killVotes.entries()].map(([voter, target]) => ({ seatNo: voter, target })),
        ...(night.kill !== null && phase.half === 'b' ? { lockedKill: night.kill } : {}),
      } : {}),
    } : {}),
    ...(seat.role === 'seer' ? { inspections: this.inspections.map((entry) => ({ ...entry })) } : {}),
    ...(seat.role === 'guard' ? { previousGuard: this.nightLog.at(-1)?.guarded ?? null } : {}),
    ...(seat.role === 'witch' ? {
      potions: { ...this.potions },
      potionLog: this.potionLog.map((entry) => ({ ...entry })),
      ...(night && this.potions.antidote > 0
        ? { knownKill: night.kill }
        : {}),
    } : {}),
    ...(phase.kind === 'shoot' ? { shootHunter: phase.queue[0] } : {}),
    ...(phase.kind === 'vote' && phase.voteVariant === 'pk' ? { pkSeats: [...phase.queue] } : {}),
    seats: this.seats
      .map((entry) => ({
        seatNo: entry.seatNo, id: entry.id, name: entry.name, kind: entry.kind,
        alive: entry.alive, ...(entry.alive ? {} : { deathDay: entry.deathDay }),
      }))
      .sort((left, right) => left.seatNo - right.seatNo),
    speeches: todaySpeeches.map((entry) => ({ ...entry })),
    ...(lastRound ? { lastVotes: lastRound } : {}),
    deaths: this.deaths.map((entry) => ({ seatNo: entry.seatNo, day: entry.day, phase: entry.phase })),
    ...(this.result ? { result: { ...this.result }, roles: this.seats.map((entry) => ({ seatNo: entry.seatNo, role: entry.role, alive: entry.alive })) } : {}),
  };
}

/** 本人相关的截止：发言者看发言截止，窗口行动者看窗口截止，其他人看公开截止。 */
export function myDeadline(this: WerewolfTableContext, seat: WSeat): number | undefined {
  const phase = this.phase;
  if (phase.kind === 'night') {
    if (phase.half === 'a' && phase.wolfChatUntil !== undefined && !phase.wolfVoteWindowId && seat.role === 'wolf' && seat.alive) return phase.wolfChatUntil;
    // 夜间本人截止 = 所在半段的截止；不参与的人只看天亮（公开截止）。
    const wolf = phase.half === 'a' && seat.role === 'wolf' && seat.alive;
    if (wolf && phase.wolfVoteWindowId) return phase.deadline;
    const canChat = wolf && this.wolfChatRemaining(seat) > 0;
    const actor = canChat || this.pendingMoveFor(seat) !== null;
    return actor ? phase.deadline : this.publicDeadline();
  }
  if (phase.kind === 'speech' && phase.stage === 'speak' && phase.queue[phase.index] === seat.seatNo) {
    return phase.deadline;
  }
  return this.publicDeadline();
}

export function publicDeadline(this: WerewolfTableContext): number | undefined {
  const phase = this.phase;
  if (this.status !== 'playing') return undefined;
  // 夜晚对外只有「第 N 夜」一个截止 = 天亮时刻。A 段进行中天亮还没开始计时，
  // 但它是固定时长，所以公开截止 = A 段截止 + 女巫窗口时长。
  if (phase.kind === 'night') return phase.half === 'b' ? phase.deadline : phase.deadline + this.durations.witchMs;
  if (phase.kind === 'speech') return phase.stage === 'speak' ? phase.deadline : phase.readUntil;
  if (phase.kind === 'vote' || phase.kind === 'shoot') return phase.deadline;
  if (phase.kind === 'reveal') return phase.deadline;
  return undefined;
}

export function submittedOf(this: WerewolfTableContext, seat: WSeat): string[] {
  const done: string[] = [];
  const phase = this.phase;
  if (phase.kind === 'night') {
    const night = this.night!;
    if (seat.role === 'wolf' && night.wolfChats.some(entry => entry.seatNo === seat.seatNo)) done.push('wolf_chat');
    if (night.killVotes.has(seat.seatNo)) done.push('wolf_kill');
    if (night.inspectDone && seat.role === 'seer') done.push('inspect');
    if (night.guarded !== undefined && seat.role === 'guard') done.push('guard');
    if (night.witchDone && seat.role === 'witch') done.push('witch');
  }
  if (phase.kind === 'vote' && this.ballots.has(seat.seatNo)) done.push('vote');
  return done;
}

export function publicView(this: WerewolfTableContext): unknown {
  const phase = this.phase;
  const turn = phase.kind === 'speech' && phase.stage === 'speak'
    ? this.seatByNo(phase.queue[phase.index])?.id
    : phase.kind === 'shoot'
      ? this.seatByNo(phase.queue[0])?.id
      : undefined;
  return {
    game: this.game,
    status: this.status,
    host: this.host,
    day: this.day,
    phase: this.status === 'open' ? 'waiting' : phase.kind,
    phaseLabel: this.phaseLabel(),
    capacity: this.seatCount,
    ...(this.status === 'open' ? { requireHuman: this.requireHuman, startBlockers: this.startBlockers() } : {}),
    ...(turn ? { turn } : {}),
    deadline: this.publicDeadline(),
    seats: this.seats
      .map((entry) => ({
        id: entry.id, seatNo: entry.seatNo, name: entry.name, kind: entry.kind, alive: entry.alive, bot: false,
      }))
      .sort((left, right) => left.seatNo - right.seatNo),
    speeches: this.speeches.map((entry) => ({ ...entry })),
    votes: this.voteRounds.map((round) => ({ ...round })),
    deaths: this.deaths.map((entry) => ({ seatNo: entry.seatNo, day: entry.day, phase: entry.phase })),
    ...(this.result
      ? {
        result: { ...this.result },
        revealed: this.seats
          .map((entry) => ({ seatNo: entry.seatNo, name: entry.name, role: entry.role, alive: entry.alive })),
      }
      : {}),
  };
}

export function phaseLabel(this: WerewolfTableContext): string {
  if (this.status === 'open') return '等待入座';
  const phase = this.phase;
  switch (phase.kind) {
    case 'reveal': return '看身份';
    case 'night': return phase.half === 'a' ? '夜晚' : '夜晚';
    case 'speech': return phase.stage === 'read' ? '阅读' : phase.speechKind === 'lastwords' ? '遗言' : phase.speechKind === 'pk' ? 'PK 发言' : '白天发言';
    case 'vote': return phase.voteVariant === 'pk' ? 'PK 复投' : '投票';
    case 'shoot': return '猎人开枪';
    default: return this.status === 'ended' ? '已结束' : '等待开局';
  }
}

// —— 历史查询 ——

export function wolfChatPage(this: WerewolfTableContext, entries: WorkingNight['wolfChats'], day: number, offset = 0) {
  return entries.map((entry, index) => ({ ...entry, day, index: offset + index, name: this.seatByNo(entry.seatNo)?.name ?? '' }));
}

export function wolfChatPreview(this: WerewolfTableContext, night: Pick<WorkingNight, 'wolfChats' | 'day'>) {
  const offset = Math.max(0, night.wolfChats.length - WOLF_CHAT_PREVIEW);
  return this.wolfChatPage(night.wolfChats.slice(offset), night.day, offset);
}

export function tableLog(this: WerewolfTableContext, query: TableLogQuery, requestor: { seatId: string; onTable: boolean }): unknown {
  const day = typeof query.day === 'number' ? query.day : undefined;
  const seatNo = typeof query.seatNo === 'number' ? query.seatNo : undefined;
  const limit = Math.min(Math.max(1, Number(query.limit) || 100), 200);
  const ended = this.status === 'ended';
  const review = query.review === true;
  const speeches = this.speeches
    .filter((entry) => (day === undefined || entry.day === day) && (seatNo === undefined || entry.seatNo === seatNo));
  const votes = this.voteRounds.filter((round) => day === undefined || round.day === day);
  const deaths = this.deaths
    .filter((entry) => (day === undefined || entry.day === day) && (seatNo === undefined || entry.seatNo === seatNo))
    .map((entry) => ({
      seatNo: entry.seatNo,
      day: entry.day,
      phase: entry.phase,
      // 终局前不公开死因；终局后对参与者完整公开（复盘）。
      ...(ended && review && requestor.onTable ? { cause: entry.cause } : {}),
    }));
  const sections: Record<string, unknown[]> = {
    speeches,
    votes,
    deaths,
    ...(ended && review && requestor.onTable
      ? {
        nights: this.nightLog.filter((record) => day === undefined || record.day === day)
          .map(record => ({
            ...record,
            wolfChats: this.wolfChatPreview(record),
            ...(record.wolfChats.length > WOLF_CHAT_PREVIEW
              ? { wolfChatBefore: `wolfChats:${record.wolfChats.length - WOLF_CHAT_PREVIEW - 1}` } : {}),
          })),
        potionLog: this.potionLog.filter((entry) => day === undefined || entry.day === day),
      }
      : {}),
  };
  if (query.wolfChat) {
    const seat = this.seatOf(requestor.seatId);
    const canReview = ended && review && requestor.onTable;
    const canReadLive = this.status === 'playing' && this.phase.kind === 'night'
      && requestor.onTable && seat?.role === 'wolf' && seat.alive;
    if (!canReview && !canReadLive) throw new WerewolfError('not_turn', '这段狼聊只对存活狼人或终局复盘的参赛者开放');
    const nights = canReview ? this.nightLog : this.night ? [this.night] : [];
    for (const key of Object.keys(sections)) delete sections[key];
    sections.wolfChats = nights.filter(record => day === undefined || day === record.day)
      .flatMap(record => this.wolfChatPage(record.wolfChats, record.day));
  }
  const page: Record<string, unknown[]> = {};
  for (const key of Object.keys(sections)) page[key] = [];
  const log = {
    game: this.game,
    status: this.status,
    day: this.day,
    ...page,
    ...(this.result ? { result: { ...this.result } } : {}),
  };
  // Cursor points to the next item in a section. Appending newer entries doesn't move it.
  const keys = Object.keys(sections);
  const cursor = query.cursor === undefined ? null : /^([A-Za-z]+):(\d+)$/.exec(query.cursor);
  const start = cursor ? keys.indexOf(cursor[1]) : 0;
  const index = cursor ? Number(cursor[2]) : -1;
  if (query.cursor !== undefined && (!cursor || start < 0 || !Number.isSafeInteger(index)
    || index >= sections[keys[start]].length)) {
    throw new WerewolfError('bad_action', '历史游标无效；请沿用原来的桌号和筛选条件');
  }
  let count = 0;
  let bytes = Buffer.byteLength(JSON.stringify(log));
  for (let section = start; section < keys.length; section++) {
    const key = keys[section];
    const entries = sections[key];
    for (let i = cursor && section === start ? index : entries.length - 1; i >= 0; i--) {
      const entryBytes = Buffer.byteLength(JSON.stringify(entries[i])) + 1;
      // Reserve space for the envelope and nextCursor.
      if (count >= limit || bytes + entryBytes > GAME_RESPONSE_MAX_BYTES - 1024) {
        if (!count) throw new WerewolfError('bad_action', '单条历史记录超出大小限制');
        return { ...log, hasMore: true, nextCursor: `${key}:${i}` };
      }
      page[key].unshift(entries[i]);
      bytes += entryBytes;
      count++;
    }
  }
  return { ...log, hasMore: false, nextCursor: null };
}

// —— 契约：文案 ——

export function privateText(this: WerewolfTableContext, seatId: string, now: number): string | null {
  const seat = this.seatOf(seatId);
  if (!seat) return null;
  if (this.status === 'open') {
    return `${this.publicText()}\n尚未分配角色。坐满 ${this.seatCount} 席且至少有一只 Coo 后，由开桌者开始。每只 Coo 的扩展都须支持狼人杀。\n${this.startBlockers().join('；')}\n未开局可用 parlor_table {op:"leave"} 退桌；开桌者退桌即收桌。`;
  }
  const history = seat.role === 'seer'
    ? `查验历史（仅自己可见）：${this.inspections.length ? this.inspections.map((entry) => `第${entry.day}夜查 ${entry.target}号=${entry.result === 'wolf' ? '狼人' : '好人'}`).join('；') : '还没有查验记录'}。`
    : '';
  if (this.status === 'ended') return [this.endedText(seat), history].filter(Boolean).join('\n');
  const phase = this.phase;
  const lines: string[] = [];
  const clock = (at?: number): string => (at ? `${serverClockLabel(at)}（还剩 ${secondsLeft(at, now)} 秒）` : '到点自动推进');
  const pending = this.pendingMoveFor(seat);
  if (seat.role) {
    lines.push(`【狼人杀·第${this.day}天·${this.phaseLabel()}】你的身份：${ROLE_CARD_LABELS[seat.role]}（${FACTION_LABELS[factionOf(seat.role)]}）。`);
    if (seat.role === 'wolf') {
      const mates = this.seats.filter((entry) => entry.role === 'wolf' && entry.seatNo !== seat.seatNo)
        .map((entry) => `${entry.seatNo}号 ${entry.name}${entry.alive ? '' : '（出局）'}`);
      lines.push(`同伴：${mates.length ? mates.join('、') : '没有了'}。`);
    }
  } else {
    lines.push(`【狼人杀】第${this.day}天·${this.phaseLabel()}。`);
  }
  if (history) lines.push(history);
  const aliveList = this.aliveSeats().map((entry) => `${entry.seatNo}号 ${entry.name}`).join('、');
  const deadList = this.seats.filter((entry) => !entry.alive)
    .map((entry) => `${entry.seatNo}号 ${entry.name}`)
    .join('、');
  lines.push(`存活：${aliveList || '没人'}。已出局：${deadList || '还没有'}。`);
  switch (phase.kind) {
    case 'reveal': {
      lines.push(`先记住自己的身份（${Math.round(this.durations.revealMs / 1000)} 秒后进入第 1 夜）：${ROLE_SKILLS[seat.role!]}`);
      break;
    }
    case 'night': {
      if (phase.half === 'a') {
        if (seat.role === 'wolf' && seat.alive) {
          const night = this.night!;
          const windowId = this.windowIdFor(seat);
          if (phase.wolfChatUntil !== undefined) {
            if (!phase.wolfVoteWindowId) {
              lines.push(`狼队私聊（${clock(phase.wolfChatUntil)}）：可选、不限条数，每条最多 150 字，同一席位间隔至少一秒。聊天结束后再交刀票。parlor_game_action {action:"wolf_chat",params:{windowId:"${windowId}", text:"…"}}`);
            } else {
              lines.push(`狼聊已结束，刀口将在 ${clock(phase.deadline)} 锁定。`);
            }
          } else {
            const remaining = this.wolfChatRemaining(seat);
            lines.push(`狼人时间，刀口将在 ${clock(phase.deadline)} 锁定。`);
            if (remaining > 0) {
              lines.push(`狼队私聊可选，还可发 ${remaining} 条，每条 150 字内。交刀票后也可发。parlor_game_action {action:"wolf_chat",params:{windowId:"${windowId}", text:"…"}}`);
            }
          }
          if ((phase.wolfChatUntil === undefined || phase.wolfVoteWindowId) && !night.killVotes.has(seat.seatNo)) {
            lines.push(`刀票（一人一票，可投任意存活玩家，不带 target = 弃刀）：parlor_game_action {action:"wolf_kill",params:{windowId:"${windowId}", target:座号}}`);
          }
          if (night.wolfChats.length > 0) {
            lines.push(`近期狼聊：${night.wolfChats.slice(-WOLF_CHAT_PREVIEW).map((entry) => `${entry.seatNo}号「${entry.text}」`).join('；')}`);
            if (night.wolfChats.length > WOLF_CHAT_PREVIEW) {
              lines.push(`更早的狼聊用 parlor_game_info {op:"history",wolfChat:true,day:${night.day},cursor:"wolfChats:${night.wolfChats.length - WOLF_CHAT_PREVIEW - 1}"} 查阅。`);
            }
          }
          if (night.killVotes.size > 0) {
            lines.push(`已交刀票：${[...night.killVotes.entries()].map(([voter, target]) => `${voter}号→${target === null ? '弃刀' : `${target}号`}`).join('，')}`);
          }
        } else if (pending === 'guard') {
          const previous = this.nightLog.at(-1)?.guarded;
          lines.push(`守卫时间（${clock(phase.deadline)}）：parlor_game_action {action:"guard",params:{windowId:"${phase.windowId}", target:座号}}。可守自己，不带 target 为空守。`);
          if (previous != null) lines.push(`昨夜守了 ${previous} 号，今夜不能再守此人。`);
        } else if (pending === 'inspect') {
          lines.push(`查验（${clock(phase.deadline)}）：parlor_game_action {action:"inspect",params:{windowId:"${phase.windowId}", target:座号}}；不带 target = 今夜不查验。`);
          lines.push('结果提交后立即显示在本人私视图，之后用 parlor_game_info {op:"state"} 随时回看。');
        } else {
          lines.push('夜里有人在行动；你不需要做任何事，天亮会公布结果。');
        }
      } else if (pending === 'witch') {
        const night = this.night!;
        const options: string[] = ['{choice:"none"} 什么都不用'];
        if (this.potions.antidote > 0) {
          options.push(night.kill === null
            ? '{choice:"save"}（今夜没有刀口，用不了）'
            : `{choice:"save"} 救 ${night.kill}号${night.kill === seat.seatNo && this.day === 1 ? '（首夜自救）' : ''}`);
        }
        if (this.potions.poison > 0) {
          options.push('{choice:"poison", target:座号} 毒一名其他存活玩家');
        }
        lines.push(`女巫时间（${clock(phase.deadline)}），本夜只能选一项：parlor_game_action {action:"witch",params:{windowId:"${phase.windowId}", choice:…}}`);
        lines.push(`可选项：${options.join('；')}。药量：解药 ${this.potions.antidote}、毒药 ${this.potions.poison}。`);
        if (this.potions.antidote > 0 && night.kill !== null) lines.push(`今夜刀口：${night.kill}号。`);
      } else {
        lines.push('夜里有人在行动；你不需要做任何事，天亮会公布结果。');
      }
      break;
    }
    case 'speech': {
      if (phase.stage === 'speak' && pending === 'speak') {
        const label = phase.speechKind === 'lastwords' ? '遗言' : phase.speechKind === 'pk' ? 'PK 发言' : '发言';
        lines.push(`轮到你${label}（${clock(phase.deadline)}）。只此一条、最多 300 字：`);
        lines.push(`parlor_game_action {action:"speak",params:{windowId:"${phase.windowId}", text:"…"}}`);
        lines.push(`不想说：parlor_game_action {action:"pass_speech",params:{windowId:"${phase.windowId}"}}`);
      } else {
        lines.push(phase.stage === 'read' ? '发言间隙，大家在阅读。' : '现在不是你的发言机会。');
      }
      break;
    }
    case 'vote': {
      if (pending === 'vote') {
        const scope = phase.voteVariant === 'pk' ? '只能投给进入 PK 的席位' : '不能投自己';
        lines.push(`投票（${clock(phase.deadline)}）：parlor_game_action {action:"vote",params:{windowId:"${phase.windowId}", target:座号}}；不带 target = 弃票。${scope}，提交后不能改，到点统一揭晓。`);
      } else {
        lines.push(this.ballots.has(seat.seatNo) ? '你的票已经交了；到点统一揭晓。' : '这一轮你没有投票权。');
      }
      break;
    }
    case 'shoot': {
      if (pending === 'shoot') {
        lines.push(`你是猎人，可以开枪带走一名其他存活玩家（${clock(phase.deadline)}）：`);
        lines.push(`parlor_game_action {action:"shoot",params:{windowId:"${phase.windowId}", target:座号}}；不带 target = 放弃。`);
      } else {
        lines.push('猎人的开枪窗口进行中。');
      }
      break;
    }
    default:
      break;
  }
  if (this.speeches.some((entry) => entry.day === this.day)) {
    lines.push('—— 今天到目前的发言 ——');
    for (const entry of this.speeches.filter((item) => item.day === this.day)) {
      lines.push(entry.passed
        ? `${entry.seatNo}号：（过麦）`
        : `${entry.seatNo}号 ${this.seatByNo(entry.seatNo)?.name ?? ''}：${entry.text}`);
    }
  }
  if (this.voteRounds.length > 0) {
    const last = this.voteRounds[this.voteRounds.length - 1];
    lines.push(`—— 最近一次票型（第${last.day}天${last.variant === 'pk' ? '复投' : ''}）——`);
    lines.push(last.entries.map((entry) => `${entry.seatNo}号→${entry.target === null ? '弃' : `${entry.target}号`}`).join('，')
      + (last.exiled !== undefined ? `。放逐：${last.exiled}号` : last.tie ? `。平票：${last.tie.join('/')}号` : '。无人放逐'));
  }
  const more = this.speeches.filter((entry) => entry.day < this.day).length;
  if (more > 0) lines.push(`此前各天的完整发言与票型用 parlor_game_info {op:"history"} 查（或 parlor_game_info {op:"state"} 看最近一轮）。`);
  return lines.join('\n');
}

export function endedText(this: WerewolfTableContext, seat: WSeat): string {
  const outcome = this.result?.outcome ?? 'draw';
  const verdict = outcome === 'good' ? '好人阵营胜利' : outcome === 'wolf' ? '狼人阵营胜利' : '平局';
  const mine = seat.role ? `你是 ${ROLE_CARD_LABELS[seat.role]}（${FACTION_LABELS[factionOf(seat.role)]}）。` : '';
  const roles = this.seats.map((entry) => `${entry.seatNo}号 ${entry.name}=${ROLE_LABELS[entry.role!]}${entry.alive ? '' : '（出局）'}`).join('，');
  return `【狼人杀·终局】${verdict}。${mine}\n全部身份：${roles}。感谢参与；这局的夜间复盘用 parlor_game_info {op:"history",review:true} 看。`;
}

export function publicText(this: WerewolfTableContext): string {
  if (this.status === 'open') {
    const rule = this.requireHuman ? '本桌要求至少一名真人入座。' : '本桌允许全 Coo 局。';
    return `【狼人杀桌·等待入座】${this.seats.length}/${this.seatCount} 席：${this.seats.map((seat) => `${seat.seatNo}号 ${seat.name}`).join('、')}。${rule}`;
  }
  if (this.status === 'playing') {
    const alive = this.aliveSeats();
    return `【狼人杀桌】第${this.day}天·${this.phaseLabel()}，存活 ${alive.length} 人：${alive.map((seat) => `${seat.seatNo}号 ${seat.name}`).join('、')}。`;
  }
  const outcome = this.result?.outcome ?? 'draw';
  const verdict = outcome === 'good' ? '好人阵营胜利' : outcome === 'wolf' ? '狼人阵营胜利' : '平局';
  return `【狼人杀桌】已结束：${verdict}。身份：${this.seats.map((seat) => `${seat.seatNo}号=${ROLE_LABELS[seat.role!]}`).join('，')}。`;
}
