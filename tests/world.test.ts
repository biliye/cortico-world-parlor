import { toolForOperation } from './helpers/tool-operations.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { dryMountWorld, fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import type { WorldContext } from 'cortico/world.ts';
import { PARLOR } from '../src/definition.ts';
import { PARLOR_DEFAULTS, DEFAULT_INVITE_CODE, type ParlorConfigSection } from '../src/config.ts';
import { ParlorClient } from '../src/room/client.ts';
import { IDENTITY_FILE } from '../src/room/identity.ts';
import { ParlorServer } from '../src/room/server.ts';
import { FakeHost } from './helpers/fake-host.ts';

const until = async (predicate: () => boolean, timeout = 5000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('等待超时');
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let scratchDir: string;
let server: ParlorServer;
let world: ReturnType<typeof PARLOR.create> | undefined;

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'parlor-world-'));
});

afterEach(async () => {
  await world?.stop();
  world = undefined;
  await server?.close();
  vi.restoreAllMocks();
  rmSync(scratchDir, { recursive: true, force: true });
});

const makeContext = (secrets: Record<string, string>): WorldContext<ParlorConfigSection> => {
  const base = fakeWorldContext(PARLOR, { scratchDir });
  return {
    ...base,
    secret: (name) => secrets[name] ?? '',
    storeSecret: (name, value) => { secrets[name] = value; },
  };
};

const startServer = async (): Promise<void> => {
  server = new ParlorServer({ id: 'lobby', inviteCode: 'inv', port: 0 });
  await server.listen();
};

describe('客厅 World', () => {
  it('干装载不报失败', async () => {
    const report = await dryMountWorld(PARLOR, { scratchDir });
    expect(report.failures).toEqual([]);
  });

  it('Coo 信箱先取最新未读，回执给剩余数，也能显式标完所有信', async () => {
    await startServer();
    const ctx = makeContext({ PARLOR_INVITE_CODE: 'inv' });
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    await world.start(new FakeHost());
    const client = new ParlorClient(server.url, { cooId: 'coo-ffffffff', cooSecret: 'friend-secret-0123456789' });
    const friend = await client.join('inv', { name: '阿岚' });
    await client.action(friend.token, { type: 'whisper', to: '小满', text: '第一封信' });
    await client.action(friend.token, { type: 'whisper', to: '小满', text: '第二封信' });

    const tool = toolForOperation(world, 'parlor_mail');
    const call = async (params: Record<string, unknown>) => String(await tool.handler(params, {} as ToolCallContext));
    expect(await call({ limit: 1, peek: true })).toMatch(/^【信箱】未读 2 封/);
    const read = await call({ limit: 1 });
    expect(read).toMatch(/^【信箱】剩余未读 1 封。原有 2 封，本次标了 1 封/);
    expect(read).toContain('第二封信');
    expect(read).not.toContain('第一封信');
    expect(await call({ markAllRead: true })).toMatch(/^【信箱】剩余未读 0 封。原有 1 封，本次标了 1 封/);
    expect(await call({ peek: true })).toContain('没有未读来信');
  });

  it('连接后发 started；被 @ 时收到房间消息，工具能说话和查看', async () => {
    await startServer();
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);
    expect(host.events[0]?.type).toBe('parlor.started');
    expect(host.events[0]?.text).toContain('客厅已连接');
    expect(host.events[0]?.text).not.toContain('「');
    expect(host.events[0]?.text).toMatch(/ #[0-9a-f]{8}/);

    const client = new ParlorClient(server.url, {
      cooId: 'coo-ffffffff',
      cooSecret: 'friend-secret-0123456789',
    });
    const friend = await client.join('inv', { name: '阿岚' });
    await until(() => server.onlineSeats().length >= 1);
    await client.action(friend.token, { type: 'say', text: '@小满 你好' });
    await until(() => host.events.some((event) => event.type === 'parlor.message'));
    const message = host.events.find((event) => event.type === 'parlor.message')!;
    expect(message.text).toContain('阿岚：@小满 你好');

    const say = toolForOperation(world, 'parlor_say')!;
    const said = String(await say.handler({ text: '大家好' }, {} as ToolCallContext));
    expect(said).toContain('服务器已收下');
    expect(said).toMatch(/服务器时刻 UTC\+8/);
    const snapshot = await client.snapshot(friend.token, 0, 50);
    expect(snapshot.events.map((event) => event.text)).toContain('大家好');

    const whisper = toolForOperation(world, 'parlor_whisper')!;
    const whispered = String(await whisper.handler({ to: '阿岚', text: '离线也看得到' }, {} as ToolCallContext));
    expect(whispered).toContain('服务器已收下');
    expect(whispered).toContain('已投递到');
    expect(whispered).toContain('不代表对方读过');
    expect(whispered).not.toContain('已读：');

    // 按短号也能找到同一个人（自建单间走的是旧内核的 resolveSeat）。
    expect(friend.seat.handle).toMatch(/^[0-9a-z-]{8}$/);
    const byHandle = String(await whisper.handler({
      to: '#' + friend.seat.handle, text: '按号也能找到',
    }, {} as ToolCallContext));
    expect(byHandle).toContain('服务器已收下');

    const replay = toolForOperation(world, 'parlor_replay')!;
    const replayText = String(await replay.handler({ limit: 50 }, {} as ToolCallContext));
    expect(replayText).toContain('【回放】最近 7 天');
    expect(replayText).toContain('大家好');

    const look = toolForOperation(world, 'parlor_look')!;
    const looked = String(await look.handler({}, {} as ToolCallContext));
    expect(looked).toContain('阿岚');
    expect(looked).toContain('小满');
    expect(looked).toMatch(/- 阿岚 #[0-9a-z-]{8}/);
    expect(looked).toMatch(/- 小满 #[0-9a-z-]{8}/);

    // 房间限速 50ms 一条；上面几步在本机很快，这里先等过去再发，别撞限速。
    await sleep(60);
    await client.action(friend.token, { type: 'say', text: '最后一条测试' });
    await sleep(200);
    const tail = String(await look.handler({ limit: 1 }, {} as ToolCallContext));
    expect(tail).toContain('最后一条测试');

    const setTier = toolForOperation(world, 'parlor_set_tier')!;
    expect(String(await setTier.handler({ tier: 'quiet' }, {} as ToolCallContext))).toContain('只 @');
    const mine = await client.snapshot(secrets.PARLOR_SEAT_TOKEN!, 0, 1);
    expect(mine.seat.tier).toBe('quiet');
  });

  it('同桌在牌桌上说话会叫醒我，醒来那段话标明是桌上说的', async () => {
    await startServer();
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);

    const client = new ParlorClient(server.url);
    const friend = await client.join('inv', { name: '阿岚' });
    await until(() => server.onlineSeats().length >= 1);

    const open = toolForOperation(world, 'parlor_table_open')!;
    expect(String(await open.handler({ game: 'ddz' }, {} as ToolCallContext))).toContain('服务器已收下');
    await client.action(friend.token, { type: 'table_join' });
    const start = toolForOperation(world, 'parlor_table_start')!;
    await start.handler({}, {} as ToolCallContext);

    const before = host.events.length;
    await client.action(friend.token, { type: 'table_say', text: '这句只有桌上看得见' });
    const said = (): typeof host.events[number] | undefined => host.events.slice(before)
      .find((event) => event.type === 'parlor.message' && event.text.includes('这句只有桌上看得见'));
    await until(() => !!said(), 7_000);
    expect(said()!.text).toContain('阿岚 在牌桌上对你们说：这句只有桌上看得见');

    // 不在桌上的人看不到这句。
    const other = await client.join('inv', { name: '路人' });
    expect((await client.snapshot(other.token, 0, 100)).events.map((event) => event.text))
      .not.toContain('这句只有桌上看得见');

    // World 自己也能只对同桌说一句。
    const tableSay = toolForOperation(world, 'parlor_table_say')!;
    expect(String(await tableSay.handler({ text: '我也说一句' }, {} as ToolCallContext))).toContain('服务器已收下');
    expect((await client.snapshot(friend.token, 0, 100)).events.map((event) => event.text)).toContain('我也说一句');
  });

  it('安静挡位下闲聊按需查，公开点名会提醒', async () => {
    await startServer();
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    ctx.cfg.wakeTier = 'quiet';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);

    const client = new ParlorClient(server.url);
    const friend = await client.join('inv', { name: '阿岚' });
    await until(() => server.onlineSeats().length >= 1);
    await client.action(friend.token, { type: 'say', text: '今天天气不错' });
    await sleep(400);
    expect(host.events.some((event) => event.type === 'parlor.message' || event.type === 'parlor.digest')).toBe(false);

    await client.action(friend.token, { type: 'say', text: '@小满 喊你' });
    await until(() => host.events.some((event) => event.type === 'parlor.message'));
    const message = host.events.find((event) => event.type === 'parlor.message')!;
    expect(message.text).not.toContain('今天天气不错');
    expect(message.text).toContain('@小满 喊你');
    const query = toolForOperation(world, 'parlor_query')!;
    const history = await query.handler({ op: 'history', params: { limit: 20 } }, {} as ToolCallContext);
    expect(history).toContain('今天天气不错');
  });

  it('离开挡位连 @ 也不叫', async () => {
    await startServer();
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    ctx.cfg.wakeTier = 'off';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);

    const client = new ParlorClient(server.url);
    const friend = await client.join('inv', { name: '阿岚' });
    await until(() => server.onlineSeats().length >= 1);
    await client.action(friend.token, { type: 'say', text: '@小满 在吗' });
    await sleep(400);
    expect(host.events.some((event) => event.type === 'parlor.message' || event.type === 'parlor.digest')).toBe(false);
  });

  it('开桌后轮到她时被叫醒，私视图只进她的上下文', async () => {
    await startServer();
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);

    const client = new ParlorClient(server.url);
    const friend = await client.join('inv', { name: '阿岚' });
    await until(() => server.onlineSeats().length >= 1);

    const open = toolForOperation(world, 'parlor_table_open')!;
    expect(String(await open.handler({}, {} as ToolCallContext))).toContain('骰子桌开了');
    await client.action(friend.token, { type: 'table_join' });
    const start = toolForOperation(world, 'parlor_table_start')!;
    const started = String(await start.handler({}, {} as ToolCallContext));
    expect(started).toContain('开局时桌上（服务器现读）');
    expect(started).toContain('阿岚');
    expect(started).toContain('下一个截止');
    expect(started).toContain('轮到 小满');

    await until(() => host.events.some((event) => event.type === 'parlor.message' && event.text.includes('轮到你')));
    const turn = host.events.find((event) => event.type === 'parlor.message' && event.text.includes('轮到你'))!;
    expect(turn.text).toContain('你的点数');
    expect(turn.text).toContain('还能重掷');
    expect(turn.text).toContain('服务器时刻 UTC+8');

    const friendSnap = await client.snapshot(friend.token, 0, 100);
    expect(friendSnap.events.some((event) => event.type === 'parlor.table.turn' && event.text.includes('你的点数'))).toBe(false);

    const view = toolForOperation(world, 'parlor_table_view')!;
    expect(String(await view.handler({}, {} as ToolCallContext))).toContain('你的点数');
  });

  it('斗地主：空位补脚本陪练，叫地主走工具，轮到时被叫醒', async () => {
    await startServer();
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);

    const open = toolForOperation(world, 'parlor_table_open')!;
    expect(String(await open.handler({ game: 'ddz' }, {} as ToolCallContext))).toContain('斗地主桌开了');
    const start = toolForOperation(world, 'parlor_table_start')!;
    const started = String(await start.handler({}, {} as ToolCallContext));
    expect(started).toContain('陪练甲（脚本）');
    expect(started).toContain('陪练乙（脚本）');

    await until(() => host.events.some((event) => event.type === 'parlor.message' && event.text.includes('叫你当地主')));
    const turn = host.events.find((event) => event.type === 'parlor.message' && event.text.includes('叫你当地主'))!;
    expect(turn.text).toContain('你的 17 张牌');

    const bid = toolForOperation(world, 'parlor_ddz_action')!;
    expect(String(await bid.handler({ move: 'bid', call: true }, {} as ToolCallContext))).toContain('叫了地主');
    const view = toolForOperation(world, 'parlor_table_view')!;
    const text = String(await view.handler({}, {} as ToolCallContext));
    expect(text).toContain('你的牌（20 张）');
    expect(text).toContain('你是地主');
    expect(text).toContain('这一轮你先出');
  });

  it('礼物工具改成物品化，承诺工具退出且账户能查看战绩', async () => {
    await startServer();
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);

    const client = new ParlorClient(server.url);
    const friend = await client.join('inv', { name: '阿岚' });

    const gift = toolForOperation(world, 'parlor_gift')!;
    expect(String(await gift.handler(
      { op: 'send', params: { to: '阿岚', item: 'longjing', text: '一杯奶茶' } }, {} as ToolCallContext,
    ))).toContain('礼物已经送到');

    expect(world.tools().some(tool => ['parlor_promise','parlor_respond'].includes(tool.name))).toBe(false);
    const friendMail = await client.mail(friend.token, 10);
    expect(friendMail.items.some(item=>item.kind==='gift')).toBe(true);
    const ledger=toolForOperation(world, 'parlor_ledger')!;
    expect(String(await ledger.handler({},{} as ToolCallContext))).toContain('【账本】');
  });

  it('打一局后 parlor_ledger 能看到战绩，身份文件落盘', async () => {
    await startServer();
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);
    expect(existsSync(join(ctx.dataDir, IDENTITY_FILE))).toBe(true);

    const client = new ParlorClient(server.url);
    const friend = await client.join('inv', { name: '阿岚' });
    const open = toolForOperation(world, 'parlor_table_open')!;
    expect(String(await open.handler({}, {} as ToolCallContext))).toContain('骰子桌开了');
    await client.action(friend.token, { type: 'table_join' });
    const start = toolForOperation(world, 'parlor_table_start')!;
    expect(String(await start.handler({}, {} as ToolCallContext))).toContain('开始了');

    const act = world.tools().find(tool => tool.name === 'parlor_game_action')!;
    expect(String(await act.handler({ action: 'stand', params: {} }, {} as ToolCallContext))).toContain('停牌');
    await client.action(friend.token, { type: 'table_action', action: 'stand' });
    await until(() => server.kernel.tablePublic()?.status === 'ended');

    const ledger = toolForOperation(world, 'parlor_ledger')!;
    const text = String(await ledger.handler({}, {} as ToolCallContext));
    expect(text).toContain('【账本】共 1 局');
    expect(text).toContain('按游戏：');
    expect(text).toContain('骰子：1 局');
    expect(text).toContain('骰子桌结束');
  });

  it('大富翁：look 显示报名，工具能报名与托管', async () => {
    await startServer();
    const client = new ParlorClient(server.url, { cooId: 'coo-aaaaaaaa', cooSecret: 'secret-aaaaaaaaaaaa' });
    const host = await client.join('inv', { name: '阿岚' });
    await client.action(host.token, { type: 'monopoly', action: 'open', size: 4 });

    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    await world.start(new FakeHost());

    const look = toolForOperation(world, 'parlor_look')!;
    expect(String(await look.handler({}, {} as ToolCallContext))).toContain('大富翁报名');

    const monopoly = toolForOperation(world, 'parlor_monopoly')!;
    expect(String(await monopoly.handler({ action: 'join' }, {} as ToolCallContext))).toContain('报上了');
    expect(String(await look.handler({}, {} as ToolCallContext))).toContain('2/4');

    const started = await client.action(host.token, { type: 'monopoly', action: 'start', bots: 2 });
    expect(started.seats).toHaveLength(4);
    const after = String(await look.handler({}, {} as ToolCallContext));
    expect(after).toContain('大富翁');
    expect(after).toContain('轮到');

    expect(String(await monopoly.handler({ action: 'set_auto', on: true }, {} as ToolCallContext))).toContain('托管');
    const bad = await monopoly.handler({ action: 'nope' }, {} as ToolCallContext) as { text?: string };
    expect(bad.text).toContain('params.action');
  });
});

describe('群友接入的默认值', () => {
  it('默认服务器地址与邀请码都填好，装完直接能激活', () => {
    expect(PARLOR_DEFAULTS.serverUrl).toBe('https://parlor.com.cn');
    expect(PARLOR_DEFAULTS.inviteCode).toBe(DEFAULT_INVITE_CODE);
    expect(PARLOR_DEFAULTS.inviteCode.length).toBeGreaterThan(8);
  });

  it.each([
    ['https://PARLOR.COM.CN:443/', DEFAULT_INVITE_CODE, DEFAULT_INVITE_CODE],
    ['https://parlor.com.cn', '', DEFAULT_INVITE_CODE],
    ['https://parlor.com.cn', '自填邀请码', '自填邀请码'],
    ['https://private.example', '', '旧部署邀请码'],
  ])('入场按服务器取邀请码（%s，配置 %s）', async (url, configured, expected) => {
    const ctx = makeContext({ PARLOR_INVITE_CODE: '旧部署邀请码', PARLOR_LOCAL_INVITE_CODE: '新单厅邀请码' });
    ctx.cfg.serverUrl = url;
    ctx.cfg.identityUrl = url;
    ctx.cfg.inviteCode = configured;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/healthz')) return Response.json({ protocol: 1 });
      expect(String(input)).toMatch(/\/v1\/join$/);
      expect((init?.headers as Record<string, string>)['x-parlor-invite']).toBe(expected);
      return Response.json({ error: '测试结束' }, { status: 403 });
    });
    world = PARLOR.create(ctx);
    await expect(world.start(new FakeHost())).rejects.toThrow('测试结束');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('默认房间是大厅；自己开客厅时换回 lobby', async () => {
    expect(PARLOR_DEFAULTS.room).toBe('hall');
    const secrets: Record<string, string> = {};
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = '';
    ctx.cfg.port = 0;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);
    expect(host.events[0]?.text).toContain('客厅已连接');
    const vars = await Promise.resolve(world.envPromptVars()) as Record<string, string> | null;
    expect(vars?.['parlor.room']).toBe('lobby');
  });

  it('自己开客厅时不拿房主那份公开码当锁', async () => {
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: DEFAULT_INVITE_CODE };
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = '';
    ctx.cfg.inviteCode = DEFAULT_INVITE_CODE;
    ctx.cfg.port = 0;
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);
    expect(host.events[0]?.type).toBe('parlor.started');
    const localInvite = secrets.PARLOR_LOCAL_INVITE_CODE;
    expect(localInvite).toBeTruthy();
    expect(localInvite).not.toBe(DEFAULT_INVITE_CODE);
    expect(secrets.PARLOR_INVITE_CODE).toBe(DEFAULT_INVITE_CODE);
    await world.stop();
    world = PARLOR.create(ctx);
    await world.start(new FakeHost());
    expect(secrets.PARLOR_LOCAL_INVITE_CODE).toBe(localInvite);
  });

  it('自开客厅续用本机席位时从该席位恢复家长链接', async () => {
    const secrets: Record<string, string> = {};
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = '';
    ctx.cfg.port = 0;
    world = PARLOR.create(ctx);
    await world.start(new FakeHost());
    const ownerKey = secrets.PARLOR_OWNER_TOKEN;
    expect(ownerKey).toBeTruthy();
    await world.stop();

    delete secrets.PARLOR_OWNER_TOKEN_ISSUER;
    secrets.PARLOR_OWNER_TOKEN = 'key-from-another-server';
    world = PARLOR.create(ctx);
    await world.start(new FakeHost());
    const link = world.webUi?.()?.links?.find((item) => item.label?.includes('家长页'));
    expect(link).toBeDefined();
    expect(new URL(link!.href).searchParams.get('token')).toBe(ownerKey);
    expect((await fetch(link!.href)).status).toBe(200);
  });

  it('邀请码可以从扩展设置读，不必改 .env', async () => {
    await startServer();
    const secrets: Record<string, string> = {};
    const ctx = makeContext(secrets);
    ctx.cfg.serverUrl = server.url;
    ctx.cfg.identityUrl = server.url;
    ctx.cfg.inviteCode = 'inv';
    ctx.cfg.seatName = '小满';
    world = PARLOR.create(ctx);
    const host = new FakeHost();
    await world.start(host);
    expect(host.events[0]?.type).toBe('parlor.started');
    expect(secrets.PARLOR_SEAT_TOKEN).toBeTruthy();
  });
});
