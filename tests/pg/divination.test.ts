import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ParlorClient } from '../../src/client/client.ts';
import { CooAccountDb } from '../../src/gateway/db/coo-account-db.ts';
import { migrate } from '../../src/gateway/db/db.ts';
import { resolveCoins } from '../../src/gateway/divination/divination-coins.ts';
import { DivinationDb } from '../../src/gateway/db/divination-db.ts';
import { divinationDay } from '../../src/gateway/divination/divination-lots.ts';
import { DIVINATION_BOARD_LIMIT, DIVINATION_COINS_REQUEST, DIVINATION_REQUEST, DIVINATION_ROOM,
  type CoinToss, type DivinationDay, type DivinationDraw, type DivinationLotDraw, type DivinationView,
} from '../../src/protocol/divination-protocol.ts';
import { EventDb } from '../../src/gateway/db/event-db.ts';
import { MailDb } from '../../src/gateway/db/mail-db.ts';
import { createRoom, getRoom } from '../../src/gateway/db/room-seat-db.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { pgServerStorage } from '../helpers/pg.ts';
import { closeTestDb, openTestDb } from '../helpers/test-db.ts';

const { drawIndex } = vi.hoisted(() => ({ drawIndex: vi.fn() }));
vi.mock('node:crypto', async (original) => ({
  ...await original<typeof import('node:crypto')>(), randomInt: drawIndex,
}));

it('以北京时间零点轮换三支头签', () => {
  const before = Date.parse('2026-11-20T15:59:59.999Z');
  const first = divinationDay(before);
  const next = divinationDay(before + 1);
  const third = divinationDay(before + 86_400_001);
  expect([first.key, next.key, third.key]).toEqual(['2026-11-20', '2026-11-21', '2026-11-22']);
  expect([first.head, next.head, third.head].sort((a, b) => a - b)).toEqual([3, 11, 22]);
  expect(divinationDay(before + 1 + 2 * 86_400_000).head).toBe(first.head);
});

it('从 PG schema 20 升级时增设签表并保留既有家长绑定', async () => {
  const db = await openTestDb();
  try {
    await db.exec("DROP TABLE divination_draws; UPDATE meta SET value = '20' WHERE key = 'schema_version';");
    const accounts = new CooAccountDb(db);
    const child = 'coo-legacy-divination';
    await accounts.registerCoo(child, 'divination-legacy-secret', 'pet', '老茶客');
    const { account } = await accounts.ensureAccount(child);
    await migrate(db);
    await migrate(db);
    expect(await accounts.byId(account.id)).toMatchObject({ cooId: child });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM divination_draws').get()).toEqual({ n: 0 });
  } finally { await closeTestDb(db); }
});

it('从 PG schema 23 升级时保留旧签、大写请求号、解读和已用额度', async () => {
  const db = await openTestDb();
  try {
    let now = Date.parse('2026-11-21T15:59:59Z');
    const accounts = new CooAccountDb(db);
    const child = 'coo-existing-lot';
    const id = randomUUID();
    const requestId = 'A24305E1-1000-4000-8000-ABCDEF012345';
    await accounts.registerCoo(child, 'divination-existing-lot-secret', 'pet', '老茶客');
    const { account } = await accounts.ensureAccount(child);
    await db.exec(`ALTER TABLE divination_draws DROP COLUMN coin_rolls;
      ALTER TABLE divination_draws ALTER COLUMN lot_number SET NOT NULL;
      ALTER TABLE divination_draws ALTER COLUMN lot_grade SET NOT NULL;
      UPDATE meta SET value = '23' WHERE key = 'schema_version';`);
    await db.exec("INSERT INTO coos(id, kind, display_name, created_at) VALUES ('system-owner', 'system', '系统', 0) ON CONFLICT DO NOTHING;");
    await createRoom(db, { id: DIVINATION_ROOM, name: '问卦阁', ownerCooId: 'system-owner', visibility: 'public',
      topic: '家长抽签，自家 Coo 解签。这里可以看今日红榜、聊聊签。' }, now);
    await db.prepare(`INSERT INTO divination_draws
      (id, account_id, coo_id, player_coo_id, day_key, request_id, display_name, lot_number, lot_grade,
        is_head, drawn_at, interpretation, interpreted_at)
      VALUES (?, ?, ?, ?, ?, ?, '老茶客的家长', 6, '上吉', 0, ?, '旧解读', ?)`)
      .run(id, account.id, child, child, divinationDay(now).key, requestId, now, now);
    await migrate(db);
    expect((await getRoom(db, DIVINATION_ROOM))?.topic).toContain('求签或摇铜钱');
    const divination = new DivinationDb(db, () => now, () => {});
    const existing = await divination.today(account.id);
    expect(existing.draw).toMatchObject({ id, lot: { number: 6 }, interpretation: '旧解读' });
    expect(await divination.unread(account.id, true)).toEqual(existing.draw);
    const getPlayer = vi.fn();
    const attempt = await divination.draw(account, { method: 'coins', step: 1, requestId: randomUUID() }, 'hall', getPlayer);
    expect(attempt.view.draw).toEqual(existing.draw);
    now += 1_000;
    const replay = await divination.draw(account, { requestId }, 'hall', getPlayer);
    expect(replay).toEqual({ view: { day: '2026-11-22', draw: existing.draw } });
    expect((await divination.today(account.id)).draw).toBeNull();
    expect(getPlayer).not.toHaveBeenCalled();
  } finally { await closeTestDb(db); }
});

it('今日红榜只取同一天最新的 50 条', async () => {
  const db = await openTestDb();
  try {
    const now = Date.parse('2026-11-21T10:00:00Z');
    const total = DIVINATION_BOARD_LIMIT + 2;
    await db.prepare(`INSERT INTO coos (id, kind, created_at)
      SELECT 'coo-board-' || n, 'pet', 0 FROM generate_series(1, ?::int) AS n`).run(total);
    await db.prepare(`INSERT INTO accounts (id, coo_id, display_name, owner_key_hash, created_at)
      SELECT 'board-' || n, 'coo-board-' || n, '家长 ' || n, 'hash-' || n, 0 FROM generate_series(1, ?::int) AS n`).run(total);
    await db.prepare(`INSERT INTO divination_draws
      (id, account_id, coo_id, player_coo_id, day_key, request_id, display_name, lot_number, lot_grade, is_head, drawn_at)
      SELECT id, id, coo_id, coo_id, ?, id, display_name, 6, '上吉', 0, split_part(id, '-', 2)::bigint FROM accounts`)
      .run(divinationDay(now).key);
    const { board } = await new DivinationDb(db, () => now, () => {}).today();
    expect(board.map(entry => entry.name)).toEqual(Array.from({ length: DIVINATION_BOARD_LIMIT }, (_, index) => `家长 ${total - index}`));
  } finally { await closeTestDb(db); }
});

it('头签播报写入失败时仍保存抽签和来信', async () => {
  const now = Date.parse('2026-11-21T10:00:00Z');
  const server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), inviteCode: 'head-failure', now: () => now });
  try {
    await server.listen();
    const child = new ParlorClient(server.url, { cooId: 'coo-head-failure', cooSecret: 'divination-head-failure-secret' });
    const joined = await child.join('head-failure', { name: '阿岚', kind: 'pet' }, 'lobby');
    const session = await fetch(server.url + '/v1/parent/session', {
      method: 'POST', body: JSON.stringify({ key: joined.ownerKey }),
    });
    const cookie = session.headers.get('set-cookie')!.split(';')[0];
    await server.dbHandle.exec(`
      CREATE FUNCTION fail_head_announcement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'head announcement unavailable'; END; $$;
      CREATE TRIGGER fail_head_announcement BEFORE INSERT ON events FOR EACH ROW
        WHEN (NEW.data_json->>'divination' = 'true') EXECUTE FUNCTION fail_head_announcement();
    `);
    const requestId = randomUUID();
    const draw = () => fetch(server.url + '/v1/divination/draw', {
      method: 'POST', headers: { cookie }, body: JSON.stringify({ requestId }),
    });
    drawIndex.mockReturnValue(divinationDay(now).head - 1);
    const response = await draw();
    expect(response.status).toBe(200);
    const first = await response.json() as { draw: DivinationLotDraw };
    expect(first.draw.head).toBe(true);
    expect(await (await draw()).json()).toEqual(first);
    const mail = await child.mail(joined.token, 10, true, 'lobby', true);
    expect(mail.items.filter(item => item.action === DIVINATION_REQUEST)).toHaveLength(1);
    expect(await server.dbHandle.prepare(`SELECT COUNT(*) AS n FROM events WHERE room_id = ? AND data_json->>'divination' = 'true'`)
      .get(server.hallId)).toEqual({ n: 0 });
  } finally { await server.close(); }
});

it('现有客厅占用问卦阁编号时保留原房间权限与开桌能力', async () => {
  drawIndex.mockReturnValue(0);
  const server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), inviteCode: 'legacy-room', defaultRoomId: DIVINATION_ROOM });
  try {
    await server.listen();
    const response = await fetch(server.url + '/healthz');
    const health = await response.json() as { capabilities: string[] };
    expect(health.capabilities).not.toContain('divination-v1');
    expect((await fetch(server.url + '/v1/divination/room')).status).toBe(404);
    const client = new ParlorClient(server.url, { cooId: 'coo-legacy-room', cooSecret: 'divination-existing-room-secret' });
    const { token } = await client.join('legacy-room', { name: '原来的茶客', kind: 'pet' }, DIVINATION_ROOM);
    expect(await client.action(token, { type: 'table_open', game: 'ddz', requestId: randomUUID() }, DIVINATION_ROOM))
      .toMatchObject({ tableId: expect.any(String) });
    expect(await client.action(token, { type: 'say', text: '原客厅还能聊' }, DIVINATION_ROOM))
      .toMatchObject({ event: { text: '原客厅还能聊' } });
  } finally { await server.close(); }
});

it.each([
  {
    scenario: '替换旧默认简介',
    topic: '家长每天可求签或摇铜钱，自家 Coo 回信解读。阁内可以看红榜、聊闲话。',
    expected: '家长每天可求签或摇铜钱，自家 Coo 回信解读。阁内可以看今日红榜。',
  },
  { scenario: '保留自定义简介', topic: '茶余求签，看今日红榜。', expected: '茶余求签，看今日红榜。' },
])('关闭阁中闲话时$scenario，并保留历史消息', async ({ topic, expected }) => {
  const options = await pgServerStorage(':memory:');
  const now = Date.parse('2026-11-30T10:00:00Z');
  const previous = await WorldServer.create(options);
  let historySeq: number;
  try {
    await previous.dbHandle.prepare('UPDATE rooms SET topic = ? WHERE id = ?').run(topic, DIVINATION_ROOM);
    const event = await new EventDb(previous.dbHandle).append(DIVINATION_ROOM, {
      type: 'parlor.say', ts: now, from: 'system', scope: { kind: 'room' },
      text: '以前的闲话', data: { name: '老茶客' },
    });
    historySeq = event.seq;
  } finally { await previous.close(); }

  const server = await WorldServer.create(options);
  try {
    expect((await getRoom(server.dbHandle, DIVINATION_ROOM))?.topic).toBe(expected);
    expect(await server.dbHandle.prepare("SELECT text FROM events WHERE room_id = ? AND seq = ? AND type = 'parlor.say'")
      .get(DIVINATION_ROOM, historySeq)).toEqual({ text: '以前的闲话' });
    await server.listen();
    const response = await fetch(server.url + '/v1/divination/room?coins=1');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ chat: [], canChat: false });
  } finally { await server.close(); }
});

it('抽签发私信、头签只播一次，解签跨午夜仍对应原签，红榜只公开必要信息', async () => {
  let now = Date.parse('2026-11-20T15:59:45Z');
  const server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), inviteCode: 'lot-invite', now: () => now });
  try {
    await server.listen();
    const request = (path: string, cookie = '', body?: unknown) => fetch(server.url + path, {
      headers: { cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    const enter = async (name: string, id: string, room: string) => {
      const client = new ParlorClient(server.url, { cooId: `coo-${id}`, cooSecret: `divination-${id}-secret-key` });
      const joined = await client.join('lot-invite', { name, kind: 'pet' }, room);
      const response = await request('/v1/parent/session', '', { key: joined.ownerKey });
      expect(response.status).toBe(200);
      return { client, token: joined.token, cookie: response.headers.get('set-cookie')!.split(';')[0] };
    };
    const child = await enter('阿岚', 'divination-first', 'lobby');
    const other = await enter('南枝', 'divination-other', 'hall');
    const visitor = await enter('小满', 'divination-chat', DIVINATION_ROOM);
    const state = (cookie?: string) => request('/v1/divination/room', cookie).then(r => r.json() as Promise<DivinationView>);
    const unread = (cookie?: string) => request('/v1/divination/unread', cookie)
      .then(r => r.json() as Promise<{ canReceive: boolean; draw: DivinationDraw | null }>);
    const draw = async (cookie: string, requestId: string = randomUUID()): Promise<DivinationLotDraw> => {
      const response = await request('/v1/divination/draw', cookie, { requestId });
      expect(response.status).toBe(200);
      return ((await response.json()) as { draw: DivinationLotDraw }).draw;
    };
    expect((await request('/v1/divination/draw', '', { requestId: randomUUID() })).status).toBe(401);
    expect((await request('/v1/divination/chat', child.cookie, { text: '大家晚上好' })).status).toBe(404);
    expect(await state(child.cookie)).toMatchObject({ chat: [], canChat: false });
    expect(await unread()).toEqual({ canReceive: false, draw: null });
    const directory = await request('/v1/rooms').then(r => r.json() as Promise<{ rooms: unknown[] }>);
    expect(directory.rooms).toContainEqual(expect.objectContaining({ id: DIVINATION_ROOM, name: '问卦阁' }));
    await expect(visitor.client.action(visitor.token, { type: 'table_open', game: 'ddz', requestId: randomUUID() }, DIVINATION_ROOM))
      .rejects.toMatchObject({ status: 409 });
    await expect(visitor.client.action(visitor.token, { type: 'say', text: '来坐坐！' }, DIVINATION_ROOM))
      .rejects.toMatchObject({ status: 409 });
    expect(await other.client.action(other.token, { type: 'say', text: '大厅见！' }, 'hall'))
      .toMatchObject({ event: { text: '大厅见！' } });

    drawIndex.mockReturnValueOnce(divinationDay(now).head - 1).mockReturnValueOnce(5).mockReturnValue(0);
    const originalRequest = randomUUID();
    const [first, duplicate] = await Promise.all([draw(child.cookie, originalRequest), draw(child.cookie)]);
    expect(duplicate).toEqual(first);
    const player = await server.dbHandle.prepare(
      'SELECT p.display_name FROM accounts a JOIN coos p ON p.id = a.player_coo_id WHERE a.coo_id = ?',
    ).get('coo-divination-first');
    expect(player).toMatchObject({ display_name: '阿岚的家长' });
    // Ensure the request used for the midnight replay is the one that won the race.
    const stored = await server.dbHandle.prepare('SELECT request_id FROM divination_draws WHERE id = ?')
      .get<{ request_id: string }>(first.id);
    expect(first.head).toBe(true);
    now += 1_000;
    const ordinaryGood = await draw(other.cookie);
    expect(ordinaryGood).toMatchObject({ head: false, lot: { number: 6, grade: '上吉' } });
    await draw(visitor.cookie);
    expect(await state()).toMatchObject({ canDraw: false, draw: null, board: [
      { number: 6, head: false }, { number: first.lot.number, head: true },
    ] });
    expect((await state()).board.every(entry => !('poem' in entry) && !('interpretation' in entry))).toBe(true);
    const hall = await other.client.history(other.token, 0, 30, 'hall');
    expect(hall.events.filter(event => event.data?.divination === true)).toMatchObject([
      { text: expect.stringMatching(/^恭喜 .+ 在问卦阁抽中了头签！$/), scope: { kind: 'room' } },
    ]);

    const mailbox = await child.client.mail(child.token, 10, true, 'lobby', true);
    const letters = mailbox.items.filter(item => item.action === DIVINATION_REQUEST);
    expect(letters).toHaveLength(1);
    expect(letters[0].text).toContain(first.lot.poem);
    expect(letters[0].text).toContain('24 小时内');
    const reply = JSON.parse(letters[0].text.match(/parlor_message (\{[^\n]+?\})回信/)![1]);
    const notices = await child.client.history(child.token, 0, 30, 'lobby');
    expect(notices.events.filter(event => event.type === 'parlor.whisper')).toMatchObject([
      { text: letters[0].text, data: { mail: { seq: letters[0].seq } }, scope: { kind: 'seat' } },
    ]);
    const parentView = await request('/v1/parent/view', child.cookie).then(r => r.json());
    expect(parentView).toMatchObject({
      mail: expect.arrayContaining([expect.objectContaining({ action: DIVINATION_REQUEST, text: expect.stringContaining('正在等解签') })]),
      events: expect.arrayContaining([expect.objectContaining({ type: 'parlor.whisper', text: expect.stringContaining('正在等解签') })]),
    });
    expect(JSON.stringify(parentView)).not.toContain('parlor_message');
    const send = (who: typeof child, text: string, room: string, intro = '') => who.client.action(who.token, {
      type: 'whisper', to: reply.to, text: intro + reply.text.replace('你的解读', text),
    }, room);
    await expect(send(other, '冒名解签', 'hall')).rejects.toMatchObject({ status: 409 });

    const malformed = `解签【${first.id}】这封先当私信。`;
    expect(await child.client.action(child.token, { type: 'whisper', to: reply.to, text: malformed }, 'lobby'))
      .toMatchObject({ notice: expect.stringContaining('请把来信里的') });
    expect((await new MailDb(server.dbHandle).thread(reply.to, 'coo-divination-first')).messages)
      .toContainEqual(expect.objectContaining({ text: malformed }));
    expect(await unread(child.cookie)).toEqual({ canReceive: true, draw: null });

    now = Date.parse('2026-11-20T16:00:00Z');
    expect(await state(child.cookie)).toMatchObject({ day: '2026-11-21', board: [], draw: null });
    expect(await draw(child.cookie, stored!.request_id)).toEqual(first);
    const second = await draw(child.cookie);
    expect(second).toMatchObject({ day: '2026-11-21', head: false, interpretation: null });
    expect(second.id).not.toBe(first.id);
    const replies = await Promise.allSettled([
      send(child, '今晚可以和我一起喝茶。', 'lobby', '我来回这支签。\n'),
      send(child, '今晚可以和我一起喝茶。', 'lobby', '我来回这支签。\n'),
    ]);
    expect(replies).toContainEqual(expect.objectContaining({ status: 'fulfilled' }));
    expect(replies).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ status: 409 }) });
    expect(await unread(child.cookie)).toMatchObject({ draw: { id: first.id, interpretation: '今晚可以和我一起喝茶。' } });
    expect(await unread(other.cookie)).toEqual({ canReceive: true, draw: null });
    expect((await state(child.cookie)).draw).toEqual(second);
    await request('/v1/divination/seen', other.cookie, { id: first.id });
    expect((await unread(child.cookie)).draw?.id).toBe(first.id);
    await request('/v1/divination/seen', child.cookie, { id: first.id });
    expect(await unread(child.cookie)).toEqual({ canReceive: true, draw: null });

    const accounts = new CooAccountDb(server.dbHandle, { now: () => now });
    const identity = { cooId: 'coo-divination-away', cooSecret: 'divination-away-secret' };
    await accounts.registerCoo(identity.cooId, identity.cooSecret, 'pet', '常小满');
    const offline = await accounts.ensureAccount(identity.cooId);
    const login = await request('/v1/parent/session', '', { key: offline.ownerKey });
    const offlineDraw = await draw(login.headers.get('set-cookie')!.split(';')[0]);
    const offlineMail = await new ParlorClient(server.url, identity).mailAsIdentity(10, true);
    expect(offlineMail.items).toContainEqual(expect.objectContaining({ action: DIVINATION_REQUEST, text: expect.stringContaining(offlineDraw.id) }));

    now += 24 * 3_600_000;
    const lateText = `【解签 ${second.id}】迟来的一句话。`;
    await expect(other.client.action(other.token, { type: 'whisper', to: reply.to, text: lateText }, 'hall'))
      .rejects.toMatchObject({ status: 409 });
    const late = await child.client.action(child.token, { type: 'whisper', to: reply.to, text: lateText }, 'lobby');
    expect(late).toMatchObject({ notice: expect.stringContaining('普通私信') });
    const parentInbox = await new MailDb(server.dbHandle).thread(reply.to, 'coo-divination-first');
    expect(parentInbox.messages.some(item => item.text === '迟来的一句话。')).toBe(true);
    expect(await unread(child.cookie)).toEqual({ canReceive: true, draw: null });
  } finally { await server.close(); }
});

it('六爻按初爻至上爻查卦，全部 4096 种阴阳动静组合均有卦辞，只有动爻才产生变卦', () => {
  const tosses: CoinToss[] = [[2, 2, 2], [3, 2, 2], [3, 3, 2], [3, 3, 3]];
  expect(resolveCoins([1, 2, 1, 1, 1, 3].map(i => tosses[i]))).toMatchObject({
    primary: { name: '天火同人' }, changed: { name: '泽火革' }, moving: [{ index: 5, text: expect.stringContaining('上九') }],
  });
  for (let combination = 0; combination < 4096; combination++) {
    const states = Array.from({ length: 6 }, (_, index) => (combination >> (index * 2)) & 3);
    const moving = states.flatMap((state, index) => state === 0 || state === 3 ? [index] : []);
    const result = resolveCoins(states.map(state => tosses[state]));
    expect(result.primary.judgment).toBeTruthy();
    expect(result.moving.map(line => line.index)).toEqual(moving);
    expect(!!result.changed).toBe(moving.length > 0);
  }
});

it('铜钱卦与求签共用每日额度，续摇幂等，成卦后只寄一封可私密回信的邮件', async () => {
  let now = Date.parse('2026-11-29T15:59:20Z');
  const server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), inviteCode: 'coins-invite', now: () => now });
  try {
    await server.listen();
    const request = (path: string, cookie = '', body?: object) => fetch(server.url + path, {
      headers: { cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    const enter = async (id: string) => {
      const client = new ParlorClient(server.url, { cooId: `coo-${id}`, cooSecret: `divination-${id}-secret` });
      const joined = await client.join('coins-invite', { name: id, kind: 'pet' }, 'lobby');
      const response = await request('/v1/parent/session', '', { key: joined.ownerKey });
      expect(response.status).toBe(200);
      return { client, token: joined.token, cookie: response.headers.get('set-cookie')!.split(';')[0] };
    };
    const parent = await enter('coins-family');
    const other = await enter('coins-neighbor');
    const room = (cookie = '', modern = true) => request(`/v1/divination/room${modern ? '?coins=1' : ''}`, cookie)
      .then(r => r.json() as Promise<DivinationView>);
    const draw = async (body: object, cookie = parent.cookie) => {
      const response = await request('/v1/divination/draw', cookie, body);
      expect(response.status).toBe(200);
      return response.json() as Promise<DivinationDay>;
    };
    const coinRequest = (step = 1, castId?: string) => ({ method: 'coins', step, castId, requestId: randomUUID() });
    const lotRequest = () => ({ method: 'lot', requestId: randomUUID() });
    const mailbox = async () => (await parent.client.mail(parent.token, 10, true, 'lobby', true)).items
      .filter(item => item.action === DIVINATION_COINS_REQUEST);
    const unread = (cookie: string, modern = true) => request(`/v1/divination/unread${modern ? '?coins=1' : ''}`, cookie)
      .then(r => r.json() as Promise<{ draw: DivinationDraw | null; accountId?: string | null }>);

    const coinBits = [1, 0, 0, 1, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 1];
    drawIndex.mockImplementation(max => max === 2 ? coinBits.shift() ?? 0 : 5);
    const parentId = (await room(parent.cookie)).accountId;
    const otherId = (await room(other.cookie)).accountId;
    expect(parentId).toEqual(expect.any(String));
    expect(otherId).toEqual(expect.any(String));
    expect(parentId).not.toBe(otherId);
    expect((await room()).accountId).toBeNull();
    expect(await room(parent.cookie, false)).not.toHaveProperty('accountId');
    expect((await request('/v1/divination/draw', other.cookie, { ...coinRequest(), accountId: parentId })).status).toBe(409);
    expect(await room(other.cookie)).toMatchObject({ draw: null });
    expect(await room(other.cookie)).not.toHaveProperty('cast');
    expect((await request('/v1/divination/draw', '', coinRequest())).status).toBe(401);
    expect((await request('/v1/divination/draw', parent.cookie, coinRequest(7, randomUUID()))).status).toBe(400);
    const startRequest = coinRequest();
    const start = await draw(startRequest);
    const castId = start.cast!.id;
    expect(start).toMatchObject({ draw: null, cast: { tosses: [[3, 2, 2]] } });
    expect(await draw(startRequest)).toEqual(start);
    expect(await draw(lotRequest())).toEqual(start);
    expect(await room(parent.cookie)).toMatchObject({ ...start, coinsAvailable: true });
    expect(await room(parent.cookie, false)).toMatchObject({ draw: null, canDraw: false });
    expect(await room(other.cookie)).not.toHaveProperty('cast');
    expect(await room()).not.toHaveProperty('cast');
    expect(await mailbox()).toHaveLength(0);
    expect((await request('/v1/divination/draw', parent.cookie, coinRequest(3, castId))).status).toBe(409);
    const [next, replay] = await Promise.all([draw(coinRequest(2, castId)), draw(coinRequest(2, castId))]);
    expect(next.cast?.tosses).toEqual([[3, 2, 2], [3, 3, 2]]);
    expect(replay).toEqual(next);
    for (const step of [3, 4, 5]) expect((await draw(coinRequest(step, castId))).cast?.tosses).toHaveLength(step);
    expect(await mailbox()).toHaveLength(0);
    await server.dbHandle.exec(`CREATE FUNCTION fail_coin_letter() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'coin letter unavailable'; END; $$;
      CREATE TRIGGER fail_coin_letter BEFORE INSERT ON mail FOR EACH ROW
        WHEN (NEW.action = 'divination_coins_request') EXECUTE FUNCTION fail_coin_letter();`);
    expect((await request('/v1/divination/draw', parent.cookie, coinRequest(6, castId))).status).toBe(500);
    expect((await room(parent.cookie)).cast?.tosses).toHaveLength(5);
    expect(await mailbox()).toHaveLength(0);
    await server.dbHandle.exec('DROP TRIGGER fail_coin_letter ON mail; DROP FUNCTION fail_coin_letter();');
    coinBits.push(1, 1, 1);
    now = Date.parse('2026-11-29T15:59:59Z');
    const [final, repeatedFinal] = await Promise.all([draw(coinRequest(6, castId)), draw(coinRequest(6, castId))]);
    expect(final).not.toHaveProperty('cast');
    expect(final.draw).toMatchObject({ id: castId, coins: {
      primary: { name: '天火同人' }, changed: { name: '泽火革' }, moving: [{ index: 5 }],
    } });
    expect(repeatedFinal).toEqual(final);
    expect(await server.dbHandle.prepare('SELECT drawn_at FROM divination_draws WHERE id = ?').get(castId)).toEqual({ drawn_at: now });
    expect(await draw(lotRequest())).toEqual(final);
    expect(await room(parent.cookie)).toMatchObject({ ...final, board: [] });
    expect(await room()).toMatchObject({ draw: null, board: [] });
    expect((await request('/v1/divination/draw', parent.cookie, { requestId: randomUUID() })).status).toBe(409);
    expect(await room(parent.cookie, false)).toMatchObject({ draw: null, canDraw: false });
    const letters = await mailbox();
    expect(letters).toHaveLength(1);
    expect(letters[0].text).toContain('卦辞：同人');
    expect(letters[0].text).toContain('动爻爻辞');
    expect(letters[0].text).toContain('回一句跟你们近况有关的话');
    const reply = JSON.parse(letters[0].text.match(/parlor_message (\{[^\n]+?\})回信/)![1]);
    expect(reply.text).toBe(`【解卦 ${castId}】你的解读`);
    const parentView = await request('/v1/parent/view', parent.cookie).then(r => r.json());
    expect(JSON.stringify(parentView)).not.toContain('parlor_message');
    expect(parentView).toMatchObject({ mail: expect.arrayContaining([
      expect.objectContaining({ action: DIVINATION_COINS_REQUEST, text: expect.stringContaining('正在等解卦') }),
    ]) });
    const interpretation = '同人讲的是与人同行，明天我们再去看上次那场没看完的电影吧。';
    const send = (who: typeof parent) => who.client.action(who.token, {
      type: 'whisper', to: reply.to, text: reply.text.replace('你的解读', interpretation),
    }, 'lobby');
    await expect(send(other)).rejects.toMatchObject({ status: 409 });
    await send(parent);
    expect(await unread(parent.cookie)).toMatchObject({ accountId: parentId, draw: { id: castId, interpretation } });
    expect(await unread(parent.cookie, false)).toMatchObject({ draw: null });
    expect(await unread(other.cookie)).toMatchObject({ draw: null });
    expect((await request('/v1/divination/seen', parent.cookie, { id: castId, accountId: otherId })).status).toBe(409);
    expect(await unread(parent.cookie)).toMatchObject({ draw: { id: castId } });
    await request('/v1/divination/seen', parent.cookie, { id: castId });
    expect(await unread(parent.cookie)).toMatchObject({ draw: null });

    const unfinished = await draw(coinRequest(), other.cookie);
    now = Date.parse('2026-11-29T16:00:00Z');
    expect(await draw(coinRequest(2, unfinished.cast!.id), other.cookie)).toEqual({ day: '2026-11-30', draw: null });
    expect(await draw(coinRequest(6, castId), other.cookie)).toEqual({ day: '2026-11-30', draw: null });
    const recovered = { day: '2026-11-30', draw: { ...final.draw, interpretation } };
    expect(await draw(coinRequest(6, castId))).toEqual(recovered);
    expect(await room(parent.cookie)).toMatchObject({ day: '2026-11-30', draw: null, previousCoin: recovered.draw });
    expect(await room(parent.cookie, false)).not.toHaveProperty('previousCoin');
    expect(await room(other.cookie)).not.toHaveProperty('previousCoin');
    expect(await room()).not.toHaveProperty('previousCoin');
    expect(await mailbox()).toHaveLength(1);
    const [chosenLot, chosenCoins] = await Promise.all([draw(lotRequest()), draw(coinRequest())]);
    expect(chosenLot).toEqual(chosenCoins);
    expect(await draw(coinRequest(6, castId))).toEqual(recovered);
    expect(await room(parent.cookie)).toMatchObject(chosenLot);
    const account = await server.dbHandle.prepare('SELECT id FROM accounts WHERE coo_id = ?').get<{ id: string }>('coo-coins-family');
    expect(await server.dbHandle.prepare('SELECT COUNT(*) AS n FROM divination_draws WHERE account_id = ? AND day_key = ?')
      .get(account!.id, '2026-11-30')).toEqual({ n: 1 });
    const otherLot = await draw(lotRequest(), other.cookie);
    expect(otherLot.draw).toMatchObject({ lot: { number: 6 } });
    expect(await draw(coinRequest(), other.cookie)).toEqual(otherLot);
  } finally { await server.close(); }
});
