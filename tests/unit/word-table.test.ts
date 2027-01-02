import { describe, expect, it } from 'vitest';
import { WordTable } from '../../src/gateway/games/word-table.ts';
import { gameActionBody } from '../../src/protocol/game-api.ts';
import { STORY_CHAIN, TWENTY_QUESTIONS, type WordGame } from '../../src/protocol/games/word-games.ts';

const host = { id: 'a', name: '甲' };
function setup(game: WordGame, size = 3) {
  const t = new WordTable(game, host, 100);
  for (const id of 'bcdef'.slice(0, size-1)) t.join({ id, name: id });
  t.start('a', 0);
  return t;
}
function restore(t: WordTable) {
  const next = new WordTable(t.game, host, 100);
  next.restoreState(JSON.parse(JSON.stringify(t.exportState())));
  expect(next.public()).toEqual(t.public());
  return next;
}
const play = (t: WordTable, move: string, text?: string) => {
  const { turn, turnNo } = t.public();
  return t.act(turn!, { move, turnNo, text }, 5);
};

describe('文字桌', () => {
  it.each(['story-chain', 'twenty-questions'] as const)('%s 开桌、退席、人数和权限', game => {
    const t = new WordTable(game, host);
    expect(() => t.start('a', 0)).toThrow(/至少/);
    expect(t.view('x')).toBeNull();
    t.join({ id: 'b', name: '乙' });
    expect(() => t.join(host)).toThrow();
    expect(() => t.leave('a')).toThrow();
    expect(() => t.start('b', 0)).toThrow();
    t.leave('b');
    expect(restore(t).seatIds()).toEqual(['a']);
    const full = setup(game, 6);
    expect(() => full.leave('b')).toThrow();
    expect(() => full.act('b', { turnNo: 1, move: 'pass' }, 1)).toThrow(/轮到/);
    expect(() => full.act('a', { turnNo: 2, move: 'pass' }, 1)).toThrow(/换手/);
    expect(() => full.act('a', { turnNo: 1, move: 'pass' }, 100)).toThrow(/换手/);
  });

  it('三行一段，留白和超时轮转，跨段、存档、托管和终局全文一致', () => {
    let t = setup('story-chain', 4);
    play(t, 'write', '  下雨了。 ');
    expect(t.tick(104)).toBeNull();
    expect(t.tick(105)?.views).toEqual(['c']);
    play(t, 'pass');
    t = restore(t);
    expect(t.public().turn).toBe('d');
    expect(t.autoPlay('a', 120)).toBeNull();
    expect(t.autoPlay('d', 5)?.views).toEqual(['a']);
    expect(t.seatIds().map(id => t.hasActivity(id))).toEqual([true, false, false, false]);
    for (let i=5; i<9; i++) play(t, 'write', '第' + i + '句');
    expect(play(t, 'write', '雨停了。')).toMatchObject({ ended: true, seatResults: null });
    const done = restore(t);
    expect(done.public().entries.map(x => x.text)).toEqual(['下雨了。', undefined, undefined, undefined,
      '第5句', '第6句', '第7句', '第8句', '雨停了。']);
    expect(done.nextWakeAt()).toBeUndefined();
    expect(done.tick(999)).toBeNull();
  });

  it('只向主持人投影谜底，重启后回答者和截止时间保持正确，错误猜测换人', () => {
    let t = setup('twenty-questions');
    const secret = 'Ａ杯';
    const start = play(t, 'secret', secret);
    expect(JSON.stringify([start, t.public(), t.view('b'), t.privateText('b')])).not.toContain(secret);
    expect(() => play(t, 'secret', 'B')).toThrow();
    play(t, 'ask', '是容器吗？');
    t = restore(t);
    t.rearm(1000, 900, 50);
    expect(t.nextWakeAt()).toBe(1050);
    expect(t.view('a')).toMatchObject({ secret, moves: ['yes','no'] });
    expect(() => play(t, 'yes', '多余')).toThrow();
    play(t, 'yes');
    expect(t.public().turn).toBe('c');
    play(t, 'guess', '茶壶');
    expect(t.public().turn).toBe('b');
    expect(play(t, 'guess', 'a 杯').ended).toBe(true);
    expect(restore(t).public()).toMatchObject({ winners: ['b'], answer: secret });
  });

  it('出题超时流局，问题未答不假定为否，最后一问等桌主答完', () => {
    const idle = setup('twenty-questions');
    expect(idle.tick(100)).toMatchObject({ ended: true, events: [{ ratingExcluded: true }] });
    expect(idle.hasActivity('a')).toBe(false);
    expect(restore(idle).public()).not.toHaveProperty('answer');
    const t = setup('twenty-questions');
    play(t, 'secret', '猫');
    play(t, 'ask', '会飞吗');
    expect(t.tick(105)?.views).toEqual(['c']);
    expect(t.public().entries[0].result).toBe('timeout');
    for (let i=1; i<19; i++) play(t, 'pass');
    expect(play(t, 'ask', '是鱼吗').ended).toBeFalsy();
    expect(t.public().turn).toBe('a');
    expect(play(t, 'no').ended).toBe(true);
    expect(restore(t).public()).toMatchObject({ answer: '猫', winners: ['a'] });
  });

  it('第 20 次猜中仍然赢，最大步数的存档可恢复', () => {
    const t = setup('twenty-questions', 2);
    play(t, 'secret', '猫');
    for (let i=0; i<19; i++) { play(t, 'ask', '能飞吗'); play(t, 'no'); }
    play(t, 'guess', '猫');
    expect(restore(t).public().winners).toEqual(['b']);
    const max = setup('twenty-questions', 2);
    play(max, 'secret', '猫');
    for (let i=0; i<20; i++) { play(max, 'ask', '能飞吗'); play(max, 'no'); }
    expect(restore(max).public().winners).toEqual(['a']);
  });

  it('拒绝只有格式、组合和填充字符的谜底或猜测，保留正常组合表情', () => {
    const t = setup('twenty-questions', 2);
    const emoji = '👩‍💻';
    for (const move of ['secret', 'guess']) {
      const before = t.exportState();
      for (const text of ['\uFE0F', '\u3164', '\u2800', ' \u034F\u200B\u0301', '\u115F']) {
        expect(() => play(t, move, text)).toThrow(/有效文字/);
        expect(() => gameActionBody(TWENTY_QUESTIONS, move, { text, turnNo: t.public().turnNo })).toThrow(/有效文字/);
      }
      expect(t.exportState()).toEqual(before);
      play(t, move, emoji);
    }
    expect(restore(t).public()).toMatchObject({ answer: emoji, winners: ['b'], entries: [{ text: emoji }] });
  });

  it.each([
    ['👩‍💻', '👩💻'],
    ['🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}', '🏴'],
  ])('保留组合表情的连接符和旗帜标签，%s 与 %s 不等价', (secret, guess) => {
    const t = setup('twenty-questions', 2);
    play(t, 'secret', secret);
    play(t, 'guess', guess);
    expect(t.public().entries[0].result).toBe('wrong');
    expect(play(t, 'guess', secret).ended).toBe(true);
  });

  it.each([['茶\u200B壶', '茶壶'], ['茶壶', '茶\u200B壶'], ['Ａ\u2060 杯', 'a杯'],
    ['café', 'CAFE\u200B\u0301']])('比对谜底 %s 与猜测 %s 时忽略不可见间隔', (secret, guess) => {
    const t = setup('twenty-questions', 2);
    play(t, 'secret', secret);
    const result = play(restore(t), 'guess', guess);
    expect(result.events.at(-1)?.data?.winners).toEqual(['b']);
    expect(result.events.at(-1)?.ratingExcluded).toBeUndefined();
  });

  it('旧快照不改判过去的猜测，续局用新规则，重复恢复保持结果', () => {
    const t = setup('twenty-questions', 2);
    const old = { ...t.exportState(), legacySteps: undefined,
      steps: [{ move: 'secret', text: '茶\u200B壶' }, { move: 'guess', text: '茶壶' }] };
    t.restoreState(JSON.parse(JSON.stringify(old)));
    expect(t.public().entries[0].result).toBe('wrong');
    expect(() => play(t, 'guess', '\uFE0F')).toThrow();
    play(t, 'guess', '茶壶');
    expect(restore(t).public()).toMatchObject({ winners: ['b'], entries: [{ result: 'wrong' }, { result: 'correct' }] });
    expect(() => t.restoreState({ ...old, legacySteps: 3 })).toThrow();
    t.restoreState({ ...old, steps: [{ move: 'secret', text: '\uFE0F' }] });
    expect(restore(t).public().turn).toBe('b');
  });

  it('协议和引擎分别拒绝缺字、超长、换行和错阶段，不改变原状态', () => {
    const t = setup('story-chain');
    const before = t.exportState();
    for (const text of ['', ' \n', '甲\n乙', '甲'.repeat(101), '\u0000', '\ud800', '\u200b']) {
      expect(() => play(t, 'write', text)).toThrow();
      expect(() => gameActionBody(STORY_CHAIN, 'write', { text, turnNo: 1 })).toThrow();
    }
    expect(() => gameActionBody(TWENTY_QUESTIONS, 'secret', { turnNo: 1 })).toThrow();
    expect(() => play(t, 'guess', '答案')).toThrow();
    for (const patch of [{ version: 2 }, { seats: [host,host] }, { status: 'ended' },
      { steps: [{ move: 'secret', text: '答案' }] }, { deadline: 0 }]) {
      expect(() => t.restoreState({ ...before, ...patch })).toThrow();
    }
    expect(t.exportState()).toEqual(before);
  });
});
