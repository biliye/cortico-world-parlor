import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { GO_COO_MS, GO_MAX_PLIES, GO_POINTS, GO_SIZE, indexOf, opposite, positionKey, scoreGo, suggestGo, tryPlace, type GoColor } from '../../src/protocol/games/go-rules.ts';
import { GoTable } from '../../src/gateway/games/go-table.ts';
import { gameById } from '../../src/gateway/games/registry.ts';
import { gameActionBody, gameActions } from '../../src/protocol/game-api.ts';
import { compactGameResult } from '../../src/world-render.ts';
import { gameComponent } from '../helpers/game-component.ts';

const black = { id: 'black', name: '黑方', kind: 'pet' as const };
const white = { id: 'white', name: '白方', kind: 'human' as const };
const now = 1_000;

function started() {
  const table = new GoTable(black);
  table.join(white);
  table.start(black.id, now);
  return table;
}

function place(table: GoTable, row: number, col: number) {
  return table.act(table.public().turn!, { action: 'place', row, col }, now);
}

function boardWithLead(leadingColor: GoColor, leadingStones: number): number[] {
  const board = Array<number>(GO_POINTS).fill(0);
  board.fill(leadingColor, 0, leadingStones);
  board[indexOf({ row: 8, col: 4 })] = opposite(leadingColor);
  return board;
}

function hintFor(board: number[], color: GoColor, plies = 41, previousPass = true) {
  return suggestGo(board, color, new Set([positionKey(board)]), plies, previousPass);
}

describe('9 路围棋', () => {
  it('提子后才能判断自杀，恢复后仍然禁止重复盘面', () => {
    const table = started();
    for (const [row, col] of [[0, 1], [1, 1], [1, 0], [0, 2], [2, 1], [2, 2], [8, 8], [1, 3]]) place(table, row, col);
    expect(() => place(table, 0, 1)).toThrow('已有棋子');
    place(table, 1, 2);
    expect(table.public()).toMatchObject({ plies: 9, captures: { 1: 1, 2: 0 } });
    expect(table.public().board[10]).toBe(0);
    const restored = new GoTable(black);
    restored.restoreState(JSON.parse(JSON.stringify(table.exportState())));
    expect(restored.public()).toEqual(table.public());
    expect(() => place(restored, 1, 1)).toThrow('重复');
    place(restored, 8, 6);
    place(restored, 7, 8);
    place(restored, 1, 1);
    expect(restored.public().captures[2]).toBe(1);
  });

  it('禁止无气落子，盘面和回合保持不变', () => {
    const table = started();
    place(table, 0, 1);
    place(table, 8, 8);
    place(table, 1, 0);
    const before = table.exportState();
    expect(() => place(table, 0, 0)).toThrow('无气');
    expect(table.exportState()).toEqual(before);
  });

  it('只归属单色围住的空点，连续两次停着结算和恢复一致', () => {
    const table = started();
    place(table, 0, 1);
    place(table, 8, 8);
    place(table, 1, 0);
    expect(table.act(white.id, { action: 'pass' }, now).ended).toBeUndefined();
    expect(table.act(black.id, { action: 'pass' }, now)).toMatchObject({ ended: true, seatResults: null });
    expect(table.public()).toMatchObject({ winner: white.id, cause: 'score', score: { black: 3, white: 1, whiteTotal: 8.5 } });
    const restored = new GoTable(black);
    restored.restoreState(table.exportState());
    expect(restored.public()).toEqual(table.public());
  });

  it('白方停着后，落后黑方采纳停着建议或超时时都按盘面结算', () => {
    const table = started();
    place(table, 8, 4);
    for (let index = 0; index < 25; index++) {
      if (index > 0) table.act(black.id, { action: 'pass' }, now);
      place(table, Math.floor(index / GO_SIZE), index % GO_SIZE);
    }
    place(table, 8, 3);
    expect(table.act(white.id, { action: 'pass' }, now).ended).toBeUndefined();
    const { board, plies } = table.public();
    expect(hintFor(board, 1, plies, false).point).toEqual(expect.any(Object));
    expect(table.view(black.id)?.hint).toMatchObject({ point: null, reason: expect.stringContaining('落后') });
    expect(table.turnNotification(black.id, 'table-1', 4)?.text).toContain('建议停着');
    const timedOut = new GoTable(black);
    timedOut.restoreState(table.exportState());
    expect(timedOut.tick(now + GO_COO_MS)?.ended).toBe(true);
    expect(table.act(black.id, { action: 'play_hint' }, now).ended).toBe(true);
    const result = { winner: white.id, cause: 'score', score: { black: 2, whiteTotal: 32.5 } };
    expect(table.public()).toMatchObject(result);
    expect(timedOut.public()).toMatchObject(result);
  });

  it.each([
    { leading: 2, stones: 23, deficit: 29.5, pass: false },
    { leading: 2, stones: 24, deficit: 30.5, pass: true },
    { leading: 1, stones: 38, deficit: 29.5, pass: false },
    { leading: 1, stones: 39, deficit: 30.5, pass: true },
  ] as const)('领先方 $leading、分差 $deficit 时，落后方建议停着为 $pass', ({ leading, stones, deficit, pass }) => {
    const board = boardWithLead(leading, stones);
    const { black, whiteTotal } = scoreGo(board);
    expect(Math.abs(black - whiteTotal)).toBe(deficit);
    expect(hintFor(board, opposite(leading)).point).toEqual(pass ? null : expect.any(Object));
  });

  it('大幅落后时仍须下满半盘且对方先停着，领先方后半盘仍可停着', () => {
    const board = boardWithLead(2, 24);
    expect(hintFor(board, 1, 40).point).toEqual(expect.any(Object));
    expect(hintFor(board, 1, 41, false).point).toEqual(expect.any(Object));
    expect(hintFor(board, 2).point).toBeNull();
  });

  it.each([
    { target: 2, reason: '提 1 子' },
    { target: 1, reason: '给 1 颗被打吃的棋子增气' },
  ] as const)('大幅落后且对方停着后仍优先$reason', ({ target, reason }) => {
    const board = boardWithLead(2, 45);
    board[indexOf({ row: 6, col: 3 })] = target;
    for (const [row, col] of [[5, 3], [6, 2], [7, 3]]) board[indexOf({ row, col })] = opposite(target);
    expect(hintFor(board, 1)).toEqual({ point: { row: 6, col: 4 }, reason });
  });

  it.each([
    { blackLine: '111101111', blackScore: 26, attackCol: 4 },
    { blackLine: '011111111', blackScore: 11, attackCol: 0 },
  ])('大幅落后时仍在 (6,$attackCol) 叫吃，保留翻盘机会', ({ blackLine, blackScore, attackCol }) => {
    const board = Array.from([
      '222222222',
      '222222222',
      '222202222',
      '222222222',
      '222222222',
      '222222222',
      blackLine,
      '000111000',
      '000000000',
    ].join(''), Number);
    expect(scoreGo(board)).toMatchObject({ black: blackScore, whiteTotal: 61.5 });
    const seen = new Set([positionKey(board)]);
    const attack = { row: 6, col: attackCol };
    expect(suggestGo(board, 1, seen, 108, true).point).toEqual(attack);
    expect(suggestGo(board, 1, seen, GO_MAX_PLIES - 3, true).point).toEqual(attack);
    expect(suggestGo(board, 1, seen, GO_MAX_PLIES - 2, true).point).toBeNull();
    const afterAttack = tryPlace(board, indexOf(attack), 1, seen);
    if (afterAttack.error !== undefined) throw new Error(afterAttack.error);
    expect(afterAttack.captured).toHaveLength(0);
    seen.add(afterAttack.key);

    const capture = { row: 2, col: 4 };
    expect(suggestGo(afterAttack.board, 1, seen, 110, true).point).toEqual(capture);
    const afterCapture = tryPlace(afterAttack.board, indexOf(capture), 1, seen);
    if (afterCapture.error !== undefined) throw new Error(afterCapture.error);
    expect(afterCapture.captured).toHaveLength(53);
    expect(scoreGo(afterCapture.board)).toMatchObject({ black: 81, whiteTotal: 7.5 });
    seen.add(afterCapture.key);
    expect(suggestGo(board, 1, seen, 108, true).point).toBeNull();
  });

  it('大幅落后时会连续紧气，保留提掉三气棋块的机会', () => {
    const board = Array.from([
      '222222222',
      '222222222',
      '222202222',
      '222222222',
      '222222222',
      '222222222',
      '110101111',
      '011111000',
      '000000000',
    ].join(''), Number);
    expect(scoreGo(board)).toMatchObject({ black: 25, whiteTotal: 61.5 });
    const seen = new Set([positionKey(board)]);
    const first = { row: 6, col: 2 };
    const second = { row: 6, col: 4 };
    const capture = { row: 2, col: 4 };
    expect(suggestGo(board, 1, seen, 108, true).point).toEqual(first);
    expect(suggestGo(board, 1, seen, GO_MAX_PLIES - 5, true).point).toEqual(first);
    expect(suggestGo(board, 1, seen, GO_MAX_PLIES - 4, true).point).toBeNull();

    const afterFirst = tryPlace(board, indexOf(first), 1, seen);
    if (afterFirst.error !== undefined) throw new Error(afterFirst.error);
    seen.add(afterFirst.key);
    expect(suggestGo(afterFirst.board, 1, seen, 110, true).point).toEqual(second);
    const afterSecond = tryPlace(afterFirst.board, indexOf(second), 1, seen);
    if (afterSecond.error !== undefined) throw new Error(afterSecond.error);
    const captureSeen = new Set([...seen, afterSecond.key]);
    expect(suggestGo(afterSecond.board, 1, captureSeen, 112, true).point).toEqual(capture);
    const afterCapture = tryPlace(afterSecond.board, indexOf(capture), 1, captureSeen);
    if (afterCapture.error !== undefined) throw new Error(afterCapture.error);
    expect(afterCapture.captured).toHaveLength(53);
    expect(scoreGo(afterCapture.board)).toMatchObject({ black: 81, whiteTotal: 7.5 });
    const repeated = new Set([positionKey(board), afterCapture.key]);
    expect(suggestGo(board, 1, repeated, 108, true).point).toBeNull();

    const afterWhiteReply = tryPlace(afterFirst.board, indexOf(second), 2, seen);
    if (afterWhiteReply.error !== undefined) throw new Error(afterWhiteReply.error);
    const replySeen = new Set([...seen, afterWhiteReply.key]);
    expect(suggestGo(afterWhiteReply.board, 1, replySeen, 110, false).point).toEqual(capture);
    const afterReplyCapture = tryPlace(afterWhiteReply.board, indexOf(capture), 1, replySeen);
    if (afterReplyCapture.error !== undefined) throw new Error(afterReplyCapture.error);
    expect(afterReplyCapture.captured).toHaveLength(54);
  });

  it('大幅落后时仍可停着，叫吃后提一子也无法翻盘', () => {
    const board = boardWithLead(2, 45);
    board[indexOf({ row: 8, col: 3 })] = 1;
    board[indexOf({ row: 7, col: 2 })] = 1;
    board[indexOf({ row: 7, col: 3 })] = 2;
    const seen = new Set([positionKey(board)]);
    const afterAttack = tryPlace(board, indexOf({ row: 6, col: 3 }), 1, seen);
    if (afterAttack.error !== undefined) throw new Error(afterAttack.error);
    expect(afterAttack.group.liberties.size).toBeGreaterThan(1);
    const afterCapture = tryPlace(afterAttack.board, indexOf({ row: 7, col: 4 }), 1, new Set([...seen, afterAttack.key]));
    if (afterCapture.error !== undefined) throw new Error(afterCapture.error);
    expect(afterCapture.captured).toHaveLength(1);
    expect(scoreGo(afterCapture.board)).toMatchObject({ black: 6, whiteTotal: 52.5 });
    expect(suggestGo(board, 1, seen, 108, true).point).toBeNull();
  });

  it('第二席可执黑，超时走建议，随后认输可以恢复', () => {
    const waiting = new GoTable(white, undefined, 1);
    const table = new GoTable(white);
    table.restoreState(waiting.exportState());
    table.join(black);
    expect(table.start(white.id, now).views).toEqual([black.id]);
    const expected = table.view(black.id)!.hint!.point;
    expect(expected).not.toBeNull();
    expect(table.nextWakeAt()).toBe(now + 60_000);
    expect(table.tick(now + 59_999)).toBeNull();
    expect(() => table.act(black.id, { action: 'play_hint' }, now + 60_000)).toThrow('超时');
    expect(table.tick(now + 60_000)?.views).toEqual([white.id]);
    expect(table.public()).toMatchObject({ last: { point: expected }, deadline: now + 240_000 });
    table.act(white.id, { action: 'resign' }, now + 60_001);
    const restored = new GoTable(white);
    restored.restoreState(table.exportState());
    expect(restored.public()).toMatchObject({ winner: black.id, cause: 'resign' });
  });

  it('通知包含可执行动作，查询完整盘面时只序列化一次棋盘', () => {
    const table = started();
    const game = gameById('go')!;
    const notification = table.turnNotification(black.id, 'table-1', 4)!;
    expect(notification.view).not.toHaveProperty('board');
    expect(notification.view).toMatchObject({ color: 1, turnNo: 1, deadline: now + 60_000 });
    expect(table.turnNotification(white.id, 'table-1', 4)).toBeNull();
    const command = JSON.parse(notification.text.split('parlor_game_action ')[1]);
    expect(command).toEqual({ table: 'table-1', revision: 4, action: 'play_hint', params: {} });
    const hint = table.view(black.id)!.hint;
    const result = compactGameResult({
      table: { ...table.public(), id: 'table-1', revision: 4 },
      tablePrivate: { ...table.view(black.id), tableId: 'table-1', revision: 4 },
      availableActions: gameActions(game),
    });
    expect(result.tablePrivate).toMatchObject({ hint, canAct: true });
    expect(result.tablePrivate).not.toHaveProperty('board');
    expect(result.table).toMatchObject({ board: expect.stringContaining('.........\n.........') });
    expect(result.actionHelp).toBe(game.action.description);
    expect(result.availableActions).toMatchObject([{ action: 'place' }, { action: 'play_hint' }, { action: 'pass' }, { action: 'resign' }]);
    expect(() => gameActionBody(game, 'place', { row: 1 })).toThrow('row 和 col');
    expect(() => gameActionBody(game, 'play_hint', { row: 1 })).toThrow('params 为 {}');
    table.act(black.id, game.toAction(gameActionBody(game, command.action, command.params)), now);
    expect(table.public().last?.point).toEqual(hint!.point);
  });

  it('网页给当前玩家 81 个交点，提交确认的坐标，旁观者没有动作按钮', async () => {
    const component = gameComponent('GoGame.vue');
    const table = started();
    const act = vi.fn(async () => true);
    const props = { view: { table: table.public(), priv: table.view(black.id), me: black }, ctx: { act } };
    const html = await component.html(props);
    expect(html.match(/class="go-point"/g)).toHaveLength(81);
    expect(html).toContain('确认落子');
    const { state, stop } = component.logic(props);
    try {
      state.selected.value = 42;
      await state.submit('place');
      expect(act).toHaveBeenCalledWith({ type: 'go_action', action: 'place', row: 4, col: 6 });
    } finally {
      stop();
    }
    const watched = await component.html({ ...props, view: { ...props.view, me: { id: '' }, priv: null } });
    expect(watched).toContain('观战');
    expect(watched).not.toContain('确认落子');
    expect(watched.match(/<button[^>]*disabled/g)).toHaveLength(81);
  });

  it('观战时显示认输玩家的名字', async () => {
    const table = started();
    table.act(black.id, { action: 'resign' }, now);
    const component = gameComponent('GoGame.vue');
    const view = { table: table.public(), priv: null, me: { id: 'spectator' } };
    const html = await component.html({ view, ctx: {} });
    expect(html).toContain('白方 获胜');
    expect(html).toContain('黑方 认输');
    expect(html).not.toContain('对手认输');
  });

  it.each([black, { id: 'spectator', name: '旁观者' }])('隔离桌对 $name 显示提示且不挂棋盘', async (viewer) => {
    const componentFor = vi.fn();
    const component = gameComponent('../GameHost.vue', {
      '../stores/parlor.ts': {
        activeTable: ref({ game: 'go', status: 'playing', host: black.id, frozen: true, text: '围棋桌恢复失败，已经隔离' }),
        snapshot: ref({ seat: viewer }),
      },
      '../lib/games.ts': { gameOf: () => ({ endScreen: true }) },
      '../lib/game-components.ts': { componentFor },
      '../stores/chat.ts': {},
      '../stores/ui.ts': {},
      '../stores/view.ts': {},
    });
    const html = await component.html({});
    expect(html).toContain('牌桌已暂停');
    expect(html).toContain('围棋桌恢复失败，已经隔离');
    expect(html).toContain('返回客厅');
    expect(componentFor).not.toHaveBeenCalled();
  });
});
