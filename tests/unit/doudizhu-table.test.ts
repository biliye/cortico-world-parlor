import { describe, expect, it } from 'vitest';
import { RoomKernel } from '../../src/local-server/kernel.ts';
import { TableError } from '../../src/protocol/table-engine.ts';
import { DoudizhuTable } from '../../src/shared-games/doudizhu-table.ts';
import { PHYSICAL_DECK, parseMove, suggestMove } from '../../src/protocol/games/doudizhu.ts';

const seeded = (seed: number): (() => number) => () => {
  seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
  return seed / 4_294_967_296;
};

interface PhysCardView { rank: string; suit: 'S' | 'H' | 'C' | 'D' | null }

interface DdzView {
  hand: string[];
  handCards: PhysCardView[];
  role: 'landlord' | 'farmer' | null;
  yourTurn: boolean;
  cardsLeft: Record<string, number>;
  multiplier: number;
  lastPlay: { cards: string[]; playedCards: PhysCardView[] } | null;
  hint?: { cards?: string[]; label?: string; pass?: boolean; passReason?: string };
}

interface DdzPublic {
  game: string;
  status: string;
  seats: { id: string; name: string; bot: boolean; cardsLeft: number; role: string | null }[];
  bottom?: string[];
  bottomCards?: PhysCardView[];
  lastPlay?: { cards: string[]; playedCards: PhysCardView[] } | null;
  plays?: { seat: string; cards: string[]; playedCards: PhysCardView[] }[];
  passed?: string[];
  landlord?: string;
  multiplier: number;
  result?: string;
}

const viewOf = (table: DoudizhuTable, seat: string): DdzView => table.view(seat) as DdzView;
const publicOf = (table: DoudizhuTable): DdzPublic => table.public() as DdzPublic;

const HOST = { id: 'a', name: '阿岚' };
const GUEST = { id: 'b', name: '小满' };

/** 完整 54 张物理牌重新分配：a 持 22244，b 持 66699，不省略持牌校验。 */
const compoundTable = (secondRanks = ['6','6','6','9','9'], firstRanks = ['2','2','2','4','4']): DoudizhuTable => {
  const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(5) });
  table.join(GUEST); table.join({ id: 'c', name: '第三位' });
  table.start('a', 0); table.act('a', { move: 'bid', call: true }, 0);
  const state = table.exportState() as Record<string, any>;
  const pool = PHYSICAL_DECK.map(card => ({ ...card }));
  const take = (ranks: string[]) => ranks.map(rank => {
    const index = pool.findIndex(card => card.rank === rank);
    if (index < 0) throw new Error('测试牌组缺牌');
    return pool.splice(index, 1)[0];
  });
  const first = take(firstRanks), second = take(secondRanks);
  first.push(...pool.splice(0, 20 - first.length));
  second.push(...pool.splice(0, 17 - second.length));
  const hands = [first, second, pool];
  state.seats = state.seats.map((seat: Record<string, unknown>, index: number) => ({ ...seat, cards: hands[index], hand: hands[index].map(card => card.rank) }));
  state.bottomCards = first.slice(0, 3); state.bottom = state.bottomCards.map((card: { rank: string }) => card.rank);
  state.handCards = [first.slice(3), second, pool];
  state.hands = state.handCards.map((cards: Array<{ rank: string }>) => cards.map(card => card.rank));
  table.restoreState(state);
  return table;
};

describe('斗地主桌', () => {
  it.each([
    { target: ['2','2','2','4','4'], hand: ['6','6','6','9','9'], cards: ['8','8','8','8'], label: '炸弹 8' },
    { target: ['2','2','2','2'], hand: ['SJ','BJ'], cards: ['SJ','BJ'], label: '王炸' },
  ])('陪练会留牌时，网页仍能提示 $label', ({ target, hand, cards, label }) => {
    const table = compoundTable(hand, target);
    table.act('a', { move: 'play', cards: target }, 0);
    expect(viewOf(table, 'b').hint).toMatchObject({ cards, label });
    expect(table.act('b', { move: 'play', cards }, 1).events[0].text).toContain(label);
  });

  it('队友领牌时提示保留让牌理由，也给一手可选的合法压牌', () => {
    const table = compoundTable();
    table.act('a', { move: 'play', cards: ['3'] }, 0);
    table.act('b', { move: 'play', cards: ['9'] }, 1);
    const hint = viewOf(table, 'c').hint;
    expect(hint).toMatchObject({ passReason: expect.stringContaining('队友当前领牌，可选择让牌') });
    expect(hint?.cards?.length ?? 0).toBeGreaterThan(0);
    expect(() => table.act('c', { move: 'play', cards: hint!.cards }, 2)).not.toThrow();
  });

  it('实际出牌拒绝 66699 压 22244，拒绝后不扣手牌、不换回合', () => {
    const table = compoundTable();
    table.act('a', { move: 'play', cards: ['2','2','2','4','4'] }, 0);
    expect(table.public()).toMatchObject({ lastPlay: { label: '三带二 2' } });
    const before = table.exportState();
    expect(() => table.act('b', { move: 'play', cards: ['6','6','6','9','9'] }, 1)).toThrow('压不过上一手');
    expect(table.exportState()).toEqual(before);
    expect(viewOf(table, 'b').yourTurn).toBe(true);
    expect(viewOf(table, 'b').hand).toHaveLength(17);
  });

  it('旧存档的上一手和本轮出牌按实际牌重算主牌，恢复原牌与回合并继续裁决', () => {
    const table = compoundTable();
    table.act('a', { move: 'play', cards: ['2','2','2','4','4'] }, 0);
    const original = table.exportState();
    const legacy = structuredClone(original) as Record<string, any>;
    legacy.lastPlay.move.rank = 1; // 旧版把附件 4 存成主体。
    for (const [, entry] of legacy.roundPlays) entry.move.rank = 1;
    const restored = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(5) });
    restored.restoreState(legacy);
    expect(restored.exportState()).toEqual(original);
    expect(() => restored.act('b', { move: 'play', cards: ['6','6','6','9','9'] }, 1)).toThrow('压不过上一手');
    // 同一回合仍可以合法炸弹接牌。
    const bomb = viewOf(restored, 'b').hand.filter(card => card === '8');
    expect(bomb).toHaveLength(4);
    expect(restored.act('b', { move: 'play', cards: bomb }, 1).events[0].text).toContain('炸弹 8');
    const invalid = structuredClone(legacy);
    invalid.lastPlay.move.cards = ['3','4'];
    expect(() => new DoudizhuTable({ host: HOST, now: 0 }).restoreState(invalid)).toThrow('出牌牌型不合法');
  });

  it('一个人也能开：空位补两个脚本陪练，起手 17 张', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(7) });
    const step = table.start('a', 0);
    expect(table.status).toBe('bidding');
    expect(table.seatIds()).toEqual(['a', 'bot1', 'bot2']);
    expect(publicOf(table).seats.map((seat) => seat.bot)).toEqual([false, true, true]);
    expect(viewOf(table, 'a').hand).toHaveLength(17);
    expect(viewOf(table, 'a').yourTurn).toBe(true);
    expect(step.views).toEqual(['a']);
    expect(table.publicText()).toContain('叫地主中');
  });

  it('叫地主拿走三张底牌，底牌亮给所有人', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(7) });
    table.start('a', 0);
    const step = table.act('a', { move: 'bid', call: true }, 0);
    expect(table.status).toBe('playing');
    expect(viewOf(table, 'a').hand).toHaveLength(20);
    expect(viewOf(table, 'a').role).toBe('landlord');
    expect(publicOf(table).bottom).toHaveLength(3);
    expect(publicOf(table).landlord).toBe('a');
    expect(step.events.some((event) => event.text.includes('底牌'))).toBe(true);
    expect(table.publicText()).toContain('地主 阿岚');
  });

  it('三家都不叫会重新发牌', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(3) });
    table.join(GUEST);
    table.join({ id: 'c', name: '阿满' });
    table.start('a', 0);
    const first = viewOf(table, 'a').hand;
    expect(table.act('a', { move: 'bid', call: false }, 0)).toBeTruthy();
    expect(table.act('b', { move: 'bid', call: false }, 0)).toBeTruthy();
    const third = table.act('c', { move: 'bid', call: false }, 0);
    expect(third.events.some((event) => event.text.includes('重新发牌'))).toBe(true);
    expect(table.status).toBe('bidding');
    expect(viewOf(table, 'b').hand).toHaveLength(17);
    expect(viewOf(table, 'b').hand).not.toEqual(first);
  });

  it('出牌要轮到自己、要在手里、要压得过', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(5) });
    table.join(GUEST);
    table.join({ id: 'c', name: '阿满' });
    table.start('a', 0);
    table.act('a', { move: 'bid', call: true }, 0);
    const hand = viewOf(table, 'a').hand;
    const lowest = hand[0];
    const missing = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2', 'SJ', 'BJ']
      .find((rank) => !hand.includes(rank))!;
    expect(() => table.act('b', { move: 'play', cards: [lowest] }, 0)).toThrow(TableError);
    expect(() => table.act('a', { move: 'play', cards: [missing] }, 0)).toThrow(/没有这张牌/);
    expect(() => table.act('a', { move: 'play', cards: ['3', '4'] }, 0)).toThrow(/不是合法/);
    table.act('a', { move: 'play', cards: [lowest] }, 0);
    expect(publicOf(table).seats.find((seat) => seat.id === 'a')?.cardsLeft).toBe(19);
    expect(publicOf(table).seats.find((seat) => seat.id === 'b')?.cardsLeft).toBe(17);
    expect(() => table.act('a', { move: 'pass' }, 0)).toThrow(/还没轮到/);
  });

  it('超时按脚本出牌代打（会出组合牌）', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(13) });
    table.join(GUEST);
    table.join({ id: 'c', name: '阿满' });
    table.start('a', 0);
    table.act('a', { move: 'bid', call: true }, 0);
    const before = viewOf(table, 'a').hand.length;
    const step = table.tick(60_001)!;
    expect(step.events.some((event) => event.text.includes('超时，自动'))).toBe(true);
    expect(viewOf(table, 'a').hand.length).toBeLessThan(before);
  });

  it('一个人 + 两个脚本陪练能打完整局，脚本会出组合牌', () => {
    let now = 1_000;
    const table = new DoudizhuTable({ host: HOST, now, botDelayMs: 1_000, rng: seeded(11) });
    const plays: { seat?: string; cards: string[] }[] = [];
    const collect = (step: { events: { data?: Record<string, unknown> }[] } | null): void => {
      for (const event of step?.events ?? []) {
        if (event.data?.action !== 'play' || !Array.isArray(event.data.cards)) continue;
        plays.push({
          seat: typeof event.data.seat === 'string' ? event.data.seat : undefined,
          cards: event.data.cards as string[],
        });
      }
    };
    collect(table.start('a', now));
    let guard = 0;
    while (table.status !== 'ended' && guard++ < 600) {
      const view = viewOf(table, 'a');
      if (table.status === 'bidding') {
        if (view.yourTurn) collect(table.act('a', { move: 'bid', call: true }, now));
        else {
          now += 1_100;
          collect(table.tick(now));
        }
        continue;
      }
      if (view.yourTurn) {
        const target = view.lastPlay ? parseMove(view.lastPlay.cards) : null;
        const picked = suggestMove(view.hand, target);
        collect(table.act('a', picked ? { move: 'play', cards: picked } : { move: 'pass' }, now));
      } else {
        now += 1_100;
        collect(table.tick(now));
      }
    }
    expect(table.status).toBe('ended');
    expect(publicOf(table).result).toContain('倍数');
    expect(table.publicText()).toContain('结束');
    expect(publicOf(table).multiplier).toBeGreaterThanOrEqual(1);
    expect(plays.some((play) => play.seat?.startsWith('bot') && play.cards.length >= 2)).toBe(true);
  });
});

describe('客厅内核里的斗地主', () => {
  const build = () => {
    let now = 0;
    const kernel = new RoomKernel({ id: 'lobby', inviteCode: 'inv', now: () => now });
    const a = kernel.join({ name: '阿岚' });
    const b = kernel.join({ name: '小满' });
    const c = kernel.join({ name: '阿满' });
    return {
      kernel,
      a: kernel.seatById(a.seat.id)!,
      b: kernel.seatById(b.seat.id)!,
      c: kernel.seatById(c.seat.id)!,
      tick: (ms: number) => { now += ms; },
    };
  };

  it('公开桌面不含手牌，私视图只给自己', () => {
    const room = build();
    room.kernel.openTable(room.a, 'ddz');
    room.kernel.joinTable(room.b);
    room.kernel.joinTable(room.c);
    room.kernel.startTable(room.a);

    const snapA = room.kernel.snapshot(room.a.id, 0, 100);
    const snapB = room.kernel.snapshot(room.b.id, 0, 100);
    expect(snapA.table?.game).toBe('ddz');
    expect(snapA.table?.label).toBe('斗地主');
    expect(snapA.table?.status).toBe('bidding');
    expect(JSON.stringify(snapA.table)).not.toContain('"hand"');
    expect((snapA.tablePrivate as unknown as DdzView).hand).toHaveLength(17);
    expect((snapB.tablePrivate as unknown as DdzView).hand).toHaveLength(17);
    expect((snapB.tablePrivate as unknown as DdzView).hand)
      .not.toEqual((snapA.tablePrivate as unknown as DdzView).hand);
    expect(snapA.tablePrivate?.text).toContain('叫地主');

    const turns = (seatId: string) => room.kernel.history(seatId, 0, 100)
      .filter((event) => event.type === 'parlor.table.turn');
    expect(turns(room.a.id)).toHaveLength(1);
    expect(turns(room.b.id)).toHaveLength(0);
    expect(turns(room.c.id)).toHaveLength(0);
  });

  it('叫地主后拿到 20 张；骰子动作打到斗地主桌上会被拒', () => {
    const room = build();
    room.kernel.openTable(room.a, 'ddz');
    room.kernel.joinTable(room.b);
    room.kernel.startTable(room.a);
    room.kernel.ddzAction(room.a, { move: 'bid', call: true });
    const snap = room.kernel.snapshot(room.a.id, 0, 100);
    expect((snap.tablePrivate as unknown as DdzView).hand).toHaveLength(20);
    expect((snap.tablePrivate as unknown as DdzView).role).toBe('landlord');
    expect(snap.table?.text).toContain('地主 阿岚');
    expect(() => room.kernel.tableAction(room.a, { type: 'stand' })).toThrow(/不是骰子桌/);
  });

  it('叫地主超时会自动不叫，下一家接手', () => {
    const room = build();
    room.kernel.openTable(room.a, 'ddz');
    room.kernel.joinTable(room.b);
    room.kernel.joinTable(room.c);
    room.kernel.startTable(room.a);
    room.tick(30_001);
    room.kernel.tickTable();
    const text = room.kernel.history(room.a.id, 0, 100).map((event) => event.text).join('\n');
    expect(text).toContain('阿岚 不叫（超时）');
    expect((room.kernel.snapshot(room.b.id, 0, 1).tablePrivate as unknown as DdzView).yourTurn).toBe(true);
  });
});

describe('斗地主桌的花色', () => {
  it('叫地主后手里的实体牌与点数逐张对齐，同点数花色不重样', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(9) });
    table.join(GUEST);
    table.join({ id: 'c', name: '阿满' });
    table.start('a', 0);
    table.act('a', { move: 'bid', call: true }, 0);

    const view = viewOf(table, 'a');
    expect(view.handCards).toHaveLength(20);
    expect(view.handCards.map((card) => card.rank)).toEqual(view.hand);
    const byRank = new Map<string, string[]>();
    for (const card of view.handCards) {
      const suits = byRank.get(card.rank) ?? [];
      suits.push(String(card.suit));
      byRank.set(card.rank, suits);
    }
    for (const [, suits] of byRank) expect(new Set(suits).size).toBe(suits.length);
    expect(publicOf(table).bottomCards?.map((card) => card.rank)).toEqual(publicOf(table).bottom);
  });

  it('出掉的牌花色跟着走：公开的那手与手里的都少掉同一张', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(9) });
    table.join(GUEST);
    table.join({ id: 'c', name: '阿满' });
    table.start('a', 0);
    table.act('a', { move: 'bid', call: true }, 0);

    const before = viewOf(table, 'a');
    const played = before.handCards[0];
    table.act('a', { move: 'play', cards: [played.rank] }, 0);
    const after = viewOf(table, 'a');
    const last = publicOf(table).lastPlay!;
    expect(last.cards).toEqual([played.rank]);
    expect(last.playedCards).toEqual([played]);
    expect(after.handCards.map((card) => card.rank)).toEqual(after.hand);
    expect(after.handCards).toHaveLength(19);
    const stillThere = before.handCards.filter((card) => (
      card.rank !== played.rank || card.suit !== played.suit
    ));
    expect(after.handCards).toEqual(expect.arrayContaining(stillThere));
    expect(after.handCards).not.toContainEqual(played);
  });
});

describe('桌面上的牌留到下一轮', () => {
  it('过牌只清自己的那手；两家都不要就整桌清空', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(9) });
    table.join(GUEST);
    table.join({ id: 'c', name: '阿满' });
    table.start('a', 0);
    table.act('a', { move: 'bid', call: true }, 0);

    table.act('a', { move: 'play', cards: [viewOf(table, 'a').hand[0]] }, 0);
    const afterPlay = publicOf(table);
    expect(afterPlay.plays).toHaveLength(1);
    expect(afterPlay.plays![0].seat).toBe('a');
    expect(afterPlay.plays![0].playedCards).toHaveLength(1);
    expect(afterPlay.passed).toEqual([]);

    table.act('b', { move: 'pass' }, 0);
    const afterPass = publicOf(table);
    expect(afterPass.passed).toEqual(['b']);
    expect(afterPass.plays!.map((play) => play.seat)).toEqual(['a']);

    table.act('c', { move: 'pass' }, 0);
    const fresh = publicOf(table);
    expect(fresh.plays).toEqual([]);
    expect(fresh.passed).toEqual([]);
    expect(viewOf(table, 'a').yourTurn).toBe(true);
  });

  it('再出一手就盖掉自己上一手，别人的不动', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(21) });
    table.join(GUEST);
    table.join({ id: 'c', name: '阿满' });
    table.start('a', 0);
    table.act('a', { move: 'bid', call: true }, 0);

    const first = viewOf(table, 'a').hand[0];
    table.act('a', { move: 'play', cards: [first] }, 0);
    table.act('b', { move: 'pass' }, 0);
    table.act('c', { move: 'pass' }, 0);

    const [second] = viewOf(table, 'a').hand;
    table.act('a', { move: 'play', cards: [second] }, 0);
    const plays = publicOf(table).plays!;
    expect(plays).toHaveLength(1);
    expect(plays[0].cards).toEqual([second]);
  });

  it('先叫地主的位置由开桌时指定，开桌的人不再默认先叫', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(5), firstBidder: 1 });
    table.join(GUEST);
    table.join({ id: 'c', name: '第三位' });
    const step = table.start('a', 0);
    const start = step.events.find((event) => event.type === 'parlor.table.start')!;
    expect(start.text).toContain('小满 先叫地主');
    expect(viewOf(table, 'b').yourTurn).toBe(true);
    expect(viewOf(table, 'a').yourTurn).toBe(false);
    expect(() => table.act('a', { move: 'bid', call: true }, 0)).toThrow('还没轮到你');
    table.act('b', { move: 'bid', call: false }, 0);
    expect(viewOf(table, 'c').yourTurn).toBe(true);
  });

  it('先叫位置越界时回落到 0，不抛出也不抢人', () => {
    const table = new DoudizhuTable({ host: HOST, now: 0, rng: seeded(5), firstBidder: -3 });
    table.join(GUEST);
    table.join({ id: 'c', name: '第三位' });
    const start = table.start('a', 0).events.find((event) => event.type === 'parlor.table.start')!;
    expect(start.text).toContain('阿岚 先叫地主');
    expect(viewOf(table, 'a').yourTurn).toBe(true);
  });
});
