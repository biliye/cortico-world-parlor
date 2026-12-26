import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick, reactive } from 'vue';
import { gameComponent, sourceFunction } from '../helpers/game-component.ts';
import { gameActionBody, gomokuPlacementGuide } from '../../src/protocol/game-api.ts';
import { gameSpecById } from '../../src/protocol/game-specs.ts';

describe('通用游戏动作误用引导', () => {
  const target = {
    id: 't1', game: 'gomoku', label: '五子棋', status: 'playing', host: 'a', turn: 'a', revision: 3, text: '',
  } as const;
  it.each(['roll', 'stand', 'bid', 'play', 'pass'])('五子棋当手误用 %s 时，无盘面也给出绑定本桌和版本的天元示例', action => {
    expect(() => gameActionBody(gameSpecById('gomoku')!, action, {}, { target, seatId: 'a' }))
      .toThrow('parlor_game_action {"table":"t1","revision":3,"action":"place","params":{"row":7,"col":7}}');
  });

  it('不能确认可落子时不提供动作，避免 World 默认回到本人桌', () => {
    for (const overrides of [{ revision: undefined }, { id: undefined }, { frozen: true }, { board: Array(225).fill(1) }]) {
      const guide = gomokuPlacementGuide({ target: { ...target, ...overrides }, seatId: 'a' });
      expect(guide).toContain('parlor_game_info');
      expect(guide).not.toContain('parlor_game_action');
    }
    expect(() => gameActionBody(gameSpecById('gomoku')!, 'roll', {})).toThrow('parlor_game_info');
  });

  it('其他游戏保留未知动作提示，五子棋合法动作仍校验参数', () => {
    expect(() => gameActionBody(gameSpecById('dice')!, 'bid', {})).toThrow('未知动作 bid；先查询游戏动作说明');
    expect(() => gameActionBody(gameSpecById('gomoku')!, 'place', { row: 15, col: 0 })).toThrow('params.row');
  });
});

const werewolf = gameComponent('WerewolfGame.vue');
const ddz = gameComponent('DdzGame.vue');
const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).forEach((stop) => stop()); vi.unstubAllGlobals(); });

function fixture(game = 'werewolf'): any {
  return reactive({
    table: {
      tableId: 't1', status: 'playing', phase: 'night', game, day: 1,
      seats: [1, 2, 3, 4].map((n) => ({ id: `s${n}`, name: `玩家${n}`, seatNo: n, alive: true, kind: 'human' })),
    },
    priv: { role: 'wolf', canAct: true, myMove: 'wolf_kill', windowId: 'w1', hand: ['3', '4'], yourTurn: true },
    me: { id: 's1', name: '玩家1' }, seats: [], names: new Map(), classes: new Map(), online: [], now: 0,
  });
}
function context(act = vi.fn().mockResolvedValue(null)): any {
  return { act, toast: vi.fn(), serverNow: () => 0 };
}
function logic(component: typeof werewolf, view: any, ctx: any) {
  const instance = component.logic({ view, ctx });
  cleanup.push(instance.stop);
  return instance.state;
}

describe('W1/E1：未发出或失败的动作保留输入', () => {
  it('store 忙闸门返回 null 并明确提示未发送', async () => {
    const toast = vi.fn();
    const act = sourceFunction('web-src/stores/parlor-table.ts', 'act', { flow: { acting: true, switching: false }, roomTransition: { value: null }, state: { busy: true }, showToast: toast });
    expect(await act({ type: 'werewolf_action', move: 'speak' })).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('尚未发送'), 'bad');
  });

  it.each([null, false, 'reject', { seq: 3 }])('狼人杀仅成功回执清草稿：%j', async (receipt) => {
    const storage = new Map<string, string>();
    vi.stubGlobal('location', { host: 'local.test' });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    const ctx = context(receipt === 'reject' ? vi.fn().mockRejectedValue(new Error('409')) : vi.fn().mockResolvedValue(receipt));
    const state = logic(werewolf, fixture(), ctx);
    state.draftText.speech = '保留发言';
    state.saveDraft('speech', '保留发言');
    state.sendSpeech();
    await vi.waitFor(() => expect(ctx.act).toHaveBeenCalledTimes(1));
    await nextTick();
    const sent = !!receipt && receipt !== 'reject';
    expect(state.draftText.speech).toBe(sent ? '' : '保留发言');
    expect(storage.size).toBe(sent ? 0 : 1);
  });

  it.each(['sendPlay', 'sendPass', 'sendBid'])('斗地主 %s 失败/忙时保留选牌，成功才清', async (action) => {
    for (const receipt of [null, false, 'reject', { seq: 3 }]) {
      const ctx = context(receipt === 'reject' ? vi.fn().mockRejectedValue(new Error('409')) : vi.fn().mockResolvedValue(receipt));
      const state = logic(ddz, fixture('ddz'), ctx);
      state.toggleCard(0);
      state[action](true);
      await nextTick(); await nextTick();
      expect(state.selection.value.size).toBe(receipt && receipt !== 'reject' ? 0 : 1);
    }
  });

  it('旧请求成功不会清除等待期间重新选择的牌', async () => {
    let done!: (value: unknown) => void;
    const state = logic(ddz, fixture('ddz'), context(vi.fn(() => new Promise((resolve) => { done = resolve; }))));
    state.toggleCard(0);
    state.sendPlay();
    state.toggleCard(1);
    done({ seq: 3 });
    await nextTick(); await nextTick();
    expect([...state.selection.value]).toEqual([0, 1]);
  });
});

describe('W2/W3：选人生命周期与刀票独立状态', () => {
  it('同窗口刷新保留选择，新窗口、阶段、桌或身份变化则清除', async () => {
    const view = fixture();
    const state = logic(werewolf, view, context());
    for (const change of [
      () => { view.priv.windowId = 'w2'; },
      () => { view.table.phase = 'vote'; },
      () => { view.table.tableId = 't2'; },
      () => { view.me.id = 's2'; },
    ]) {
      state.votePick.value = { target: 3 };
      state.inspectPick.value = 3;
      state.poisonPick.value = 3;
      state.shootPick.value = 3;
      state.wolfKillPick.value = 3;
      view.priv = { ...view.priv };
      view.table = { ...view.table, seats: [...view.table.seats] };
      await nextTick();
      expect(state.wolfKillPick.value).toBe(3);
      change();
      await nextTick();
      for (const field of ['votePick', 'inspectPick', 'poisonPick', 'shootPick', 'wolfKillPick']) expect(state[field].value).toBeNull();
    }
  });

  it('重复点击取消刀票，刀票与猎枪互不占用', () => {
    const state = logic(werewolf, fixture(), context());
    state.shootPick.value = 4;
    state.pickTarget(3);
    expect(state.wolfKillPick.value).toBe(3);
    expect(state.shootPick.value).toBe(4);
    state.pickTarget(3);
    expect(state.wolfKillPick.value).toBeNull();
  });
});

describe('W4：真实 Vue 模板的狼队面板', () => {
  it('出局狼人不呈现旧服务器仍下发的后续狼队信息', async () => {
    const view = fixture();
    Object.assign(view.priv, {
      alive: false, canAct: false, myMove: null,
      wolfChat: [{ seatNo: 2, name: '同伴', text: '出局后的新暗号' }],
      killVotes: [{ seatNo: 2, target: 3 }], lockedKill: 3,
    });
    const html = await werewolf.html({ view, ctx: context() });
    expect(html).not.toContain('wf-wolf-info');
    expect(html).not.toContain('出局后的新暗号');
  });
  it.each(['wolf_chat', 'wolf_kill', null])('动作槽 %s 时私信息均可读', async (myMove) => {
    const view = fixture();
    Object.assign(view.priv, {
      myMove, canAct: !!myMove, wolfChat: [{ seatNo: 2, name: '同伴', text: '狼队暗号' }],
      killVotes: [{ seatNo: 2, target: 3 }], lockedKill: 3,
    });
    const html = await werewolf.html({ view, ctx: context() });
    expect(html).toContain('狼队暗号');
    expect(html).toContain('已交刀票');
    expect(html).toContain('今夜锁定刀口');
  });

  it('非狼/旁观者不渲染狼队信息，新夜无数据不残留上一夜', async () => {
    for (const role of ['seer', undefined, 'wolf']) {
      const view = fixture();
      Object.assign(view.priv, { role, myMove: null, canAct: false });
      if (role !== 'wolf') Object.assign(view.priv, { wolfChat: [{ seatNo: 2, text: '秘密' }], killVotes: [{ seatNo: 2, target: 3 }], lockedKill: 3 });
      const html = await werewolf.html({ view, ctx: context() });
      expect(html).not.toContain('wf-wolf-info');
      expect(html).not.toContain('秘密');
    }
  });
});

describe('快局大富翁音效', () => {
  const assets = '../../assets/monopoly-neighborhood/';
  const monopoly = gameComponent('Monopoly2dGame.vue', Object.fromEntries(
    ['monopoly-neighborhood.webp', 'monopoly-icons.svg', 'monopoly-roll.mp3', 'monopoly-buy.mp3']
      .map((asset) => [assets + asset, '/play/assets/vue/vue-' + asset]),
  ));

  function setupAct(act: ReturnType<typeof vi.fn>, enabled = true) {
    const sound = {
      resume: vi.fn(),
      start: vi.fn(),
      decode: vi.fn().mockResolvedValue({ duration: 0.4 }),
      fetch: vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }),
    };
    vi.stubGlobal('localStorage', { getItem: () => enabled ? 'on' : 'off', setItem: vi.fn() });
    vi.stubGlobal('fetch', sound.fetch);
    vi.stubGlobal('AudioContext', class {
      state = 'suspended';
      destination = {};
      resume() {
        sound.resume();
        this.state = 'running';
        return Promise.resolve();
      }
      createGain() { return { gain: { value: 0 }, connect: vi.fn() }; }
      createBufferSource() { return { buffer: null, connect: vi.fn(), start: sound.start }; }
      decodeAudioData = sound.decode;
    });
    const { state, stop } = monopoly.logic({
      view: {
        table: { tableId: 't1', game: 'monopoly2d', status: 'playing', turnNo: 1 },
        priv: { canAct: true, turnNo: 1, moves: ['roll'] },
        me: { id: 'a', name: '阿岚' },
      },
      ctx: { act },
    });
    cleanup.push(stop);
    return { state, ...sound };
  }

  it('点击先解锁，成功回执后才播放整段解码的音效', async () => {
    let success!: (receipt: unknown) => void;
    const receipt = new Promise((resolve) => { success = resolve; });
    const act = vi.fn(() => receipt);
    const audio = setupAct(act);

    audio.state.send('roll');
    expect(audio.resume).toHaveBeenCalledOnce();
    expect(audio.resume.mock.invocationCallOrder[0]).toBeLessThan(act.mock.invocationCallOrder[0]);
    expect(audio.fetch).toHaveBeenCalledWith('/play/assets/vue/vue-monopoly-roll.mp3');
    await vi.waitFor(() => expect(audio.decode).toHaveBeenCalledOnce());
    expect(audio.start).not.toHaveBeenCalled();

    success({ seq: 1 });
    await vi.waitFor(() => expect(audio.start).toHaveBeenCalledOnce());
  });

  it.each(['rejected', 'not-sent', 'muted-before-receipt', 'muted-at-click'])('动作无有效播放时保持安静（%s）', async (scenario) => {
    let finish!: (result: unknown) => void;
    let fail!: (error: Error) => void;
    const act = vi.fn(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    const audio = setupAct(act, scenario !== 'muted-at-click');

    audio.state.send('roll');
    if (scenario === 'muted-before-receipt') audio.state.toggleSound();
    if (scenario === 'rejected') fail(new Error('409'));
    else finish(scenario === 'not-sent' ? null : { seq: 1 });

    await vi.waitFor(() => expect(audio.state.submitting.value).toBe(false));
    expect(audio.start).not.toHaveBeenCalled();
    if (scenario === 'muted-at-click') {
      expect(audio.resume).not.toHaveBeenCalled();
      expect(audio.fetch).not.toHaveBeenCalled();
    }
  });
});
