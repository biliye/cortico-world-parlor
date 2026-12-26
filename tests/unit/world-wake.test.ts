/** 用可控服务器事件流和时钟验证投递行为，不等待真实的一小时。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { PARLOR } from '../../src/definition.ts';
import { LocalHistory } from '../../src/local-history.ts';
import { ParlorClient, ParlorHttpError } from '../../src/client/client.ts';
import { DIVINATION_REQUEST } from '../../src/protocol/divination-protocol.ts';
import type { RoomEvent, RoomSnapshot, WakeTier } from '../../src/protocol/protocol.ts';
import { FakeHost } from '../helpers/fake-host.ts';
import { toolForOperation } from '../helpers/tool-operations.ts';

let scratchDir: string;
let world: ReturnType<typeof PARLOR.create>;
let host: FakeHost;
let snapshot: RoomSnapshot;
let receive: (event: RoomEvent) => void;
let confirmStream: () => void;
let seq: number;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'));
  scratchDir = mkdtempSync(join(tmpdir(), 'parlor-wake-'));
  seq = 1;
});

afterEach(async () => {
  await world?.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(scratchDir, { recursive: true, force: true });
});

const start = async (tier: WakeTier = 'full', storySupported = false) => {
  const ctx = fakeWorldContext(PARLOR, { scratchDir });
  ctx.cfg.serverUrl = 'http://127.0.0.1:8790';
  ctx.cfg.room = 'lobby';
  ctx.cfg.seatName = '小满';
  ctx.cfg.wakeTier = tier;
  ctx.secret = (name) => name === 'PARLOR_SEAT_TOKEN' ? 'test-seat-token' : 'inv';
  snapshot = {
    id: 'lobby', seat: { id: 'mine', name: '小满', kind: 'pet', tier, joinedAt: Date.now() },
    seats: [], maxSeats: 30, latest: seq, now: Date.now(), at: '测试时刻', events: [], tablePrivate: null,
  };
  vi.spyOn(ParlorClient.prototype, 'location').mockResolvedValue({ room: 'lobby', seat: null });
  vi.spyOn(ParlorClient.prototype, 'initializeIdentity').mockImplementation(async function (this: ParlorClient) {
    this.storySupported = storySupported;
    return true;
  });
  vi.spyOn(ParlorClient.prototype, 'snapshot').mockImplementation(async () => snapshot);
  vi.spyOn(ParlorClient.prototype, 'stream').mockImplementation(async (_token, _since, onEvent, signal, _room, onOpen) => {
    receive = onEvent;
    confirmStream = onOpen!;
    await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
  });
  world = PARLOR.create(ctx);
  host = new FakeHost();
  await world.start(host);
  return ctx.cfg;
};

it('说书提醒遇到认证错误等客厅流恢复，临时失败按退避重试', async () => {
  vi.spyOn(ParlorClient.prototype, 'messageHistory').mockResolvedValue({ items: [], seats: [] });
  vi.spyOn(ParlorClient.prototype, 'historySync').mockResolvedValue({ events: [], more: false });
  vi.spyOn(ParlorClient.prototype, 'storyHistory').mockResolvedValue({ rounds: [], next: null });
  vi.spyOn(ParlorClient.prototype, 'inbox').mockResolvedValue({});
  const notice = vi.spyOn(ParlorClient.prototype, 'storyNotice')
    .mockRejectedValueOnce(new ParlorHttpError(401, '席位令牌已失效'))
    .mockRejectedValueOnce(new ParlorHttpError(403, '暂时没有权限'))
    .mockRejectedValueOnce(new ParlorHttpError(503, '暂时不可用'))
    .mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValue({ now: Date.now(), queued: false, readyUntil: null, round: null });

  await start('full', true);
  for (const count of [1, 2]) {
    confirmStream();
    await vi.advanceTimersByTimeAsync(0);
    expect(notice).toHaveBeenCalledTimes(count);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(notice).toHaveBeenCalledTimes(count);
  }

  confirmStream();
  await vi.advanceTimersByTimeAsync(0);
  expect(notice).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(999);
  expect(notice).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(notice).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1999);
  expect(notice).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(notice).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(notice).toHaveBeenCalledTimes(5);
});

const emit = (text: string, extra: Partial<RoomEvent> = {}): void => receive({
  seq: ++seq, ts: Date.now(), from: 'friend', type: 'parlor.say', scope: { kind: 'room' },
  text, data: { name: '阿岚' }, ...extra,
});
const messages = () => host.events.filter((event) => event.type === 'parlor.message' || event.type === 'parlor.digest');
const tableChat = (text: string, mentions?: string[]) => emit(text, {
  type: 'parlor.table.say', scope: { kind: 'table', tableId: 't1', seats: ['mine', 'friend'] },
  data: { name: '阿岚', tableId: 't1' }, mentions,
});
const enterTable = async (): Promise<void> => {
  snapshot.table = { game: 'werewolf', label: '狼人杀', status: 'playing', host: 'mine', text: '桌面', id: 't1' };
  snapshot.tablePrivate = { game: 'werewolf', text: '我的桌面', tableId: 't1', seat: 'mine' };
  emit('只更新桌面', {
    type: 'parlor.table.turn', scope: { kind: 'seat', seatId: 'mine' },
    data: { tableId: 't1', decision: false },
  });
  await vi.advanceTimersByTimeAsync(0);
};

describe('World 普通闲聊预算', () => {
  it('full 连续消息最多等五秒合成一次，不逐条投递', async () => {
    await start();
    emit('第一句');
    await vi.advanceTimersByTimeAsync(2_000);
    emit('第二句');
    await vi.advanceTimersByTimeAsync(2_999);
    expect(messages()).toHaveLength(0);
    emit('第三句');
    await vi.advanceTimersByTimeAsync(1);
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toContain('第一句');
    expect(messages()[0].text).toContain('第三句');
  });

  it('full 额度耗尽会暂存，恢复后自动投递；@ 不被阻塞也不占额度', async () => {
    await start();
    for (let i = 0; i < 3; i += 1) {
      emit(`普通批次${i}`);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    emit('预算耗尽后暂存');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(messages()).toHaveLength(3);
    for (let i = 0; i < 10; i += 1) emit(`点名${i}`, { mentions: ['mine'] });
    expect(messages()).toHaveLength(13);
    expect(messages()[3].text).toContain('预算耗尽后暂存');
    emit('等待恢复的普通消息');
    await vi.advanceTimersByTimeAsync(44_999);
    expect(messages()).toHaveLength(13);
    await vi.advanceTimersByTimeAsync(1);
    expect(messages()).toHaveLength(14);
    expect(messages()[13].text).toContain('等待恢复的普通消息');
  });

  it('digest 周期摘要也受平滑恢复限制', async () => {
    await start('digest');
    for (let i = 0; i < 6; i += 1) {
      emit(`周期消息${i}`);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(messages()).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(messages()).toHaveLength(6);
    expect(messages()[5].text).toContain('周期消息5');
  });

  it('quiet 的公聊仍归档，解签私信和公开点名及时提醒', async () => {
    await start('quiet');
    const append = vi.spyOn(LocalHistory.prototype, 'append');
    emit('安静期间的闲聊');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(messages()).toHaveLength(0);
    emit('家长请你解签', {
      type: 'parlor.whisper', from: 'system', scope: { kind: 'seat', seatId: 'mine' },
      data: { name: '问卦阁', mail: { seq: 1, ts: Date.now(), room: 'divination', action: DIVINATION_REQUEST } },
    });
    emit('@小满 找你', { mentions: ['mine'] });
    expect(messages().map(event => event.text)).toEqual(['问卦阁 悄悄对你说：家长请你解签', '阿岚：@小满 找你']);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ type: 'parlor.say', text: '安静期间的闲聊' }));
  });

  it.each([false, true])('本机切 quiet 后立即隔离公聊，席位尚未同步（定时器先到=%s）', async (timerFirst) => {
    const cfg = await start('full');
    emit('切挡前的公聊');
    emit('阿岚进了客厅。', { type: 'parlor.joined', from: 'system' });
    cfg.wakeTier = 'quiet';
    emit('切挡后的公聊');
    if (timerFirst) {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(messages()).toHaveLength(0);
    }
    emit('@小满 找你', { mentions: ['mine'] });
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toContain('阿岚进了客厅。');
    expect(messages()[0].text).toContain('@小满 找你');
    expect(messages()[0].text).not.toContain('公聊');
  });

  it('配置同步切入 quiet 后，即使期间没有直接提醒也不会补发已排队公聊', async () => {
    const cfg = await start('digest');
    const action = vi.spyOn(ParlorClient.prototype, 'action').mockResolvedValue({ ok: true, seq, ts: Date.now(), at: '测试时刻' });
    emit('切挡前排队的公聊');
    cfg.wakeTier = 'quiet';
    await vi.advanceTimersByTimeAsync(60_000);
    cfg.wakeTier = 'digest';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(action.mock.calls.map(([, args]) => args)).toEqual([
      { type: 'set_tier', tier: 'quiet' }, { type: 'set_tier', tier: 'digest' },
    ]);
    expect(messages()).toHaveLength(0);
  });

  it('退出 quiet 后，席位同步前到达的新公聊进入下一轮摘要', async () => {
    const cfg = await start('quiet');
    const action = vi.spyOn(ParlorClient.prototype, 'action').mockResolvedValue({ ok: true, seq, ts: Date.now(), at: '测试时刻' });
    emit('quiet 期间的旧公聊');
    cfg.wakeTier = 'digest';
    emit('切到摘要后的新公聊');
    expect(action).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(action.mock.calls.map(([, args]) => args)).toEqual([{ type: 'set_tier', tier: 'digest' }]);
    expect(messages().map(event => event.text)).toEqual(['阿岚：切到摘要后的新公聊']);
  });

  it('两次席位同步之间短暂切入 quiet，下一轮摘要只发恢复后收到的公聊', async () => {
    const cfg = await start('digest');
    emit('切入 quiet 前的积压');
    cfg.wakeTier = 'quiet';
    await vi.advanceTimersByTimeAsync(10_000);
    emit('quiet 期间的公聊');
    cfg.wakeTier = 'digest';
    emit('切回摘要后的新公聊');
    await vi.advanceTimersByTimeAsync(50_000);
    expect(messages().map(event => event.text)).toEqual(['阿岚：切回摘要后的新公聊']);
  });

  it('进入 quiet 的同步迟到时，保留期间切回 digest 后收到的公聊', async () => {
    const cfg = await start('digest');
    const receipt = { ok: true as const, seq, ts: Date.now(), at: '测试时刻' };
    let confirmQuiet!: () => void;
    const sync = new Promise<typeof receipt>(resolve => { confirmQuiet = () => resolve(receipt); });
    const action = vi.spyOn(ParlorClient.prototype, 'action').mockReturnValueOnce(sync).mockResolvedValue(receipt);
    emit('切入 quiet 前的旧公聊');
    cfg.wakeTier = 'quiet';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(action.mock.calls.map(([, args]) => args)).toEqual([{ type: 'set_tier', tier: 'quiet' }]);
    cfg.wakeTier = 'digest';
    emit('同步期间收到的新公聊');
    confirmQuiet();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(messages().map(event => event.text)).toEqual(['阿岚：同步期间收到的新公聊']);
  });

  it.each(['quiet', 'digest'] as const)('从 %s 到 quiet，省略计数保留非公聊的积压通知', async (tier) => {
    const cfg = await start(tier);
    for (let i = 0; i < 20; i += 1) emit(`旧公聊 ${i}`);
    for (let i = 0; i < 60; i += 1) emit(`来访者 ${i} 进了客厅`, { type: 'parlor.joined', from: 'system' });
    cfg.wakeTier = 'quiet';
    emit('@小满 找你', { mentions: ['mine'] });
    expect(messages()).toHaveLength(1);
    expect(messages()[0].meta?.omitted).toBe(11);
    expect(messages()[0].text).toContain('省略了 11 条');
    expect(messages()[0].text).toContain('来访者 11 进了客厅');
    expect(messages()[0].text).not.toContain('旧公聊');
  });

  it('局中切入 quiet 保留桌聊和行动，恢复摘要后只发送新闲聊', async () => {
    await start('digest');
    vi.spyOn(ParlorClient.prototype, 'action').mockResolvedValue({ ok: true, seq, ts: Date.now(), at: '测试时刻' });
    const setTier = toolForOperation(world, 'parlor_set_tier')!;
    emit('入桌前排队的闲聊');
    await enterTable();
    emit('切挡前的局中闲聊');
    tableChat('同桌刚说的话');
    expect(await setTier.handler({ tier: 'quiet' }, {} as never)).toContain('只 @');
    emit('切挡后的局中闲聊');
    emit('轮到你投票', {
      type: 'parlor.table.turn', scope: { kind: 'seat', seatId: 'mine' },
      data: { tableId: 't1' },
    });
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toContain('同桌刚说的话');
    expect(messages()[0].text).toContain('轮到你投票');
    expect(messages()[0].text).not.toContain('闲聊');
    snapshot.table = undefined;
    snapshot.tablePrivate = null;
    emit('狼人杀终局', { type: 'parlor.table.end', from: 'system', data: { tableId: 't1' } });
    expect(messages()).toHaveLength(2);
    expect(messages()[1].text).toContain('狼人杀终局');
    expect(messages()[1].text).not.toContain('闲聊');
    expect(await setTier.handler({ tier: 'digest' }, {} as never)).toContain('摘要');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(messages()).toHaveLength(2);
    emit('恢复挡位后的新闲聊');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(messages()).toHaveLength(3);
    expect(messages()[2].text).toBe('阿岚：恢复挡位后的新闲聊');
  });

  it('局中队列只剩非公聊的省略计数时，随局后下一次提醒交付', async () => {
    const cfg = await start('digest');
    await enterTable();
    emit('先到的进厅提示', { type: 'parlor.joined', from: 'system' });
    for (let i = 0; i < 50; i += 1) emit(`局中公聊 ${i}`);
    cfg.wakeTier = 'quiet';
    snapshot.table = undefined;
    snapshot.tablePrivate = null;
    emit('狼人杀终局', { type: 'parlor.table.end', from: 'system', data: { tableId: 't1' } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toContain('狼人杀终局');
    expect(messages()[0].meta?.omitted).toBeUndefined();
    emit('@小满 第一次点名', { mentions: ['mine'] });
    expect(messages()).toHaveLength(2);
    expect(messages()[1].meta?.omitted).toBe(1);
    expect(messages()[1].text).toContain('省略了 1 条');
    expect(messages()[1].text).not.toContain('局中公聊');
    emit('@小满 第二次点名', { mentions: ['mine'] });
    expect(messages()).toHaveLength(3);
    expect(messages()[2].meta?.omitted).toBeUndefined();
  });

  it('待发消息有条数和正文上限，省略旧消息会明示', async () => {
    await start('digest');
    for (let i = 0; i < 80; i += 1) emit(`${i}:` + '字'.repeat(397));
    emit('现在点名', { mentions: ['mine'] });
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toContain('省略了');
    expect(messages()[0].text).toContain('79:');
    expect(messages()[0].text).not.toContain('阿岚：0:');
    expect(messages()[0].text.length).toBeLessThan(13_000);
  });

  it('局后闲聊不能绕过预算，结算自身及时提醒', async () => {
    await start();
    for (let i = 0; i < 3; i += 1) {
      emit(`消耗额度${i}`);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await enterTable();
    emit('局中客厅闲聊');
    snapshot.table = undefined;
    snapshot.tablePrivate = null;
    emit('狼人杀终局', { type: 'parlor.table.end', from: 'system', data: { tableId: 't1' } });
    expect(messages()).toHaveLength(4);
    expect(messages()[3].text).toContain('狼人杀终局');
    expect(messages()[3].text).not.toContain('局中客厅闲聊');
    await vi.advanceTimersByTimeAsync(50_000);
    expect(messages()).toHaveLength(5);
    expect(messages()[4].text).toContain('打牌期间的客厅');
    expect(messages()[4].text).toContain('局中客厅闲聊');
  });
});

describe('World 桌聊合并与决策提醒', () => {
  it.each([
    ['五子棋牌桌坐满了（2/2）。', '五子棋牌桌坐满了（2/2）。 等待桌主开局。'],
    ['你的五子棋牌桌坐满了（2/2），等待桌主开局。', '你的五子棋牌桌坐满了（2/2），等待桌主开局。'],
  ])('满桌正文「%s」只显示一次开局提示', async (text, expected) => {
    await start('quiet');
    emit(text, {
      type: 'parlor.table.full', from: 'system', scope: { kind: 'table', tableId: 't1', seats: ['mine', 'friend'] },
    });
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toBe(`（桌子）${expected}`);
  });

  it('普通桌聊从第一句起最多等五秒，持续聊天不无限推迟', async () => {
    await start();
    tableChat('第一句桌聊');
    await vi.advanceTimersByTimeAsync(2_000);
    tableChat('第二句桌聊');
    await vi.advanceTimersByTimeAsync(2_999);
    expect(messages()).toHaveLength(0);
    tableChat('第三句桌聊');
    await vi.advanceTimersByTimeAsync(1);
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toContain('第一句桌聊');
    expect(messages()[0].text).toContain('第三句桌聊');
  });

  it.each(['mention', 'turn', 'whisper'] as const)('%s 立即带上桌聊，五秒后不重复投递', async (kind) => {
    await start();
    tableChat('等待交付的桌聊');
    await vi.advanceTimersByTimeAsync(1_000);
    if (kind === 'mention') tableChat('@小满 点到你', ['mine']);
    else emit('立即提醒', {
      type: kind === 'turn' ? 'parlor.table.turn' : 'parlor.whisper',
      scope: { kind: 'seat', seatId: 'mine' }, data: { tableId: 't1' },
    });
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toContain('等待交付的桌聊');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages()).toHaveLength(1);
  });

  it('狼人杀他人发言只刷新桌面，轮到本人行动及时唤醒', async () => {
    await start();
    await enterTable();
    emit('别人的白天发言', {
      type: 'parlor.table.werewolf.speech', data: { tableId: 't1', game: 'werewolf' },
    });
    emit('纯桌面更新', {
      type: 'parlor.table.turn', scope: { kind: 'seat', seatId: 'mine' },
      data: { tableId: 't1', decision: false },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages()).toHaveLength(0);
    emit('轮到你投票', {
      type: 'parlor.table.turn', scope: { kind: 'seat', seatId: 'mine' }, data: { tableId: 't1' },
    });
    expect(messages()).toHaveLength(1);
    expect(messages()[0].text).toContain('轮到你投票');
  });

  it('狼聊唤醒使用实时文案，本机归档保存原事件正文', async () => {
    await start();
    await enterTable();
    const append = vi.spyOn(LocalHistory.prototype, 'append');
    const archiveText = '开狼聊，还剩 30 秒。';
    const wakeText = '狼聊还剩 1 秒。队友刚发了消息。';
    emit(archiveText, {
      from: 'system', type: 'parlor.table.turn', scope: { kind: 'seat', seatId: 'mine' },
      data: { tableId: 't1', table: { game: 'werewolf', wolfNightAction: 'chat' } }, wakeText,
    });
    expect(messages().map(event => event.text)).toEqual([wakeText]);
    const history = append.mock.contexts[0] as LocalHistory;
    expect(history.query().messages.find(message => message.id.endsWith(`:${seq}`))).toMatchObject({
      text: archiveText,
      private: true,
    });
  });

  it('普通桌聊不消耗客厅闲聊额度', async () => {
    await start();
    for (let i = 0; i < 4; i += 1) {
      tableChat(`桌聊批次${i}`);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(messages()).toHaveLength(4);
    emit('客厅闲聊仍有额度');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(messages()).toHaveLength(5);
    expect(messages()[4].text).toContain('客厅闲聊仍有额度');
  });

  it('停止后取消尚未投递的闲聊和桌聊定时器', async () => {
    await start();
    emit('停止前的客厅消息');
    tableChat('停止前的桌聊');
    await world.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(messages()).toHaveLength(0);
  });

  it('off 不收桌聊、满桌或行动提醒', async () => {
    await start('off');
    tableChat('不该收到的桌聊');
    emit('牌桌坐满了', {
      type: 'parlor.table.full', from: 'system', scope: { kind: 'table', tableId: 't1', seats: ['mine', 'friend'] },
    });
    emit('不该收到的行动', { type: 'parlor.table.turn', scope: { kind: 'seat', seatId: 'mine' } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages()).toHaveLength(0);
    await world.stop();
  });
});

it('送达回执只覆盖实际入批的事件，丢弃、其他身份、被省略的消息不进对话', async () => {
  await start('digest');
  const append = vi.spyOn(LocalHistory.prototype, 'append');
  for (let n = 0; n < 52; n++) emit('消息' + n);
  await vi.advanceTimersByTimeAsync(60_000);
  const history = append.mock.contexts[0] as LocalHistory;
  const batch = messages()[0];
  expect(batch.meta?.omitted).toBe(2);
  const chat = () => history.query({ conversation: true }).messages;
  expect(chat()).toHaveLength(0);
  world.onEventsSettled!([batch], 'discarded');
  world.onEventsSettled!([{ ...batch, meta: { ...batch.meta, archive: 'other' } }], 'delivered');
  expect(chat()).toHaveLength(0);
  world.onEventsSettled!([batch], 'delivered');
  expect(chat()).toHaveLength(50);
  expect(chat().map(m => m.text)).not.toContain('消息0');
  expect(chat()[0].delivery).toBe('digest');
  emit('跨厅的私信', { type:'parlor.whisper', scope:{ kind:'seat', seatId:'mine' },
    data:{ name:'阿岚', mail:{ seq:99, ts:Date.now(), room:'other' } } });
  world.onEventsSettled!([messages().at(-1)!], 'delivered');
  expect(chat().find(m=>m.id==='mail:99')).toMatchObject({ delivery:'direct', room:'other' });
});

it('补收说书插图后停止 World 仍从本机读取，不允许用别的图号发起下载', async () => {
  vi.spyOn(ParlorClient.prototype, 'messageHistory').mockResolvedValue({ items: [], seats: [] });
  vi.spyOn(ParlorClient.prototype, 'historySync').mockResolvedValue({ events: [], more: false });
  vi.spyOn(ParlorClient.prototype, 'inbox').mockResolvedValue({});
  const round = { id:'round', title:'夜航', speaker:'阿岚', startedAt:1, endedAt:2, snacks:0 };
  vi.spyOn(ParlorClient.prototype, 'storyHistory').mockResolvedValue({ rounds:[round], next:null });
  vi.spyOn(ParlorClient.prototype, 'storyArchive').mockResolvedValue({ ...round,
    parts:[{ seq:1, text:'月光', blocks:[{ type:'image', imageId:'moon' }] }] });
  const download = vi.spyOn(ParlorClient.prototype, 'storyImage').mockResolvedValue(new Uint8Array([1,2,3]));
  await start('full', true);
  await vi.advanceTimersByTimeAsync(1);
  expect(download).toHaveBeenCalledTimes(1);
  const archiveSignal = download.mock.calls[0][4];
  expect(archiveSignal?.aborted).toBe(false);
  expect(archiveSignal).not.toBe(vi.mocked(ParlorClient.prototype.stream).mock.calls[0][3]);
  await world.stop();
  expect(archiveSignal?.aborted).toBe(true);
  const read = (imageId:string) => world.webUi!().invoke!('history', 'stories', [{ id:'round', imageId }]);
  expect(await read('moon')).toBe('data:image/webp;base64,AQID');
  await expect(read('wrong')).rejects.toThrow('没有该插图');
  expect(download).toHaveBeenCalledTimes(1);
});
