import { afterEach, describe, expect, it } from 'vitest';
import { pgServerStorage } from '../helpers/pg.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gameById } from '../../src/gateway/games/registry.ts';
import { WEREWOLF_MIN_CLIENT } from '../../src/protocol/games/werewolf.ts';
import { ParlorClient, PARLOR_CLIENT_VERSION } from '../../src/client/client.ts';
import type { RoomEvent } from '../../src/protocol/protocol.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';

const CHILD = 'coo-parenttest1';
const PETS = [
  'coo-aaaaaaaa', 'coo-bbbbbbbb', 'coo-cccccccc', 'coo-dddddddd',
  'coo-eeeeeeee', 'coo-ffffffff', 'coo-gggggggg', 'coo-hhhhhhhh',
];
const PET_NAMES = ['阿岚', '小满', '小柚', '石头', '阿妹', '七七', '泡泡', '九九'];

let dir: string | undefined;
let server: WorldServer | undefined;

afterEach(async () => {
  if (server) await server.close();
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const secretFor = (cooId: string): string => `secret-${cooId}-0123456789`;

const cooHeaders = (cooId: string, clientVersion?: string): Record<string, string> => ({
  'content-type': 'application/json',
  'x-parlor-coo': cooId,
  'x-parlor-coo-secret': secretFor(cooId),
  ...(clientVersion ? { 'x-parlor-client': clientVersion } : {}),
});

const post = async (base: string, path: string, body: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, body: await response.json() as Record<string, unknown> };
};

const until = async (check: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('等待超时');
};

const get = async (base: string, path: string, token: string) => {
  const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

const act = async (app: WorldServer, token: string, body: unknown, clientVersion?: string) => (
  post(app.url, '/v1/action', body, { authorization: `Bearer ${token}`, ...(clientVersion ? { 'x-parlor-client': clientVersion } : {}) })
);

it('短停机续局后，原截止已过的狼聊提醒仍用当前截止唤醒', async () => {
  dir = mkdtempSync(join(tmpdir(), 'parlor-wolf-resume-'));
  const file = join(dir, 'parlor.db');
  const clock = { now: 1_770_000_000_000 };
  const boot = async () => {
    server = await WorldServer.create({
      ...(await pgServerStorage(file)), port: 0, inviteCode: 'inv', defaultRoomId: 'lobby',
      now: () => clock.now,
    });
    await server.listen();
    return server;
  };
  const app = await boot();
  const tokens: string[] = [];
  for (const [index, cooId] of PETS.slice(0, 6).entries()) {
    const joined = await post(app.url, '/v1/rooms/lobby/join', { name: PET_NAMES[index] }, {
      ...cooHeaders(cooId, PARLOR_CLIENT_VERSION), 'x-parlor-invite': 'inv',
    });
    expect(joined.status).toBe(200);
    tokens.push(joined.body.token as string);
  }
  const opened = await act(app, tokens[0], { type: 'table_open', game: 'werewolf', seatCount: 6, requestId: 'resume-open' });
  expect(opened.status).toBe(200);
  const table = opened.body.tableId as string;
  for (const [index, token] of tokens.slice(1).entries()) {
    expect((await act(app, token, { type: 'table_join', table, requestId: `resume-join-${index}` }, PARLOR_CLIENT_VERSION)).status).toBe(200);
  }
  expect((await act(app, tokens[0], { type: 'table_start', table, requestId: 'resume-start' }, PARLOR_CLIENT_VERSION)).status).toBe(200);
  const currentView = async (gateway: WorldServer, token: string) => {
    const response = await get(gateway.url, '/v1/rooms/lobby/room?limit=1', token);
    expect(response.status).toBe(200);
    return response.body.tablePrivate as { phase: string; myMove?: string; windowId: string; deadline: number };
  };
  clock.now += 20_000;
  await until(async () => (await currentView(app, tokens[0])).phase === 'night');
  const views = await Promise.all(tokens.map(token => currentView(app, token)));
  const wolfIndex = views.findIndex(view => view.myMove === 'wolf_chat');
  const wolf = tokens[wolfIndex];
  const before = views[wolfIndex];
  const history = await get(app.url, '/v1/rooms/lobby/history?since=0&limit=200', wolf);
  const alert = (history.body.events as RoomEvent[]).find(event => {
    const view = event.data?.table as { myMove?: string } | undefined;
    return event.type === 'parlor.table.turn' && event.data?.decision !== false && view?.myMove === 'wolf_chat';
  })!;
  expect(alert).toBeDefined();

  clock.now = before.deadline - 10_000;
  const mateIndex = views.findIndex((view, index) => index !== wolfIndex && view.myMove === 'wolf_chat');
  const lateChat = '队友在开窗后才发的消息';
  expect((await act(app, tokens[mateIndex], {
    type: 'werewolf_action', windowId: views[mateIndex].windowId, move: 'wolf_chat', text: lateChat, requestId: 'resume-mate',
  })).status).toBe(200);
  await app.close();
  clock.now = before.deadline + 5_000;
  const resumed = await boot();
  const after = await currentView(resumed, wolf);
  expect(after).toMatchObject({ myMove: 'wolf_chat', windowId: before.windowId, deadline: before.deadline + 15_000 });

  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3_000)]);
  let replayed: RoomEvent | undefined;
  await new ParlorClient(resumed.url).stream(wolf, alert.seq - 1, event => {
    if (event.seq !== alert.seq) return;
    replayed = event;
    stop.abort();
  }, signal, 'lobby').catch((error: unknown) => { if (!stop.signal.aborted) throw error; });
  expect(replayed).toEqual({ ...alert, wakeText: expect.stringContaining('还剩 10 秒') });
  expect(replayed?.wakeText).toContain(lateChat);
  expect(replayed?.text).not.toContain(lateChat);
  expect(replayed?.data?.table).toMatchObject({ windowId: before.windowId, deadline: before.deadline, wolfChat: [] });
  expect((await act(resumed, wolf, {
    type: 'werewolf_action', windowId: before.windowId, move: 'wolf_chat', text: '续局了', requestId: 'resume-chat',
  })).status).toBe(200);
});

describe('狼人杀 · 网关与注册表', () => {
  it('注册表：werewolf 工具与 extraTools 齐全，toBody 校验 windowId/choice', () => {
    const def = gameById('werewolf');
    expect(def?.revisionMode).toBe('window');
    expect(def?.actionType).toBe('werewolf_action');
    expect(def?.action.parameters).toMatchObject({ required: ['windowId', 'move'] });

    expect(() => def!.action.toBody({ move: 'speak' })).toThrow(/windowId/);
    expect(() => def!.action.toBody({ windowId: 'w1', move: ' dancing' })).toThrow(/move/);
    expect(() => def!.action.toBody({ windowId: 'w1', move: 'witch' })).toThrow(/choice/);
    const body = def!.action.toBody({ windowId: 'w9', move: 'vote', target: 5 });
    expect(body).toMatchObject({ type: 'werewolf_action', move: 'vote', windowId: 'w9', target: 5 });
    // 协议版本常量要 ≥ 狼人杀门槛（自家客户端必须能玩自家游戏）。
    const atLeast = (a: string, b: string): boolean => {
      const [x, y, z] = a.split('.').map(Number);
      const [p, q, r] = b.split('.').map(Number);
      return x! > p! || (x === p && (y! > q! || (y === q && z! >= r!)));
    };
    expect(atLeast(PARLOR_CLIENT_VERSION, WEREWOLF_MIN_CLIENT)).toBe(true);
  });

  it('HTTP：家长下场开桌、带版本入座开局；旧客户端开局被点名拒绝；历史路由与桌聊锁', async () => {
    dir = mkdtempSync(join(tmpdir(), 'parlor-wolf-gw-'));
    server = await WorldServer.create({
      allowGuestJoin: true, ...(await pgServerStorage(join(dir, 'parlor.db'))), port: 0, inviteCode: 'inv', defaultRoomId: 'lobby',
    });
    await server.listen();
    const app = server;
    // 孩子（Coo）先进厅，拿 ownerKey；家长用 key 一次换会话 + 下场（human 席位）。
    const child = await post(app.url, '/v1/rooms/lobby/join', { name: '豆豆' }, { ...cooHeaders(CHILD), 'x-parlor-invite': 'inv' });
    expect(child.status).toBe(200);
    const ownerKey = child.body.ownerKey as string;
    const played = await post(app.url, '/v1/parent/play', { key: ownerKey });
    expect(played.status).toBe(200);
    expect((played.body.seat as { kind: string }).kind).toBe('human');
    const playerToken = played.body.token as string;

    // 八只 Coo 入厅；8 号不带能力头（旧客户端）。
    const petTokens: string[] = [];
    for (let i = 0; i < PETS.length; i++) {
      const joined = await post(app.url, '/v1/rooms/lobby/join', { name: PET_NAMES[i] }, {
        ...cooHeaders(PETS[i], i === 7 ? undefined : PARLOR_CLIENT_VERSION),
        'x-parlor-invite': 'inv',
      });
      expect(joined.status).toBe(200);
      petTokens.push(joined.body.token as string);
    }

    // 家长开桌；Coo 们入座（8 号旧版）。
    const opened = await act(app, playerToken, { type: 'table_open', requestId: 'o1', game: 'werewolf' });
    expect(opened.status).toBe(200);
    const tableId = opened.body.tableId as string;
    for (let i = 0; i < PETS.length; i++) {
      const joined = await act(app, petTokens[i], { type: 'table_join', requestId: `j${i}`, table: tableId }, i === 7 ? undefined : PARLOR_CLIENT_VERSION);
      expect(joined.status).toBe(200);
    }
    // 开局被拒：点名旧客户端与门槛版本。
    const refused = await act(app, playerToken, { type: 'table_start', requestId: 's1', table: tableId });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error)).toContain('九九');
    expect(String(refused.body.error)).toContain(WEREWOLF_MIN_CLIENT);
    expect(String(refused.body.error)).toContain('更新到最新版');

    // 原令牌用新版客户端读快照即刷新本人能力；不用退桌、换桌或重领席位。
    const client = new ParlorClient(app.url);
    const upgraded = await client.snapshot(petTokens[7], 0, 1, 'lobby');
    expect(upgraded.table).toMatchObject({ id: tableId, status: 'open', startBlockers: [] });
    // 真正旧客户端仍会被门禁挡住，缺头的网页请求不会擦掉能力记录。
    await act(app, petTokens[7], { type: 'table_say', table: tableId, text: '旧版客户端' }, '0.28.0');
    expect((await act(app, playerToken, { type: 'table_start', requestId: 'still-old', table: tableId })).status).toBe(400);
    // 只重新建立 SSE 也能恢复能力。查询本身不带能力头，检查服务端持久记录。
    const abort = new AbortController();
    await client.stream(petTokens[7], 0, () => {}, abort.signal, 'lobby', () => abort.abort())
      .catch(error => { if (!abort.signal.aborted) throw error; });
    expect((await get(app.url, '/v1/room', playerToken)).body.table).toMatchObject({ id: tableId, startBlockers: [] });

    // 缺 requestId 的狼人杀动作 → 400（幂等键白名单含 werewolf_action）。
    const noId = await post(app.url, '/v1/action', { type: 'werewolf_action', move: 'speak', windowId: 'w1' }, {
      authorization: `Bearer ${petTokens[0]}`,
    });
    expect(noId.status).toBe(400);

    // 收掉第一张桌（开桌人退桌=收桌），再开一张全带版本的，继续验证开局与历史。
    const closed = await act(app, playerToken, { type: 'table_leave', requestId: 'l1', table: tableId });
    expect(closed.status).toBe(200);
    const opened2 = await act(app, playerToken, { type: 'table_open', requestId: 'o2', game: 'werewolf' });
    expect(opened2.status).toBe(200);
    const table2 = opened2.body.tableId as string;
    for (let i = 0; i < PETS.length; i++) {
      const joined = await act(app, petTokens[i], { type: 'table_join', requestId: `j2-${i}`, table: table2 }, PARLOR_CLIENT_VERSION);
      expect(joined.status).toBe(200);
    }
    const started = await act(app, playerToken, { type: 'table_start', requestId: 's2', table: table2 });
    expect(started.status).toBe(200);
    expect(started.body.seats).toHaveLength(9);

    // 历史路由：参与者可查公开历史；review 未终局不给夜间记录。
    const log = await get(app.url, `/v1/rooms/lobby/table-log?table=${table2}`, petTokens[0]);
    expect(log.status).toBe(200);
    const logBody = log.body.log as { speeches?: unknown[]; nights?: unknown[] };
    expect(Array.isArray(logBody.speeches)).toBe(true);
    expect(logBody.nights).toBeUndefined();

    // 桌聊锁：进行中 table_say 被拒（409），房间公开发言同样被拒。
    const chat = await act(app, petTokens[0], { type: 'table_say', text: '局中说一句', table: table2 });
    expect(chat.status).toBe(409);
    const say = await act(app, petTokens[0], { type: 'say', text: '客厅里喊一句' });
    expect(say.status).toBe(409);
    // 同桌互私聊被拒；桌外（孩子对桌上的 Coo）不受限。
    const whisper = await act(app, petTokens[0], { type: 'whisper', to: PET_NAMES[1], text: '串个词' });
    expect(whisper.status).toBe(409);
    const outsider = await act(app, child.body.token as string, { type: 'whisper', to: PET_NAMES[0], text: '场外插一句' });
    expect(outsider.status).toBe(200);
  });
});

describe('狼人杀 · 牌桌时限基准', () => {
  it('tableTurnMs 为 300ms 时，狼聊 225ms、刀票 75ms，之后能进入白天发言', async () => {
    dir = mkdtempSync(join(tmpdir(), 'parlor-wolf-ms-'));
    const clock = { now: 1_770_000_000_000 };
    server = await WorldServer.create({
      allowGuestJoin: true, ...(await pgServerStorage(join(dir, 'parlor.db'))), port: 0, inviteCode: 'inv', defaultRoomId: 'lobby',
      tableTurnMs: 300, now: () => clock.now,
    });
    await server.listen();
    const app = server;
    const child = await post(app.url, '/v1/rooms/lobby/join', { name: '豆豆' }, { ...cooHeaders(CHILD), 'x-parlor-invite': 'inv' });
    expect(child.status).toBe(200);
    const played = await post(app.url, '/v1/parent/play', { key: child.body.ownerKey as string });
    expect(played.status).toBe(200);
    const playerToken = played.body.token as string;
    const petTokens: string[] = [];
    for (let i = 0; i < PETS.length; i++) {
      const joined = await post(app.url, '/v1/rooms/lobby/join', { name: PET_NAMES[i] }, {
        ...cooHeaders(PETS[i], PARLOR_CLIENT_VERSION), 'x-parlor-invite': 'inv',
      });
      petTokens.push(joined.body.token as string);
    }
    const opened = await act(app, playerToken, { type: 'table_open', requestId: 'ms-open', game: 'werewolf' });
    expect(opened.status).toBe(200);
    const tableId = opened.body.tableId as string;
    for (let i = 0; i < PETS.length; i++) {
      expect((await act(app, petTokens[i], { type: 'table_join', requestId: `ms-j${i}`, table: tableId }, PARLOR_CLIENT_VERSION)).status).toBe(200);
    }
    expect((await act(app, playerToken, { type: 'table_start', requestId: 'ms-start', table: tableId })).status).toBe(200);
    const tokens = [playerToken, ...petTokens];
    const privOf = async (token: string) => {
      const snap = await get(app.url, '/v1/rooms/lobby/table', token);
      return snap.body.tablePrivate as { role?: string; phase?: string; myMove?: string; deadline?: number } | null;
    };
    expect(await privOf(playerToken)).toMatchObject({ phase: 'reveal', deadline: clock.now + 300 });
    clock.now += 300;
    const nightAt = clock.now;
    await until(async () => (await privOf(playerToken))?.phase === 'night');
    const nightViews = await Promise.all(tokens.map(privOf));
    const wolf = tokens[nightViews.findIndex(view => view?.role === 'wolf')];
    const witch = tokens[nightViews.findIndex(view => view?.role === 'witch')];
    expect(nightViews).toContainEqual(expect.objectContaining({ myMove: 'wolf_chat', deadline: nightAt + 225 }));

    clock.now = nightAt + 225;
    await until(async () => (await privOf(wolf))?.myMove === 'wolf_kill');
    expect(await privOf(wolf)).toMatchObject({ deadline: clock.now + 75 });
    clock.now += 75;
    await until(async () => (await privOf(witch))?.myMove === 'witch');
    clock.now += 300;

    let firstSpeaker: string | undefined;
    await until(async () => {
      const views = await Promise.all(tokens.map(privOf));
      const index = views.findIndex(view => view?.myMove === 'speak');
      if (index < 0) return false;
      firstSpeaker = tokens[index];
      return true;
    }, 5_000);
    const feed = await get(app.url, '/v1/rooms/lobby/replay?limit=200', firstSpeaker!);
    const events = feed.body.events as Array<{ type: string; text: string; data?: { decision?: boolean; tableId?: string } }>;
    expect(events.some(event => event.type === 'parlor.table.turn' && event.data?.tableId === tableId
      && event.data.decision !== false && event.text.includes('轮到你发言'))).toBe(true);
  });
});

describe('狼人杀 · 秘密出口矩阵', () => {  it('B1：狼聊暗号与身份只留在狼席位——非狼席位的补发/回放、家长页、观战出口都读不到', async () => {
    dir = mkdtempSync(join(tmpdir(), 'parlor-wolf-b1-'));
    const clock = { now: 1_770_000_000_000 };
    server = await WorldServer.create({
      allowGuestJoin: true, ...(await pgServerStorage(join(dir, 'parlor.db'))), port: 0, inviteCode: 'inv', defaultRoomId: 'lobby',
      now: () => clock.now,
    });
    await server.listen();
    const app = server;
    const CODE = '夜里三更见';

    // 孩子（Coo）进厅；七只 Coo 陪玩（孩子占第九个 Coo 席位前的第八席）；第十个席位进厅观战、不坐桌。
    const child = await post(app.url, '/v1/rooms/lobby/join', { name: '豆豆' }, { ...cooHeaders(CHILD), 'x-parlor-invite': 'inv' });
    expect(child.status).toBe(200);
    const childToken = child.body.token as string;
    const petTokens: string[] = [];
    for (let i = 0; i < PETS.length - 1; i++) {
      const joined = await post(app.url, '/v1/rooms/lobby/join', { name: PET_NAMES[i] }, {
        ...cooHeaders(PETS[i], PARLOR_CLIENT_VERSION), 'x-parlor-invite': 'inv',
      });
      expect(joined.status).toBe(200);
      petTokens.push(joined.body.token as string);
    }
    const watcher = await post(app.url, '/v1/rooms/lobby/join', { name: '观战客' }, {
      ...cooHeaders('coo-watch001', PARLOR_CLIENT_VERSION), 'x-parlor-invite': 'inv',
    });
    expect(watcher.status).toBe(200);
    const watcherToken = watcher.body.token as string;

    // 家长用钥匙下场（human 席位）开桌；孩子坐第九席，凑满九席开局。
    const played = await post(app.url, '/v1/parent/play', { key: child.body.ownerKey as string });
    expect(played.status).toBe(200);
    const parentCookie = (played.headers.get('set-cookie') ?? '').split(';')[0];
    expect(parentCookie).toContain('parlor_parent=');
    const playerToken = played.body.token as string;
    const opened = await act(app, playerToken, { type: 'table_open', requestId: 'b1-open', game: 'werewolf' });
    expect(opened.status).toBe(200);
    const tableId = opened.body.tableId as string;
    for (let i = 0; i < petTokens.length; i++) {
      const joined = await act(app, petTokens[i], { type: 'table_join', requestId: `b1-j${i}`, table: tableId }, PARLOR_CLIENT_VERSION);
      expect(joined.status).toBe(200);
    }
    expect((await act(app, childToken, { type: 'table_join', requestId: 'b1-jchild', table: tableId }, PARLOR_CLIENT_VERSION)).status).toBe(200);
    expect((await act(app, playerToken, { type: 'table_start', requestId: 'b1-start', table: tableId })).status).toBe(200);

    const privOf = async (token: string) => {
      const snap = await get(app.url, '/v1/rooms/lobby/room?limit=1', token);
      expect(snap.status).toBe(200);
      return (snap.body.tablePrivate ?? null) as {
        role?: string;
        seat?: string;
        phase?: string;
        windowId?: string;
        myMove?: string;
        canAct?: boolean;
        wolfChat?: Array<{ seatNo: number; text: string }>;
        seats?: Array<{ seatNo: number; id: string }>;
      } | null;
    };

    // 快过看身份窗口（15 秒），等网关的秒钟 tick 把桌子推进到首夜。
    clock.now += 20_000;
    await until(async () => (await privOf(childToken))?.phase === 'night');

    // 认身份：每个 token 是什么 role、坐哪个座号。
    const tokens = [playerToken, childToken, ...petTokens];
    const roleOfToken = new Map<string, string>();
    const seatIdOfToken = new Map<string, string>();
    for (const token of tokens) {
      const priv = await privOf(token);
      expect(priv?.role).toBeTruthy();
      roleOfToken.set(token, priv!.role!);
      seatIdOfToken.set(token, priv!.seat!);
    }
    const wolfTokens = tokens.filter((token) => roleOfToken.get(token) === 'wolf');
    expect(wolfTokens).toHaveLength(3);
    const seatNoById = new Map((await privOf(childToken))!.seats!.map((entry) => [entry.id, entry.seatNo]));
    const wolfSeatNos = wolfTokens.map((token) => seatNoById.get(seatIdOfToken.get(token)!)!);
    const killTarget = wolfSeatNos[0];

    // 狼交暗号与刀票；正向对照：暗号真的进了狼自己的私视图。
    const wolfPriv = await privOf(wolfTokens[0]);
    const chatOpenedAt = clock.now;
    expect(wolfPriv!.myMove).toBe('wolf_chat');
    const client = new ParlorClient(app.url);
    const wolfActions = async () => {
      const state = await client.games(wolfTokens[0], { op: 'state', table: tableId }, 'lobby');
      return (state.availableActions as Array<{ action: string }>).map((entry) => entry.action);
    };
    expect(await wolfActions()).toEqual(['wolf_chat']);
    const chat = await act(app, wolfTokens[0], {
      type: 'werewolf_action', windowId: wolfPriv!.windowId, move: 'wolf_chat', text: CODE, requestId: 'b1-chat',
    });
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    expect(await wolfActions()).toEqual(['wolf_chat']);
    const tooEarly = await act(app, wolfTokens[0], {
      type: 'werewolf_action', windowId: wolfPriv!.windowId, move: 'wolf_kill', target: killTarget, requestId: 'b1-early',
    });
    expect(tooEarly.status).toBeGreaterThanOrEqual(400);
    const secondCode = '再对一次暗号';
    const secondBody = {
      type: 'game_action', table: tableId, action: 'wolf_chat',
      params: { windowId: wolfPriv!.windowId, text: secondCode }, requestId: 'b1-chat-2',
    };
    const rapid = await act(app, wolfTokens[0], secondBody);
    expect(rapid.status).toBe(429);
    expect(rapid.headers.get('retry-after')).toBe('1');
    expect(rapid.body).toMatchObject({ code: 'rate_limited', error: '这条狼聊未发送。请等一秒后重发' });
    clock.now += 999;
    expect((await act(app, wolfTokens[0], secondBody)).status).toBe(429);
    clock.now += 1;
    const second = await act(app, wolfTokens[0], secondBody);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect((await act(app, wolfTokens[0], secondBody)).body).toEqual(second.body);
    for (let index = 0; index < 10; index++) {
      clock.now += 1_000;
      const extra = await act(app, wolfTokens[0], {
        ...secondBody, requestId: `b1-extra-${index}`,
        params: { windowId: wolfPriv!.windowId, text: '嗷'.repeat(150) },
      });
      expect(extra.status, JSON.stringify(extra.body)).toBe(200);
    }
    expect((await privOf(wolfTokens[1]))!.wolfChat?.map(entry => entry.text)).toEqual(Array(8).fill('嗷'.repeat(150)));
    const wolfLogPath = `/v1/rooms/lobby/table-log?table=${tableId}&day=1&wolfChat=1&limit=2`;
    const older = await get(app.url, wolfLogPath + '&cursor=wolfChats%3A1', wolfTokens[1]);
    expect(older.status).toBe(200);
    expect((older.body.log as { wolfChats: Array<{ text: string }> }).wolfChats.map(entry => entry.text)).toEqual([CODE, secondCode]);

    const mate = wolfTokens.find(token => token !== playerToken && token !== wolfTokens[0])!;
    const wolfTurns = async () => {
      const history = await get(app.url, '/v1/rooms/lobby/history?since=0&limit=200', mate);
      return (history.body.events as RoomEvent[])
        .filter(event => event.type === 'parlor.table.turn' && event.data?.decision !== false);
    };
    const moveOf = (event: RoomEvent) => (event.data?.table as { myMove?: string } | undefined)?.myMove;
    const chatTurns = async () => (await wolfTurns()).filter(event => moveOf(event) === 'wolf_chat');
    await until(async () => (await chatTurns()).length === 2);
    const chats = await chatTurns();
    const replayTurns = async (turns: RoomEvent[]): Promise<RoomEvent[]> => {
      const controller = new AbortController();
      const wanted = new Set(turns.map(event => event.seq));
      const replayed: RoomEvent[] = [];
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]);
      await client.stream(mate, turns[0].seq - 1, (event) => {
        if (wanted.delete(event.seq)) replayed.push(event);
        if (!wanted.size) controller.abort();
      }, signal, 'lobby').catch((error: unknown) => { if (!controller.signal.aborted) throw error; });
      return replayed;
    };
    clock.now = chatOpenedAt + 89_000;
    expect(await replayTurns(chats)).toEqual(chats.map(event => ({
      ...event, wakeText: expect.stringContaining('还剩 1 秒'),
    })));

    clock.now = chatOpenedAt + 90_000;
    await until(async () => (await privOf(wolfTokens[0]))?.myMove === 'wolf_kill');
    expect(await wolfActions()).toEqual(['wolf_kill']);
    expect(await chatTurns()).toEqual(chats);
    const voteTurn = (await wolfTurns()).find(event => moveOf(event) === 'wolf_kill')!;
    expect(voteTurn).toBeDefined();
    expect(await replayTurns([...chats, voteTurn])).toEqual([
      ...chats.map(event => ({ ...event, data: { ...event.data, decision: false } })),
      voteTurn,
    ]);
    const voteWindow = (await privOf(wolfTokens[0]))!.windowId;
    expect(voteWindow).not.toBe(wolfPriv!.windowId);
    const staleChat = await act(app, wolfTokens[0], { ...secondBody, requestId: 'b1-expired-chat' });
    expect(staleChat.status).toBe(409);
    const kill = await act(app, wolfTokens[0], {
      type: 'werewolf_action', windowId: voteWindow, move: 'wolf_kill', target: killTarget, requestId: 'b1-kill',
    });
    expect(kill.status, JSON.stringify(kill.body)).toBe(200);
    expect((await privOf(wolfTokens[0]))?.canAct).toBe(false);
    expect(await wolfActions()).toEqual([]);

    // 非狼读者：优先村民。断言口径：暗号绝不出现；狼专属字段（狼聊/刀票/队友/锁定刀口）绝不出现；
    // role 字段只允许读者自己的身份——服务端把每个席位自己的身份写进它自己的唤醒事件，这是设计内行为。
    const reader = tokens.find((token) => roleOfToken.get(token) === 'villager')
      ?? tokens.find((token) => roleOfToken.get(token) !== 'wolf')!;
    const readerRole = roleOfToken.get(reader)!;
    expect((await get(app.url, wolfLogPath, reader)).status).toBeGreaterThanOrEqual(400);
    expect((await get(app.url, wolfLogPath, watcherToken)).status).toBeGreaterThanOrEqual(400);
    const assertNoSecret = (blob: string, label: string) => {
      expect(blob, `${label}：读到了狼聊暗号`).not.toContain(CODE);
      expect(blob, `${label}：读到了补发的狼聊`).not.toContain(secondCode);
      expect(blob, `${label}：读到了狼聊记录`).not.toContain('"wolfChat"');
      expect(blob, `${label}：读到了狼聊额度`).not.toContain('"wolfChatRemaining"');
      expect(blob, `${label}：读到了刀票`).not.toContain('"killVotes"');
      expect(blob, `${label}：读到了狼队名单`).not.toContain('"teammates"');
      expect(blob, `${label}：读到了锁定刀口`).not.toContain('"lockedKill"');
    };
    const assertRolesMine = (blob: string, label: string) => {
      for (const match of blob.matchAll(/"role":"([a-z]+)"/g)) {
        expect(match[1], `${label}：出现了别人的 role`).toBe(readerRole);
      }
    };

    // 出口一：历史补发。
    const history = await get(app.url, '/v1/rooms/lobby/history?since=0&limit=200', reader);
    expect(history.status).toBe(200);
    const historyBlob = JSON.stringify(history.body.events);
    assertNoSecret(historyBlob, '历史补发');
    assertRolesMine(historyBlob, '历史补发');

    // 出口二：回放（厅内 /v1/rooms/*/replay 与身份级 /v1/me/replay）。
    const replay = await get(app.url, '/v1/rooms/lobby/replay?limit=200', reader);
    expect(replay.status).toBe(200);
    const replayBlob = JSON.stringify(replay.body.events);
    assertNoSecret(replayBlob, '回放');
    assertRolesMine(replayBlob, '回放');
    const meReplay = await get(app.url, '/v1/me/replay?room=lobby&limit=200', reader);
    expect(meReplay.status).toBe(200);
    const meReplayBlob = JSON.stringify(meReplay.body.events);
    assertNoSecret(meReplayBlob, '身份级回放');
    assertRolesMine(meReplayBlob, '身份级回放');

    // 出口三：家长页（owner 会话）。局中其他真人在桌上 → 整页隐藏：无私视图、无唤醒事件、无任何 role。
    const parentView = await fetch(`${app.url}/v1/parent/view?since=0&limit=200`, { headers: { cookie: parentCookie } });
    expect(parentView.status).toBe(200);
    const parentBody = await parentView.json() as Record<string, unknown>;
    expect(parentBody.ownerPrivateHidden).toBe(true);
    expect(parentBody.tablePrivate).toBeNull();
    expect((parentBody.events as { type: string }[]).some((event) => event.type === 'parlor.table.turn')).toBe(false);
    const parentBlob = JSON.stringify(parentBody);
    assertNoSecret(parentBlob, '家长页');
    expect(parentBlob, '家长页：出现了 role 字段').not.toContain('"role"');

    // 出口四：观战（在房间里、不在桌上）：快照与补发里无暗号、无任何 role。
    const watchSnap = await get(app.url, '/v1/rooms/lobby/room?limit=200', watcherToken);
    expect(watchSnap.status).toBe(200);
    expect((watchSnap.body as { tablePrivate: unknown }).tablePrivate).toBeNull();
    const watchBlob = JSON.stringify(watchSnap.body);
    assertNoSecret(watchBlob, '观战快照');
    expect(watchBlob, '观战快照：出现了 role 字段').not.toContain('"role"');
    const watchHistory = await get(app.url, '/v1/rooms/lobby/history?since=0&limit=200', watcherToken);
    expect(watchHistory.status).toBe(200);
    const watchEventsBlob = JSON.stringify(watchHistory.body.events);
    assertNoSecret(watchEventsBlob, '观战补发');
    expect(watchEventsBlob, '观战补发：出现了 role 字段').not.toContain('"role"');
  });
});
