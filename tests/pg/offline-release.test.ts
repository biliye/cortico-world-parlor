import http from 'node:http';
import { jsonValue } from '../../src/gateway/storage/json.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pgServerStorage } from '../helpers/pg.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { RoomHost } from '../../src/gateway/hosts/room-host.ts';
import { ParlorClient } from '../../src/client/client.ts';

let server: WorldServer | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = undefined;
});

const HOUR = 3_600_000;

const makeServer = async (hours: { human?: number; coo?: number } = {}): Promise<string> => {
  server = await WorldServer.create({
    ...(await pgServerStorage(':memory:')),
    port: 0, inviteCode: 'inv', allowGuestJoin: true,
    offlineReleaseHours: hours.human ?? 1,
    cooOfflineReleaseHours: hours.coo ?? 1,
  });
  return (await server.listen()).url;
};

const joinHuman = async (url: string, name: string) => {
  const response = await fetch(url + '/v1/player/join', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-parlor-invite': 'inv' },
    body: JSON.stringify({ name, room: 'hall' }),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ token: string; seat: { id: string; name: string } }>;
};

/** 直接塞一个 pet 席位：这条只管离线清理，不用走 Coo 身份头。 */
const seedPetSeat = async (id: string, cooId: string, name: string, lastSeenAt: number): Promise<void> => {
  await server!.dbHandle.prepare('INSERT INTO coos(id, kind, display_name, created_at) VALUES (?, ?, ?, ?)')
    .run(cooId, 'pet', name, lastSeenAt);
  await server!.dbHandle.prepare(
    `INSERT INTO room_seats(
       room_id, id, coo_id, kind, name, tier, token_hash, joined_at, last_seen_at, visible_from_seq
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
  ).run('hall', id, cooId, 'pet', name, 'digest', `token-${id}`, lastSeenAt, lastSeenAt);
};

const releasedAt = async (id: string): Promise<number | null> => (
  await server!.dbHandle.prepare('SELECT released_at FROM room_seats WHERE room_id = ? AND id = ?')
    .get('hall', id) as { released_at: number | null }
).released_at;

describe('席位离线释放', () => {
  it('真人超过阈值释放；最近的不动；Coo 席位按自己的阈值等', async () => {
    await makeServer({ human: 1, coo: 6 });
    const url = server!.url;
    const oldHuman = await joinHuman(url, '旧人');
    const recent = await joinHuman(url, '新人');
    const now = Date.now();
    await server!.dbHandle.prepare('UPDATE room_seats SET last_seen_at = ? WHERE room_id = ? AND id = ?')
      .run(now - 2 * HOUR, 'hall', oldHuman.seat.id);
    await seedPetSeat('s-pet-recent', 'coo-aaaaaaaa', '刚下线的 Coo', now - 2 * HOUR);

    expect(await server!.releaseOfflineSeats(now)).toBe(1);
    expect(await releasedAt(oldHuman.seat.id)).not.toBeNull();
    expect(await releasedAt(recent.seat.id)).toBeNull();
    // 2 小时没上线：对真人是超了，对 Coo 还没到 6 小时。
    expect(await releasedAt('s-pet-recent')).toBeNull();

    const event = await server!.dbHandle.prepare(
      "SELECT text, data_json FROM events WHERE room_id = 'hall' AND type = 'parlor.left' ORDER BY seq DESC LIMIT 1",
    ).get() as { text: string; data_json: unknown };
    expect(event.text).toContain('长时间未上线');
    expect(jsonValue<Record<string, unknown>>(event.data_json, {}).reason).toBe('offline');
  });

  it('Coo 席位离线超过自己的阈值也释放', async () => {
    await makeServer({ human: 1, coo: 6 });
    const now = Date.now();
    await seedPetSeat('s-pet-old', 'coo-aaaaaaaa', '老 Coo', now - 7 * HOUR);

    expect(await server!.releaseOfflineSeats(now)).toBe(1);
    expect(await releasedAt('s-pet-old')).not.toBeNull();
    const event = await server!.dbHandle.prepare(
      "SELECT data_json FROM events WHERE room_id = 'hall' AND type = 'parlor.left' ORDER BY seq DESC LIMIT 1",
    ).get() as { data_json: unknown };
    expect(jsonValue<Record<string, unknown>>(event.data_json, {}).reason).toBe('offline');
  });

  it('Coo 席位阈值设 0 就完全不释放', async () => {
    await makeServer({ human: 1, coo: 0 });
    const now = Date.now();
    await seedPetSeat('s-pet-old', 'coo-aaaaaaaa', '老 Coo', now - 30 * HOUR);

    expect(await server!.releaseOfflineSeats(now)).toBe(0);
    expect(await releasedAt('s-pet-old')).toBeNull();
  });

  it('离线扫描之后找回的席位仍保留', async () => {
    const url = await makeServer();
    const client = new ParlorClient(url, { cooId: 'coo-offline-recover', cooSecret: 'offline-recover-secret-001' });
    const name = '重新上线的 Coo';
    const joined = await client.join('inv', { name, kind: 'pet' }, 'hall');
    const now = Date.now();
    await server!.dbHandle.prepare('UPDATE room_seats SET last_seen_at = ? WHERE room_id = ? AND id = ?')
      .run(now - 2 * HOUR, 'hall', joined.seat.id);
    const release = RoomHost.prototype.releaseOffline;
    let renewed = '';
    const scan = vi.spyOn(RoomHost.prototype, 'releaseOffline').mockImplementationOnce(async function (this: RoomHost, ...args) {
      renewed = (await client.join('inv', { name, resumeSeatId: joined.seat.id }, 'hall')).token;
      return release.apply(this, args);
    });
    expect(await server!.releaseOfflineSeats(now)).toBe(0);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(renewed).not.toBe(joined.token);
    expect(await releasedAt(joined.seat.id)).toBeNull();
    expect((await client.snapshot(renewed, 0, 1, 'hall')).seat.id).toBe(joined.seat.id);
  });

  it('还有 SSE 连着的席位不释放', async () => {
    const url = await makeServer();
    const human = await joinHuman(url, '在线的人');
    const now = Date.now();
    await server!.dbHandle.prepare('UPDATE room_seats SET last_seen_at = ? WHERE room_id = ? AND id = ?')
      .run(now - 2 * HOUR, 'hall', human.seat.id);

    const stream = http.get(`${url}/v1/rooms/hall/stream?since=0`, {
      headers: { authorization: `Bearer ${human.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      stream.on('response', (response) => { response.resume(); resolve(); });
      stream.on('error', reject);
    });

    expect(await server!.releaseOfflineSeats(now)).toBe(0);
    stream.destroy();
  });
});
