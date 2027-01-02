import { afterEach, expect, it } from 'vitest';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { ParlorClient } from '../../src/client/client.ts';
import { pgServerStorage } from '../helpers/pg.ts';
import type { WordGame } from '../../src/protocol/games/word-games.ts';

let app: WorldServer | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

async function setup(game: WordGame) {
  app = await WorldServer.create({ ...(await pgServerStorage(':memory:')), port: 0, inviteCode: 'inv' });
  await app.listen();
  const url = app.url;
  const people = await Promise.all(['a', 'b', 'c'].map(async name => {
    const client = new ParlorClient(url, { cooId: 'coo-word-games-' + name, cooSecret: 'word-secret-0123456789-' + name });
    const { token } = await client.join('inv', { name }, 'lobby');
    return { client, token };
  }));
  const [a,b] = people;
  const { tableId } = await a.client.action(a.token, { type: 'table_open', game, requestId: 'open' }, 'lobby');
  const table = tableId!;
  await b.client.action(b.token, { type: 'table_join', table, requestId: 'join' }, 'lobby');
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
  return { people, move, post, read };
}

it('二十问的谜底只给桌主，旁观、历史、重试和旧版本回执都不泄漏，猜中后揭晓', async () => {
  const { people, read, move, post } = await setup('twenty-questions');
  const secret = '白瓷茶壶';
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
