import { expect, it, vi } from 'vitest';
import { nextTick, reactive } from 'vue';
import { AeroplaneTable } from '../../src/gateway/games/aeroplane-table.ts';
import type { AeroplaneSeat } from '../../src/protocol/games/aeroplane-rules.ts';
import { gameComponent } from '../helpers/game-component.ts';

it('飞行棋交棒后标记上一掷并保留行动说明，下一次掷骰更新点数', async () => {
  const die = [3, 6];
  const table = new AeroplaneTable({
    host: { id: 'red', name: '阿红' }, firstSeat: () => 0, rollDie: () => die.shift()!,
  });
  table.join({ id: 'green', name: '阿绿' });
  table.start('red', 1000);

  const game = gameComponent('AeroplaneGame.vue');
  const render = () => game.html({ view: { table: table.public(), priv: null, me: { id: 'spectator' } }, ctx: {} });
  const initial = await render();
  expect(initial).not.toContain('上一掷');
  expect(initial).toContain('aria-label="尚未掷骰"');
  table.act('red', { action: 'roll' }, 1001);
  const waiting = await render();
  expect(waiting.match(/grid-area:pip-/g)).toHaveLength(3);
  expect(waiting).toContain('等待 阿绿 掷骰');
  expect(waiting).toContain('aria-label="上一掷 3 点"');
  expect(waiting).toContain('阿红掷出 3。没有可飞的飞机，换下一位。');

  table.act('green', { action: 'roll' }, 1002);
  const rolled = await render();
  expect(rolled.match(/grid-area:pip-/g)).toHaveLength(6);
  expect(rolled).toContain('aria-label="掷出 6 点"');
  expect(rolled).toContain('阿绿 掷出 6 点，正在选飞机');
  expect(rolled).not.toContain('阿绿掷出 6。');
  expect(rolled).not.toContain('掷出 6 点即可起飞。');
  expect(rolled).not.toContain('上一掷');
  table.act('green', { action: 'move', plane: 1 }, 1003);
  const reroll = await render();
  expect(reroll).toContain('等待 阿绿 掷骰');
  expect(reroll).toContain('aria-label="上一掷 6 点"');
  expect(reroll).toContain('阿绿的 1 号机起飞。再掷一次。');
});

it('只给当手玩家显示认输按钮，认输后清掉棋子并显示实际终局原因', async () => {
  const table = new AeroplaneTable({ host: { id: 'red', name: '阿红' }, firstSeat: () => 0 });
  table.join({ id: 'green', name: '阿绿' });
  table.start('red', 1000);
  const game = gameComponent('AeroplaneGame.vue');
  const render = (id: string) => game.html({ view: { table: table.public(), priv: table.view(id), me: { id } }, ctx: {} });
  expect(await render('red')).toContain('>认输</button>');
  expect(await render('green')).not.toContain('>认输</button>');
  table.act('red', { action: 'resign' }, 1001);
  const ended = await render('green');
  expect(ended).toContain('你赢得本局');
  expect(ended).toContain('其余玩家已认输');
  expect(ended).toContain('>已认输<');
  expect(ended).not.toContain('阿红的 1 号机');
  expect(ended).not.toContain('>认输</button>');
});

function observation(dice: number[], startingPlanes?: number[][]) {
  const table = new AeroplaneTable({
    host: { id: 'red', name: '阿红' }, firstSeat: () => 0, rollDie: () => dice.shift()!,
  });
  table.join({ id: 'green', name: '阿绿' });
  table.start('red', 1000);
  if (startingPlanes) {
    const saved = table.exportState() as { seats: AeroplaneSeat[] };
    startingPlanes.forEach((planes, index) => { saved.seats[index].planes = planes; });
    table.restoreState(saved);
  }
  const snapshot = (revision: number) => ({ ...table.public(), id: 'flight-test', revision });
  const view = reactive({ table: snapshot(10), priv: null, me: { id: '' } });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  const game = gameComponent('AeroplaneGame.vue').logic({ view, ctx: {} });
  return {
    table,
    async poll(revision: number) {
      view.table = snapshot(revision);
      await nextTick();
      return game.state.flights.value as Array<{ key: string; stacked?: boolean; delay: number; duration: number; route: number[][] }>;
    },
    stop() { game.stop(); vi.unstubAllGlobals(); },
  };
}

it('家长观战跨过掷骰快照时仍播放起飞，跨过两手代打时直接同步', async () => {
  const observer = observation([6, 6, 6]);
  try {
    observer.table.act('red', { action: 'roll' }, 1001);
    observer.table.act('red', { action: 'move', plane: 1 }, 1002);
    expect(await observer.poll(12)).toMatchObject([{ key: 'red-0', route: [[2, 2], [1.5, 3.75], [1, 6]] }]);

    observer.table.autoPlay('red', 1003);
    observer.table.autoPlay('red', 1004);
    expect(await observer.poll(14)).toEqual([]);
  } finally {
    observer.stop();
  }
});

it('连续代打的终点折返可与单手同点时直接同步', async () => {
  const observer = observation([6, 4], [[49, 56, 56, 56]]);
  try {
    observer.table.autoPlay('red', 1001);
    observer.table.autoPlay('red', 1002);
    expect(observer.table.public().seats[0].planes[0]).toBe(53);
    expect(await observer.poll(12)).toEqual([]);
  } finally {
    observer.stop();
  }
});

it.each([[3, 'await_roll'], [6, 'await_move']] as const)('一轮观战同时读到走子与下一家掷出 %i 时仍播放上一手', async (die, phase) => {
  const observer = observation([3, die], [[1, -1, -1, -1]]);
  try {
    observer.table.act('red', { action: 'roll' }, 1001);
    expect(await observer.poll(11)).toEqual([]);
    observer.table.act('red', { action: 'move', plane: 1 }, 1002);
    observer.table.act('green', { action: 'roll' }, 1003);
    expect(observer.table.public().phase).toBe(phase);
    expect(await observer.poll(13)).toMatchObject([{ key: 'red-0', route: [[2, 6], [3, 6], [4, 6], [5, 6], [6, 2]] }]);
  } finally {
    observer.stop();
  }
});

it('下一家代打折回原格时仍按两手走子同步', async () => {
  const observer = observation([3, 2], [[1, -1, -1, -1], [55, 56, 56, 56]]);
  try {
    observer.table.act('red', { action: 'roll' }, 1001);
    expect(await observer.poll(11)).toEqual([]);
    observer.table.act('red', { action: 'move', plane: 1 }, 1002);
    const auto = observer.table.autoPlay('green', 1003);
    expect(auto?.events.at(-1)?.data).toMatchObject({ action: 'move', from: 55, to: 55 });
    expect(await observer.poll(13)).toEqual([]);
  } finally {
    observer.stop();
  }
});

it('两架被撞的叠放飞机留在各自的小格直到撞击', async () => {
  const observer = observation([3], [[1, -1, -1, -1], [34, 34, -1, -1]]);
  try {
    observer.table.act('red', { action: 'roll' }, 1001);
    observer.table.act('red', { action: 'move', plane: 1 }, 1002);
    const [attacker, first, second] = await observer.poll(12);
    expect([first, second]).toMatchObject([{ key: 'green-0', stacked: true }, { key: 'green-1', stacked: true }]);
    expect([first.route[0], second.route[0]]).toEqual([[5.75, 1.75], [6.25, 1.75]]);
    expect(first.delay).toBe(attacker.duration);
    expect(second.delay).toBeGreaterThan(first.delay);
  } finally {
    observer.stop();
  }
});
