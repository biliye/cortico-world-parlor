import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { ParlorClient } from '../../src/client/client.ts';
import { AeroplaneTable } from '../../src/gateway/games/aeroplane-table.ts';
import { gameById } from '../../src/gateway/games/registry.ts';
import { PgDb } from '../../src/gateway/storage/postgres.ts';
import { pgServerStorage } from '../helpers/pg.ts';

let app: WorldServer | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

async function start(storage?: Awaited<ReturnType<typeof pgServerStorage>>) {
  app = await WorldServer.create({ ...(storage ?? await pgServerStorage(':memory:')), port: 0, inviteCode: 'inv' });
  await app.listen();
  const players = await Promise.all(['a', 'b', 'c'].map(async suffix => {
    const client = new ParlorClient(app!.url, { cooId: `coo-generic-${suffix}`, cooSecret: `secret-generic-${suffix}-0123456789` });
    const joined = await client.join('inv', { name: suffix }, 'lobby');
    return { client, token: joined.token };
  }));
  return players;
}

async function post(token: string, body: unknown) {
  const response = await fetch(`${app!.url}/v1/rooms/lobby/action`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

describe('飞行棋 HTTP 网关（真实 PG）', () => {
  it.each([
    { label: '正常赛果累计会馆活跃', malformed: false },
    { label: '无效赛果保留战绩和跳过原因', malformed: true },
  ])('未开等级榜的飞行棋 $label', async ({ malformed }) => {
    const create = vi.spyOn(gameById('aeroplane')!, 'create').mockImplementation(({ host, turnMs }) =>
      new AeroplaneTable({ host, turnMs, rollDie: () => 1, firstSeat: () => 0 }));
    const act = AeroplaneTable.prototype.act;
    const malformedResult = malformed ? vi.spyOn(AeroplaneTable.prototype, 'act').mockImplementation(function (this: AeroplaneTable, ...args) {
      const step = act.apply(this, args);
      return step.ended ? { ...step, seatResults: [] } : step;
    }) : undefined;
    try {
      const storage = await pgServerStorage(':memory:');
      const [a, b, spectator] = await start(storage);
      const all = (player: typeof a) => player.client.games(player.token, { op: 'ratings', view: 'activity' });
      expect(await all(a)).toMatchObject({ rows: [], mine: { games: 0 } });
      const opened = await a.client.action(a.token, { type: 'table_open', game: 'aeroplane', requestId: 'activity-open' }, 'lobby');
      const table = opened.tableId!;
      await b.client.action(b.token, { type: 'table_join', table, requestId: 'activity-join' }, 'lobby');
      await a.client.action(a.token, { type: 'table_start', table, requestId: 'activity-start' }, 'lobby');
      for (const [index, player, action] of [[1, a, 'roll'], [2, b, 'roll'], [3, a, 'resign']] as const) {
        const state = await player.client.games(player.token, { op: 'state', table }, 'lobby');
        const revision = (state.table as { revision: number }).revision;
        expect((await post(player.token, {
          type: 'game_action', action, params: {}, table, requestId: `activity-action-${index}`, revision,
        })).status).toBe(200);
      }
      if (malformed) {
        expect(await all(a)).toMatchObject({ rows: [], mine: { games: 0 } });
        const db = await PgDb.open({ url: storage.databaseUrl! });
        try {
          expect(await db.prepare(`SELECT f.kind, f.payload_json, l.kind AS ledger_kind
            FROM table_finalizations f JOIN ledger_entries l ON l.id = f.entry_id WHERE f.table_id = ?`).get(table))
            .toMatchObject({ kind: 'result', ledger_kind: 'game', payload_json: { activitySkipped: 'invalid_seat_results' } });
        } finally {
          await db.close();
        }
        return;
      }
      expect(await all(a)).toMatchObject({ mine: { games: 1, position: 1 }, rows: [{ name: 'a' }, { name: 'b' }] });
      expect(await all(b)).toMatchObject({ mine: { games: 1, position: 1 } });
      expect(await all(spectator)).toMatchObject({ mine: { games: 0, position: null } });
    } finally {
      malformedResult?.mockRestore();
      create.mockRestore();
    }
  });

  it('飞行棋两人开桌，掷骰、选飞机与认输共用严格版本和幂等回执', async () => {
    const create = vi.spyOn(gameById('aeroplane')!, 'create').mockImplementation(({ host, turnMs }) =>
      new AeroplaneTable({ host, turnMs, rollDie: () => 6, firstSeat: () => 0 }));
    try {
      const [a, b, spectator] = await start();
      const catalog = await a.client.games(a.token, { op: 'list' }, 'lobby');
      expect(catalog.games).toContainEqual(expect.objectContaining({ id: 'aeroplane', label: '飞行棋' }));
      const opened = await a.client.action(a.token, { type: 'table_open', game: 'aeroplane', requestId: 'flight-open' }, 'lobby');
      const table = opened.tableId!;
      await b.client.action(b.token, { type: 'table_join', table, requestId: 'flight-join' }, 'lobby');
      await a.client.action(a.token, { type: 'table_start', table, requestId: 'flight-start' }, 'lobby');
      const read = (player: typeof a) => player.client.games(player.token, { op: 'state', table }, 'lobby') as Promise<Record<string, any>>;
      const initial = await read(a);
      expect(initial.table).toMatchObject({ capacity: 4, phase: 'await_roll', seats: [{ planes: [-1, -1, -1, -1] }, { planes: [-1, -1, -1, -1] }] });
      expect(initial.availableActions).toMatchObject([{ action: 'roll' }, { action: 'resign' }]);

      const roll = { type: 'game_action', action: 'roll', params: {}, table, requestId: 'flight-roll', revision: initial.table.revision };
      expect((await post(spectator.token, roll)).status).toBe(403);
      const rolled = await post(a.token, roll);
      expect(rolled.status).toBe(200);
      expect((await post(a.token, roll)).body).toEqual(rolled.body);
      const choice = await read(a);
      expect(choice).toMatchObject({ table: { phase: 'await_move', die: 6 }, availableActions: [{ action: 'move' }, { action: 'resign' }] });
      expect(choice.tablePrivate.moves.map((move: { plane: number }) => move.plane)).toEqual([1, 2, 3, 4]);
      expect(await read(spectator)).toMatchObject({ table: { die: 6 }, tablePrivate: null, availableActions: [] });

      const move = { type: 'aeroplane_action', action: 'move', plane: 2, table, requestId: 'flight-move', revision: choice.table.revision };
      expect((await post(a.token, { ...move, revision: initial.table.revision })).status).toBe(409);
      expect((await post(a.token, move)).status).toBe(200);
      const after = await read(a);
      expect(after.table).toMatchObject({ phase: 'await_roll', revision: choice.table.revision + 1 });
      expect(after.table.seats[0].planes).toEqual([-1, 0, -1, -1]);
      expect(after.availableActions).toMatchObject([{ action: 'roll' }, { action: 'resign' }]);

      const resign = { type: 'game_action', action: 'resign', params: {}, table, requestId: 'flight-resign', revision: after.table.revision };
      expect((await post(a.token, { ...resign, revision: choice.table.revision })).status).toBe(409);
      const ended = await post(a.token, resign);
      expect(ended.status).toBe(200);
      expect((await post(a.token, resign)).body).toEqual(ended.body);
      expect(await read(b)).toMatchObject({
        table: {
          status: 'ended', endReason: 'resign', winners: [after.table.seats[1].id],
          seats: [{ resigned: true, planes: [-1, -1, -1, -1] }, { id: after.table.seats[1].id }],
        },
        availableActions: [],
      });
    } finally {
      create.mockRestore();
    }
  });
});
