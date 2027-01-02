import { afterEach, expect, it } from 'vitest';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { ParlorClient } from '../../src/client/client.ts';
import { pgServerStorage } from '../helpers/pg.ts';
import type { WordGame } from '../../src/protocol/games/word-games.ts';

let app: WorldServer | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

async function setup(game: WordGame, size = 2) {
  const config = { ...(await pgServerStorage(':memory:')), port: 0, inviteCode: 'inv' };
  app = await WorldServer.create(config);
  await app.listen();
  const url = app.url;
  const people = await Promise.all(['a', 'b', 'c'].map(async name => {
    const client = new ParlorClient(url, { cooId: 'coo-word-games-' + name, cooSecret: 'word-secret-0123456789-' + name });
    const { token } = await client.join('inv', { name }, 'lobby');
    return { client, token };
  }));
  const [a] = people;
  const { tableId } = await a.client.action(a.token, { type: 'table_open', game, requestId: 'open' }, 'lobby');
  const table = tableId!;
  for (const player of people.slice(1, size)) {
    await player.client.action(player.token, { type: 'table_join', table, requestId: 'join' }, 'lobby');
  }
  await a.client.action(a.token, { type: 'table_start', table, requestId: 'start' }, 'lobby');
  const read = (i: number) => people[i].client.games(people[i].token, { op: 'state', table }, 'lobby') as Promise<Record<string, any>>;
  const post = async (i: number, body: Record<string, unknown>) => {
    const res = await fetch(url + '/v1/rooms/lobby/action', {
      method: 'POST', headers: { authorization: 'Bearer ' + people[i].token, 'content-type': 'application/json' },
      body: JSON.stringify({ table, ...body }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const move = async (i: number, action: string, text?: string) => {
    const state = await read(i);
    const { turnNo, revision } = state.table;
    expect(state.availableActions).toContainEqual(expect.objectContaining({ action, defaults: { turnNo } }));
    const payload = { type: 'game_action', params: { turnNo, text }, action, revision, requestId: 'move-' + turnNo };
    const reply = await post(i, payload);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return { payload, reply };
  };
  const activity = async (i: number) => {
    const res = await fetch(app!.url + '/v1/hall/ratings?view=activity', {
      headers: { authorization: 'Bearer ' + people[i].token },
    });
    expect(res.status).toBe(200);
    return (await res.json() as { mine: { games: number } }).mine.games;
  };
  return { people, move, post, read, activity, table, config };
}

it('二十问的谜底只给桌主，旁观、历史、重试和旧版本回执都不泄漏，猜中后揭晓', async () => {
  const { people, read, move, post } = await setup('twenty-questions');
  const secret = '白瓷茶壶';
  const initial = (await read(0)).table;
  const invalid = await post(0, { type: 'game_action', action: 'secret', revision: initial.revision,
    params: { turnNo: initial.turnNo, text: '\uFE0F' }, requestId: 'blank-secret' });
  expect(invalid.status).toBe(400);
  expect((await read(0)).table).toMatchObject({ turnNo: initial.turnNo, revision: initial.revision });
  const { payload, reply } = await move(0, 'secret', secret);
  expect(JSON.stringify(reply)).not.toContain(secret);
  expect((await post(0, payload)).body.revision).toEqual(reply.body.revision);
  expect((await post(0, { ...payload, requestId: 'stale' })).status).toBe(409);
  await move(1, 'ask', '它可以装水吗？');
  expect((await read(0)).tablePrivate.secret).toBe(secret);
  expect((await read(2)).tablePrivate).toBeNull();
  for (const i of [1,2]) {
    expect(JSON.stringify(await read(i))).not.toContain(secret);
    const history = await people[i].client.history(people[i].token, 0, 100, 'lobby');
    expect(JSON.stringify(history)).not.toContain(secret);
  }
  await move(0, 'yes');
  await move(1, 'guess', '白瓷 茶壶');
  expect((await read(2)).table).toMatchObject({ status: 'ended', answer: secret,
    entries: [{ result: 'yes' }, { result: 'correct' }] });
});

it('三行接龙网页动作和通用协议交错写满九行，终局释放桌锁', async () => {
  const { people, read, move, post } = await setup('story-chain');
  const { revision } = (await read(0)).table;
  const body = { type: 'story_chain_action', move: 'write', turnNo: 1, revision, text: '窗外起雾了。', requestId: 'first' };
  expect((await post(0, body)).status).toBe(200);
  expect((await post(0, body)).status).toBe(200);
  for (let i=1; i<9; i++) await move(i % 2, 'write', '故事第' + (i + 1) + '行。');
  const { table } = await read(2);
  expect(table.status).toBe('ended');
  expect(table.entries).toHaveLength(9);
  expect(table.entries[0].text).toBe(body.text);
  expect(table.entries[8].text).toBe('故事第9行。');
  const { client, token } = people[0];
  expect((await client.action(token, { type: 'table_open', game: 'twenty-questions', requestId: 'again' }, 'lobby')).tableId).toBeTruthy();
});

it.each(['story-chain', 'twenty-questions'] as const)('%s 局中改名后同步桌况、回合、动作和结算，正常对局计活跃', async game => {
  const { people, move, read, activity, table } = await setup(game);
  const story = game === 'story-chain';
  const { token, client } = people[1];
  await move(0, story ? 'write' : 'secret', story ? '第一句' : '茶\u200B壶');
  const before = await read(1);
  const renamed = await fetch(app!.url + '/v1/me/rename', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ name: '小雪' }),
  });
  expect(renamed.status).toBe(200);
  const current = await read(1);
  const snap = await client.snapshot(token, 0, 50, 'lobby');
  expect(current.table).toMatchObject({ turnNo: before.table.turnNo, revision: before.table.revision,
    deadline: before.table.deadline, turn: before.table.turn, text: expect.stringContaining('轮到小雪') });
  expect(current.tablePrivate.text).toContain('轮到小雪');
  expect(current.table.seats[1].name).toBe('小雪');
  expect(snap.tables?.[0]?.seats).toEqual(expect.arrayContaining([expect.objectContaining({ name: '小雪' })]));
  if (story) {
    for (let i = 1; i < 9; i++) await move(i % 2, 'write', '第' + (i + 1) + '句');
  } else {
    await move(1, 'ask', '能装水吗？');
    await move(0, 'yes');
    await move(1, 'guess', '茶壶');
  }
  const finished = (await read(2)).table;
  expect(finished.status).toBe('ended');
  if (!story) expect(finished.text).toContain('小雪获胜');
  const { events } = await client.history(token, 0, 100, 'lobby');
  expect(events.some(e => e.type === 'parlor.table.action' && e.text.startsWith(story ? '小雪写道' : '小雪问'))).toBe(true);
  expect(events.some(e => e.type === 'parlor.table.join' && e.text.startsWith('b '))).toBe(true);
  expect(await Promise.all([activity(0), activity(1), activity(2)])).toEqual([1, 1, 0]);
  const ranks = await app!.dbHandle.prepare('SELECT rank FROM table_seat_results WHERE table_id = ?').all(table);
  expect(ranks).toHaveLength(0);
});

it('三行接龙仅给实际续写的人计活跃，留白不算参与', async () => {
  const { move, activity } = await setup('story-chain', 3);
  for (let i = 0; i < 9; i++) {
    if (i % 3 === 2) await move(2, 'pass');
    else await move(i % 3, 'write', '第' + (i + 1) + '句');
  }
  expect(await Promise.all([activity(0), activity(1), activity(2)])).toEqual([1, 1, 0]);
});

it('二十问只有桌主出题，其他人全程跳过，双方都不计活跃', async () => {
  const { move, activity } = await setup('twenty-questions');
  await move(0, 'secret', '猫');
  for (let i = 0; i < 20; i++) await move(1, 'pass');
  expect(await Promise.all([activity(0), activity(1)])).toEqual([0, 0]);
});

it('旧快照末问待答时重启，仅给实际参与者计活跃，回答结算后才公开谜底', async () => {
  const { move, activity, config, people, table } = await setup('twenty-questions', 3);
  await move(0, 'secret', '小木马');
  for (let i = 0; i < 19; i++) await move(1 + i % 2, 'pass');
  await move(2, 'ask', '会转动吗？');
  // 旧版没有 legacySteps，且第一位猜题者虽然只跳过，快照中也记过操作。
  await app!.dbHandle.prepare("UPDATE tables SET state_json = state_json - 'legacySteps' WHERE id = ?").run(table);
  await app!.close();
  app = await WorldServer.create(config);
  await app.listen();
  const client = new ParlorClient(app.url);
  const read = (i: number) => client.games(people[i].token, { op: 'state', table }, 'lobby') as Promise<Record<string, any>>;
  const host = await read(0);
  expect(host.tablePrivate.secret).toBe('小木马');
  expect(host.table.turnNo).toBe(22);
  const spectator = new ParlorClient(app.url, { cooId: 'coo-word-games-d', cooSecret: 'word-secret-0123456789-d' });
  const { token } = await spectator.join('inv', { name: 'd' }, 'lobby');
  for (const viewer of [people[1].token, people[2].token, token]) {
    expect(JSON.stringify(await client.games(viewer, { op: 'state', table }, 'lobby'))).not.toContain('小木马');
    expect(JSON.stringify(await client.snapshot(viewer, 0, 100, 'lobby'))).not.toContain('小木马');
  }
  await client.action(people[0].token, { type: 'game_action', table, action: 'yes', params: { turnNo: 22 },
    requestId: 'answer', revision: host.table.revision }, 'lobby');
  expect((await read(2)).table).toMatchObject({ status: 'ended', answer: '小木马', winners: [host.table.host] });
  expect(await Promise.all([activity(0), activity(1), activity(2)])).toEqual([1, 0, 1]);
});
