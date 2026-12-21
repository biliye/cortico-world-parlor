import { afterEach, expect, it } from 'vitest';
import { openTestDb, closeTestDb } from '../helpers/test-db.ts';
import { migrate, type Db } from '../../src/gateway/db/db.ts';
import { CooAccountDb } from '../../src/gateway/db/coo-account-db.ts';
import { createRoom } from '../../src/gateway/db/room-seat-db.ts';
import { RoomHost } from '../../src/gateway/hosts/room-host.ts';
import { LedgerDb } from '../../src/gateway/db/ledger-db.ts';
import { MailDb } from '../../src/gateway/db/mail-db.ts';
import { SupportDb } from '../../src/gateway/db/support-db.ts';
import { openStorage, parseStorageKind } from '../../src/gateway/storage/open.ts';
import { PG_SCHEMA_VERSION } from '../../src/gateway/storage/pg-schema.ts';
import { ACTIVITY_RESULTS_SQL } from '../../src/gateway/ratings/activity.ts';
import { gameIds } from '../../src/gateway/games/registry.ts';
import { MAHJONG_GAMES } from '../../src/protocol/games/mahjong-rules.ts';

let db:Db|undefined;
afterEach(async()=>{ if(db) await closeTestDb(db);db=undefined; });

it('PG v26 升级后保留历史赛果，活跃榜按结算日期走索引', async () => {
  db = await openTestDb();
  const owner = 'coo-activity-upgrade';
  const room = 'r-activity-upgrade';
  await new CooAccountDb(db).registerCoo(owner, 'activity-upgrade-secret', 'pet', '茶友');
  await createRoom(db, { id: room, ownerCooId: owner, name: '活跃榜升级' }, 1);
  await db.exec(`
    DROP INDEX ix_table_finalizations_result_at;
    UPDATE meta SET value='26' WHERE key='schema_version';
    INSERT INTO tables (id, room_id, room_epoch, game, status, created_at, updated_at)
      SELECT 'activity-' || n, 'r-activity-upgrade', 'activity-test', 'gomoku', 'ended', n, n
      FROM generate_series(1, 30000) AS n;
    INSERT INTO table_finalizations (table_id, kind, at)
      SELECT 'activity-' || n, CASE WHEN n % 5 = 0 THEN 'refund' ELSE 'result' END, n
      FROM generate_series(1, 30000) AS n;
    ANALYZE tables;
    ANALYZE table_finalizations;
  `);
  const explain = async () => (await db!.prepare('EXPLAIN (COSTS OFF) ' + ACTIVITY_RESULTS_SQL)
    .all<{ 'QUERY PLAN': string }>(29_991, 30_000)).map(row => row['QUERY PLAN']).join('\n');
  expect(await explain()).toMatch(/Seq Scan on table_finalizations/);

  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  const plan = await explain();
  expect(plan).toMatch(/Index Scan using ix_table_finalizations_result_at/);
  expect(plan).not.toMatch(/\bSort\b/);
  expect(await db.prepare("SELECT kind FROM table_finalizations WHERE table_id = 'activity-1'").get())
    .toEqual({ kind: 'result' });
  expect(await db.prepare(ACTIVITY_RESULTS_SQL).all(29_991, 30_000)).toHaveLength(8);
});

it('PG v21 升级后保留私信并建立收发索引', async () => {
  db = await openTestDb();
  const accounts = new CooAccountDb(db);
  const sender = 'coo-mail-upgrade-sender';
  const recipient = 'coo-mail-upgrade-recipient';
  await accounts.registerCoo(sender, 'mail-upgrade-sender-secret', 'pet', '寄信者');
  await accounts.registerCoo(recipient, 'mail-upgrade-recipient-secret', 'pet', '收信者');
  await createRoom(db, { id: 'r-mail-upgrade', ownerCooId: sender, name: '信箱检查' }, 1);
  await db.exec(`
    DROP INDEX ix_mail_received_recent, ix_mail_sent_recent;
    UPDATE meta SET value='21' WHERE key='schema_version';
  `);
  await db.prepare(`INSERT INTO mail (id, ts, coo_id, from_coo_id, room_id, kind, from_name, text)
    VALUES ('prior-letter', 1, ?, ?, 'r-mail-upgrade', 'whisper', '寄信者', '你好')`).run(recipient, sender);

  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(await db.prepare("SELECT coo_id, from_coo_id, text FROM mail WHERE id='prior-letter'").get()).toEqual({
    coo_id: recipient, from_coo_id: sender, text: '你好',
  });
  expect(await db.prepare("SELECT indexname FROM pg_indexes WHERE tablename='mail' AND indexname IN (?, ?) ORDER BY indexname")
    .all('ix_mail_received_recent', 'ix_mail_sent_recent')).toEqual([
    { indexname: 'ix_mail_received_recent' }, { indexname: 'ix_mail_sent_recent' },
  ]);
});

it('PG v29 升级后保留既有私信和归档状态，并能写入新回执', async () => {
  db = await openTestDb();
  const accounts = new CooAccountDb(db);
  const sender = 'coo-receipt-old-sender';
  const recipient = 'coo-receipt-old-recipient';
  const room = 'r-dm-receipt-upgrade';
  await accounts.registerCoo(sender, 'dm-receipt-sender-secret', 'pet', '寄信者');
  await accounts.registerCoo(recipient, 'dm-receipt-recipient-secret', 'pet', '收信者');
  await createRoom(db, { id: room, ownerCooId: sender, name: '回执升级' }, 1);
  await db.exec(`
    ALTER TABLE mail DROP COLUMN dm_request_json;
    UPDATE meta SET value = '29' WHERE key = 'schema_version';
  `);
  const old = await db.prepare(`INSERT INTO mail(id, ts, coo_id, from_coo_id, room_id, kind, from_name, text, key)
    VALUES ('legacy-dm', 1, ?, ?, ?, 'whisper', '寄信者', '旧信', 'legacy-dm-key') RETURNING seq`)
    .get<{ seq: number }>(recipient, sender, room);
  const mail = new MailDb(db);
  await mail.setConversation(recipient, sender, true);

  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(await mail.dmReceipt('legacy-dm-key')).toMatchObject({ seq: old?.seq, text: '旧信', dmRequest: undefined });
  expect(await mail.threads(recipient, { archived: true })).toEqual([
    expect.objectContaining({ peer: sender, lastSeq: old?.seq, unread: 1 }),
  ]);

  const dmRequest = { fingerprint: 'new-fingerprint', notice: '普通私信' };
  const fresh = await mail.append({
    to: recipient, fromCooId: sender, room, kind: 'whisper', fromName: '寄信者', text: '新信', key: 'new-dm-key', dmRequest,
  });
  expect(await mail.dmReceipt('new-dm-key')).toMatchObject({ seq: fresh.seq, text: '新信', dmRequest });
});

it('PG v18 升到 v19 为原有家长增加网页登录和邀请码表，保留账户绑定', async () => {
  db = await openTestDb();
  await db.exec(`
    DROP TABLE web_player_sessions, web_guest_invites, web_player_credentials;
    UPDATE meta SET value='18' WHERE key='schema_version';
  `);
  const accounts = new CooAccountDb(db);
  const child = 'coo-web-upgrade-child';
  const player = 'coo-web-upgrade-player';
  await accounts.registerCoo(child, 'web-upgrade-child-secret', 'pet', '孩子');
  await accounts.registerCoo(player, 'web-upgrade-player-secret', 'human', '真人');
  const { account } = await accounts.ensureAccount(child);
  await accounts.bindPlayerCoo(account.id, player);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(await accounts.playerCooOf(account.id)).toBe(player);
  await db.prepare('INSERT INTO web_player_credentials(account_id, login_name, login_key, password_hash) VALUES (?,?,?,?)')
    .run(account.id, '真人', '真人', 'test-placeholder');
  await migrate(db);
  expect(await db.prepare('SELECT login_name FROM web_player_credentials WHERE account_id=?').get(account.id))
    .toMatchObject({ login_name: '真人' });
});

it.each([
  { label: '默认名', constraint: 'rooms_capacity_check' },
  { label: '已改名', constraint: 'legacy_rooms_capacity' },
  { label: '已缺失', constraint: null },
])('PG v19 到 v20 扩容并保留已有席位（旧 CHECK $label）', async ({ constraint }) => {
  db = await openTestDb();
  const owner = 'coo-hall-upgrade-owner';
  await new CooAccountDb(db).registerCoo(owner, 'hall-upgrade-owner-secret', 'pet', '已有成员');
  await createRoom(db, { id: 'r-hall-upgrade', ownerCooId: owner, name: '普通客厅' }, 1);
  await db.exec(`
    ALTER TABLE rooms DROP CONSTRAINT rooms_capacity_check;
    ALTER TABLE rooms ADD CONSTRAINT room_capacity_is_positive CHECK (capacity > 0);
    INSERT INTO rooms (id, kind, name, visibility, capacity, epoch, seq, created_at, last_active_at)
      VALUES ('hall', 'hall', '大厅', 'public', 400, 'legacy-hall', 0, 1, 1);
    UPDATE meta SET value='19' WHERE key='schema_version';
  `);
  if (constraint) await db.exec(`ALTER TABLE rooms ADD CONSTRAINT ${constraint} CHECK (capacity BETWEEN 2 AND 500)`);
  const host = await RoomHost.create(db, 'hall');
  const { seat } = await host.join(owner, { name: '已有成员' });

  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(await db.prepare('SELECT id, capacity FROM rooms ORDER BY id').all()).toEqual([
    { id: 'hall', capacity: 1500 }, { id: 'r-hall-upgrade', capacity: 30 },
  ]);
  expect(await db.prepare('SELECT id FROM room_seats WHERE room_id=? AND released_at IS NULL').get('hall'))
    .toEqual({ id: seat.id });
  await expect(db.prepare('UPDATE rooms SET capacity = 1501 WHERE id=?').run('hall'))
    .rejects.toThrow(/rooms_capacity_check/);
  expect(await db.prepare("SELECT conname FROM pg_constraint WHERE conrelid='rooms'::regclass AND conname=?")
    .get('room_capacity_is_positive')).toEqual({ conname: 'room_capacity_is_positive' });

  // 离线导入先建当前结构再复制旧数据库数据，下一次启动仍要扩容。
  await db.prepare('UPDATE rooms SET capacity = 400 WHERE id=?').run('hall');
  await migrate(db);
  expect(await db.prepare('SELECT capacity FROM rooms WHERE id=?').get('hall')).toEqual({ capacity: 1500 });
});

it('PG v30 扩容时替换改名的 1000 席约束', async () => {
  db = await openTestDb();
  await db.exec(`
    ALTER TABLE rooms DROP CONSTRAINT rooms_capacity_check;
    ALTER TABLE rooms ADD CONSTRAINT legacy_hall_capacity CHECK (capacity BETWEEN 2 AND 1000);
    INSERT INTO rooms (id, kind, name, visibility, capacity, epoch, seq, created_at, last_active_at)
      VALUES ('hall', 'hall', '大厅', 'public', 1000, 'previous-hall', 0, 1, 1);
    UPDATE meta SET value='30' WHERE key='schema_version';
  `);

  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(await db.prepare('SELECT capacity FROM rooms WHERE id=?').get('hall')).toEqual({ capacity: 1500 });
  await expect(db.prepare('UPDATE rooms SET capacity = 1501 WHERE id=?').run('hall'))
    .rejects.toThrow(/rooms_capacity_check/);
});

it('当前 PG 约束允许所有注册玩法及旧长局，拒绝未知玩法', async () => {
  db = await openTestDb();
  const owner = 'coo-game-catalog';
  const room = 'r-game-catalog';
  await new CooAccountDb(db).registerCoo(owner, 'game-catalog-secret-012345', 'pet', '桌主');
  await createRoom(db, { id: room, ownerCooId: owner, name: '玩法检查' }, 1);
  for (const game of [...gameIds(), 'monopoly']) {
    await insertTable(db, `t-${game}`, room, game);
  }
  await expect(insertTable(db, 'invalid-table', room, 'not-a-game')).rejects.toThrow(/tables_game_check/);
});

it('PG v14 升级后允许飞行棋，保留象棋桌与原有赛果', async () => {
  db = await openTestDb();
  const owner = 'coo-v15-upgrade';
  const room = 'r-v15-upgrade';
  await new CooAccountDb(db).registerCoo(owner, 'aeroplane-upgrade-secret-012345', 'pet', '旧玩家');
  await createRoom(db, { id: room, ownerCooId: owner, name: '旧客厅' }, 4);
  await insertTable(db, 'old-table', room, 'xiangqi');
  await db.prepare("INSERT INTO table_finalizations(table_id, kind, at) VALUES (?, 'result', ?)").run('old-table', 1000);
  await db.exec(`
    ALTER TABLE tables DROP CONSTRAINT tables_game_check;
    ALTER TABLE tables ADD CONSTRAINT tables_game_check
      CHECK (game IN ('dice','ddz','monopoly','werewolf','monopoly2d','gomoku','xiangqi'));
    UPDATE meta SET value='14' WHERE key='schema_version';
  `);
  await expect(insertTable(db, 'new-table', room, 'aeroplane')).rejects.toThrow(/tables_game_check/);

  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  await insertTable(db, 'new-table', room, 'aeroplane');
  await expect(insertTable(db, 'invalid-table', room, 'not-a-game')).rejects.toThrow(/tables_game_check/);
  expect(await db.prepare('SELECT id, game FROM tables WHERE room_id=? ORDER BY id').all(room)).toEqual([
    { id: 'new-table', game: 'aeroplane' }, { id: 'old-table', game: 'xiangqi' },
  ]);
  expect(await db.prepare('SELECT table_id FROM table_finalizations').all()).toEqual([{ table_id: 'old-table' }]);
});

it('PG v15 升到 v16：已有说书场次可关联散场聊天', async () => {
  db = await openTestDb();
  const coo = 'coo-v16-upgrade';
  await new CooAccountDb(db).registerCoo(coo, 'story-chat-upgrade-secret-012345', 'pet', '旧说书人');
  await db.exec(`DROP TABLE story_chat; UPDATE meta SET value='15' WHERE key='schema_version';`);
  await db.prepare(`
    INSERT INTO story_rounds (id, speaker_id, speaker_name, title, started_at, notes_at, ends_at, ended_at, part_count)
    VALUES ('legacy-story', ?, '旧说书人', '老故事', 1, 2, 3, 3, 1)
  `).run(coo);

  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  await db.prepare(`
    INSERT INTO story_chat (round_id, coo_id, name, text, request_id, created_at)
    VALUES ('legacy-story', ?, '旧说书人', '散场聊聊', 'legacy-chat', 4)
  `).run(coo);
  expect(await db.prepare('SELECT title FROM story_rounds WHERE id=?').get('legacy-story')).toEqual({ title: '老故事' });
  expect(await db.prepare('SELECT text FROM story_chat WHERE round_id=?').get('legacy-story')).toEqual({ text: '散场聊聊' });
});

it('PG v16 升级后只将失效的旧牌桌提醒标为已读', async () => {
  db = await openTestDb();
  const coo = 'coo-v17-upgrade';
  const room = 'r-v17-upgrade';
  const table = 't-00000000-0000-0000-0000-000000000001';
  await new CooAccountDb(db).registerCoo(coo, 'table-reminder-secret-012345', 'pet', '旧玩家');
  await createRoom(db, { id: room, ownerCooId: coo, name: '旧客厅' }, 1);
  await insertTable(db, table, room, 'werewolf');
  await db.prepare("UPDATE tables SET status='playing', state_json=? WHERE id=?")
    .run(JSON.stringify({ phase: { windowId: 'w2', stage: 'act' } }), table);
  const insert = db.prepare(`INSERT INTO mail(id, ts, coo_id, room_id, kind, action, from_name, text, key)
    VALUES (?, 1, ?, ?, 'ledger', ?, '客厅', '保留正文', ?)`);
  await insert.run('expired', coo, room, 'table', `${table}/w1/seat`);
  await insert.run('current', coo, room, 'table', `${table}/w2/seat`);
  await insert.run('settled', coo, room, 'table', 't-00000000-0000-0000-0000-000000000002/w1/seat');
  await insert.run('unrelated', coo, room, 'other', `${table}/w3/seat`);
  await db.exec("UPDATE meta SET value='16' WHERE key='schema_version'");
  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(await db.prepare('SELECT id, text, read_at IS NOT NULL AS read FROM mail ORDER BY id').all()).toEqual([
    { id: 'current', text: '保留正文', read: 0 },
    { id: 'expired', text: '保留正文', read: 1 },
    { id: 'settled', text: '保留正文', read: 1 },
    { id: 'unrelated', text: '保留正文', read: 0 },
  ]);
});

it('PG v17 到 v18 放行两种麻将并保留既有牌桌和结算', async () => {
  db = await openTestDb();
  const owner = 'coo-v18-upgrade';
  const room = 'r-v18-upgrade';
  await new CooAccountDb(db).registerCoo(owner, 'mahjong-upgrade-secret-012345', 'pet', '旧玩家');
  await createRoom(db, { id: room, ownerCooId: owner, name: '旧客厅' }, 1);
  await db.exec(`
    ALTER TABLE tables DROP CONSTRAINT tables_game_check;
    ALTER TABLE tables ADD CONSTRAINT tables_game_check
      CHECK (game IN ('dice','ddz','monopoly','werewolf','monopoly2d','gomoku','xiangqi','aeroplane'));
    UPDATE meta SET value='17' WHERE key='schema_version';
  `);
  await insertTable(db, 'old-table', room, 'aeroplane');
  await db.prepare("INSERT INTO table_finalizations(table_id, kind, at) VALUES (?, 'result', ?)").run('old-table', 1000);
  for (const game of MAHJONG_GAMES) {
    await expect(insertTable(db, 't-' + game, room, game)).rejects.toThrow(/tables_game_check/);
  }

  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  for (const game of MAHJONG_GAMES) await insertTable(db, 't-' + game, room, game);
  await migrate(db);
  await expect(insertTable(db, 'invalid-table', room, 'not-a-game')).rejects.toThrow(/tables_game_check/);
  expect(await db.prepare('SELECT game FROM tables WHERE room_id=? ORDER BY game').all(room)).toEqual([
    { game: 'aeroplane' }, { game: 'mahjong-guangdong' }, { game: 'mahjong-sichuan' },
  ]);
  expect(await db.prepare('SELECT table_id FROM table_finalizations').all()).toEqual([{ table_id: 'old-table' }]);
});

it('PG v13 升到 v14：没有说书表的旧库可升级并保留客厅和象棋桌', async () => {
  db = await openTestDb();
  const owner = 'coo-v14-upgrade';
  const room = 'r-v14-upgrade';
  expect(await new CooAccountDb(db).registerCoo(owner, 'story-upgrade-secret-012345', 'pet', '旧玩家')).toBe('ok');
  await createRoom(db, { id: room, ownerCooId: owner, name: '旧客厅' }, 4);
  await insertTable(db, 'old-xiangqi', room, 'xiangqi');
  await db.exec(`
    DROP TABLE story_images, story_chat, story_parts, story_attendance, story_notes, story_snacks, story_queue, story_rounds;
    UPDATE meta SET value='13' WHERE key='schema_version';
  `);
  const storyTables = () => db!.prepare(`
    SELECT tablename FROM pg_tables WHERE schemaname='public' AND left(tablename, 6)='story_' ORDER BY tablename
  `).all<{ tablename: string }>();
  expect(await schemaVersion(db)).toBe(13);
  expect(await storyTables()).toEqual([]);

  await migrate(db);
  await migrate(db);

  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect((await storyTables()).map(row => row.tablename)).toEqual([
    'story_attendance', 'story_chat', 'story_images', 'story_notes', 'story_parts', 'story_queue', 'story_rounds', 'story_snacks',
  ]);
  expect(await db.prepare('SELECT id, name FROM rooms WHERE id=?').get(room)).toEqual({ id: room, name: '旧客厅' });
  expect(await db.prepare('SELECT id, game FROM tables WHERE room_id=?').all(room)).toEqual([
    { id: 'old-xiangqi', game: 'xiangqi' },
  ]);
});

it('PG v12 升到 v13：保留五子棋桌并允许中国象棋桌', async () => {
  db = await openTestDb();
  const room = 'r-v13-upgrade';
  const owner = 'coo-v13-upgrade';
  await new CooAccountDb(db).registerCoo(owner, 'upgrade-secret-0123456789', 'pet', '旧玩家');
  await createRoom(db, { id: room, ownerCooId: owner, name: '旧客厅' }, 4);
  await db.exec(`
    ALTER TABLE tables DROP CONSTRAINT tables_game_check;
    ALTER TABLE tables ADD CONSTRAINT tables_game_check
      CHECK (game IN ('dice','ddz','monopoly','werewolf','monopoly2d','gomoku'));
    UPDATE meta SET value='12' WHERE key='schema_version';
  `);
  await insertTable(db, 'old-gomoku', room, 'gomoku');
  await expect(insertTable(db, 'new-xiangqi', room, 'xiangqi')).rejects.toThrow(/tables_game_check/);
  await migrate(db);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  await insertTable(db, 'new-xiangqi', room, 'xiangqi');
  expect(await db.prepare('SELECT id, game FROM tables WHERE room_id=? ORDER BY id').all(room)).toEqual([
    { id: 'new-xiangqi', game: 'xiangqi' }, { id: 'old-gomoku', game: 'gomoku' },
  ]);

  await db.exec("ALTER TABLE tables DROP CONSTRAINT tables_game_check; UPDATE meta SET value='12' WHERE key='schema_version';");
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  await expect(insertTable(db, 'invalid-game', room, 'unknown-game')).rejects.toThrow(/tables_game_check/);
});

it('PG v11 升到 v12：保留旧终局，新逐席表从空表起算且可重复迁移', async () => {
  db = await openTestDb();
  const id = 'coo-v12-upgrade';
  const room = 'r-v12-upgrade';
  const table = 't-v12-legacy';
  await new CooAccountDb(db).registerCoo(id, 'upgrade-secret-0123456789', 'pet', '旧战绩');
  await createRoom(db, { id: room, ownerCooId: id, name: '旧客厅' }, 4);
  await insertTable(db, table, room, 'gomoku');
  await db.prepare("INSERT INTO table_finalizations(table_id, kind, at) VALUES (?, 'result', ?)")
    .run(table, 1000);
  await db.exec("DROP TABLE table_seat_results; UPDATE meta SET value='11' WHERE key='schema_version';");

  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(await db.prepare('SELECT table_id FROM table_finalizations').all()).toEqual([{ table_id: table }]);
  expect(await db.prepare('SELECT table_id FROM table_seat_results').all()).toEqual([]);

  await db.prepare(
    "INSERT INTO table_seat_results(table_id, seat_id, coo_id, rank, game, at) VALUES (?, 'seat', ?, 1, 'gomoku', ?)",
  ).run(table, id, 2000);
  await db.exec("UPDATE meta SET value='11' WHERE key='schema_version';");
  await migrate(db);
  expect(await db.prepare('SELECT table_id FROM table_seat_results').all()).toEqual([{ table_id: table }]);
});

it('PG v3 升到 v4 给旧房间/席位完整宽限，保留身份、令牌、账本条目，重跑不延长宽限',async()=>{
  db=await openTestDb();
  const id='coo-upgrade-aaa';
  const accounts=new CooAccountDb(db);
  expect(await accounts.registerCoo(id,'upgrade-secret-0123456789','pet','旧玩家')).toBe('ok');
  await createRoom(db,{id:'r-upgrade',ownerCooId:id,name:'旧客厅'},1);
  const host=await RoomHost.create(db,'r-upgrade',{now:()=>1});
  const joined=await host.join(id,{name:'旧玩家'});
  const entries=await new LedgerDb(db).count();
  // Reconstruct the published v3 columns, then exercise the real versioned migration.
  await db.exec(`ALTER TABLE rooms DROP COLUMN business_active_at;ALTER TABLE rooms DROP COLUMN archive_reason;
    ALTER TABLE room_seats DROP COLUMN business_active_at;ALTER TABLE room_seats DROP COLUMN location_capable;
    ALTER TABLE coo_sessions DROP COLUMN return_room_id;
    DELETE FROM meta WHERE key='promises_disabled';UPDATE meta SET value='3' WHERE key='schema_version';`);
  const started=Date.now();
  await migrate(db);
  const room=await db.prepare('SELECT business_active_at FROM rooms WHERE id=?').get('r-upgrade') as {business_active_at:number};
  expect(Number(room.business_active_at)).toBeGreaterThanOrEqual(started);
  const seat=await db.prepare('SELECT business_active_at,token_hash FROM room_seats WHERE id=?').get(joined.seat.id) as {business_active_at:number;token_hash:string};
  expect(Number(seat.business_active_at)).toBeGreaterThanOrEqual(started);
  expect(seat.token_hash).toBe(joined.seat.tokenHash);
  expect(await new LedgerDb(db).count()).toBe(entries);
  await migrate(db);
  expect((await db.prepare('SELECT business_active_at FROM rooms WHERE id=?').get('r-upgrade') as typeof room).business_active_at).toBe(room.business_active_at);
});
it('服务端拒绝 SQLite 和缺连接串，不创建空库',async()=>{
  expect(()=>parseStorageKind('sqlite')).toThrow('只支持 PostgreSQL');
  await expect(openStorage()).rejects.toThrow('PARLOR_DATABASE_URL');
  await expect(openStorage({storage:'postgres',file:'should-not-create.db',url:'postgres://invalid'})).rejects.toThrow('--db');
});

/** tables 的最小一行：只填 NOT NULL 与 game，用来单独验证 CHECK 约束。 */
const insertTable = (d:Db, id:string, roomId:string, game:string) => d.prepare(
  `INSERT INTO tables(id,room_id,room_epoch,game,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,
).run(id, roomId, 'epoch-v5', game, 'open', 1, 1);

const schemaVersion = async (d:Db): Promise<number> => Number(
  ((await d.prepare("SELECT value FROM meta WHERE key='schema_version'").get()) as {value:string}).value,
);

/** 把库退回 v4 的样子：约束只认四个旧值，版本号也退回去。 */
const downgradeToV4 = async (d:Db): Promise<void> => {
  await d.exec(`ALTER TABLE tables DROP CONSTRAINT IF EXISTS tables_game_check;
    ALTER TABLE tables ADD CONSTRAINT tables_game_check CHECK (game IN ('dice','ddz','monopoly','werewolf'));
    UPDATE meta SET value='4' WHERE key='schema_version';`);
};

it('空库直接建到最新版本，tables.game 放行快局大富翁和五子棋，未知值仍被拒绝', async () => {
  db = await openTestDb();
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  const id = 'coo-v5-fresh';
  await new CooAccountDb(db).registerCoo(id, 'upgrade-secret-0123456789', 'pet', '新玩家');
  await createRoom(db, { id: 'r-v5-fresh', ownerCooId: id, name: '新客厅' }, 4);
  await insertTable(db, 't-v5-new', 'r-v5-fresh', 'monopoly2d');
  await insertTable(db, 't-v6-new', 'r-v5-fresh', 'gomoku');
  await insertTable(db, 't-v5-old', 'r-v5-fresh', 'dice');
  await expect(insertTable(db, 't-v5-bad', 'r-v5-fresh', 'not-a-game'))
    .rejects.toThrow(/tables_game_check/);
});

it('v4 库经 v5 升到最新版本：旧桌原样保留，新玩法放行，重复启动不重复改约束', async () => {
  db = await openTestDb();
  const id = 'coo-v5-upgrade';
  await new CooAccountDb(db).registerCoo(id, 'upgrade-secret-0123456789', 'pet', '旧玩家');
  await createRoom(db, { id: 'r-v5-upgrade', ownerCooId: id, name: '旧客厅' }, 4);
  await insertTable(db, 't-v5-legacy', 'r-v5-upgrade', 'monopoly');

  await downgradeToV4(db);
  expect(await schemaVersion(db)).toBe(4);
  // 退回 v4 之后，快局大富翁这条正是老库插不进去的那个值。
  await expect(insertTable(db, 't-v5-blocked', 'r-v5-upgrade', 'monopoly2d'))
    .rejects.toThrow(/tables_game_check/);

  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  const legacy = await db.prepare('SELECT game,room_id FROM tables WHERE id=?').get('t-v5-legacy') as {game:string;room_id:string};
  expect(legacy).toEqual({ game: 'monopoly', room_id: 'r-v5-upgrade' });
  await insertTable(db, 't-v5-after', 'r-v5-upgrade', 'monopoly2d');
  await insertTable(db, 't-v5-dice', 'r-v5-upgrade', 'dice');
  await expect(insertTable(db, 't-v5-still-bad', 'r-v5-upgrade', 'nope'))
    .rejects.toThrow(/tables_game_check/);

  // 重复启动：版本已经是最新，迁移段跳过。
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  await db.prepare('DELETE FROM tables WHERE id=?').run('t-v5-after');
  await insertTable(db, 't-v5-again', 'r-v5-upgrade', 'monopoly2d');
});

it('v5 单独升级到最新版本：保留快局大富翁桌并开放五子棋', async () => {
  db = await openTestDb();
  const id = 'coo-v6-upgrade';
  await new CooAccountDb(db).registerCoo(id, 'upgrade-secret-0123456789', 'pet', '旧玩家');
  await createRoom(db, { id: 'r-v6-upgrade', ownerCooId: id, name: '旧客厅' }, 4);
  await db.exec(`ALTER TABLE tables DROP CONSTRAINT tables_game_check;
    ALTER TABLE tables ADD CONSTRAINT tables_game_check CHECK (game IN ('dice','ddz','monopoly','werewolf','monopoly2d'));
    UPDATE meta SET value='5' WHERE key='schema_version';`);
  await insertTable(db, 't-v6-monopoly', 'r-v6-upgrade', 'monopoly2d');
  await expect(insertTable(db, 't-v6-gomoku', 'r-v6-upgrade', 'gomoku')).rejects.toThrow(/tables_game_check/);
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(await db.prepare('SELECT game FROM tables WHERE id=?').get('t-v6-monopoly')).toEqual({ game: 'monopoly2d' });
  await insertTable(db, 't-v6-gomoku', 'r-v6-upgrade', 'gomoku');
});

it('v7 升到 v8：新闻表与招募版本列都是纯增量，老桌保留、重跑不丢数据', async () => {
  db = await openTestDb();
  const id = 'coo-v8-upgrade';
  await new CooAccountDb(db).registerCoo(id, 'upgrade-secret-0123456789', 'pet', '旧玩家');
  await createRoom(db, { id: 'r-v8-upgrade', ownerCooId: id, name: '旧客厅' }, 4);
  await insertTable(db, 't-v8-legacy', 'r-v8-upgrade', 'ddz');
  await db.prepare(
    'INSERT INTO table_discovery(table_id, match_open, recruit_text, updated_at) VALUES (?, 1, ?, ?)',
  ).run('t-v8-legacy', '旧招募', 11);

  // 退回 v7 的样子：没有新闻表，也没有 recruit_version。
  await db.exec(`DROP TABLE IF EXISTS news_items;
    ALTER TABLE table_discovery DROP COLUMN IF EXISTS recruit_version;
    UPDATE meta SET value='7' WHERE key='schema_version';`);
  expect(await schemaVersion(db)).toBe(7);

  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  const discovery = await db.prepare(
    'SELECT match_open, recruit_text, recruit_version FROM table_discovery WHERE table_id=?',
  ).get('t-v8-legacy') as { match_open: number; recruit_text: string; recruit_version: string | number };
  expect(discovery.match_open).toBe(1);
  expect(discovery.recruit_text).toBe('旧招募');
  // 迁移前的老桌没有版本可比，从 0 起算；下一次招募变动才递增到 1。
  expect(Number(discovery.recruit_version)).toBe(0);
  expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM news_items').get() as { n: string | number }).n)).toBe(0);

  // 一天一版是库级约束，不是应用层约定。
  const insertNews = (newsId: string, date: string) => db!.prepare(
    `INSERT INTO news_items(id, issue_date, title, summary, body, publish_at, auto_push, created_at)
     VALUES (?, ?, 't', 's', 'b', 1, 1, 1)`,
  ).run(newsId, date);
  await insertNews('n-v8-a', '2026-11-09');
  await expect(insertNews('n-v8-b', '2026-11-09')).rejects.toThrow(/unique|duplicate/i);

  // 重复启动：版本已是最新，迁移段跳过，新闻与版本号都还在。
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM news_items').get() as { n: string | number }).n)).toBe(1);
  expect(Number((await db.prepare('SELECT recruit_version FROM table_discovery WHERE table_id=?')
    .get('t-v8-legacy') as { recruit_version: string | number }).recruit_version)).toBe(0);
});

it('v8 升到 v11：新闻与公告都补编辑留痕与发布标识，老数据保留且能直接编辑', async () => {
  db = await openTestDb();
  await db.prepare(
    `INSERT INTO news_items(id, issue_date, title, summary, body, publish_at, auto_push, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('news-2026-11-09', '2026-11-09', '旧标题', '旧摘要', '旧正文', 1, 1, 1);
  await db.prepare('INSERT INTO support_announcements(id, text, created_at) VALUES (?, ?, ?)')
    .run('ann-v9-legacy', '旧公告', 1);

  // 退回 v8 的样子：两张表都没有编辑留痕的两列，也没有发布标识，还没有留痕表。
  await db.exec(`ALTER TABLE news_items DROP COLUMN IF EXISTS revision;
    ALTER TABLE news_items DROP COLUMN IF EXISTS updated_at;
    ALTER TABLE news_items DROP COLUMN IF EXISTS publish_id;
    ALTER TABLE support_announcements DROP COLUMN IF EXISTS revision;
    ALTER TABLE support_announcements DROP COLUMN IF EXISTS updated_at;
    ALTER TABLE support_announcements DROP COLUMN IF EXISTS publish_id;
    DROP TABLE IF EXISTS support_audit;
    UPDATE meta SET value='8' WHERE key='schema_version';`);
  expect(await schemaVersion(db)).toBe(8);

  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);

  // 老行按默认值读：revision=1、updated_at=0，正文一个字没动。
  const news = await db.prepare('SELECT title, body, revision, updated_at, publish_id FROM news_items WHERE id=?')
    .get('news-2026-11-09') as {
      title: string; body: string; revision: string | number; updated_at: string | number; publish_id: string;
    };
  expect(news).toMatchObject({ title: '旧标题', body: '旧正文' });
  expect(Number(news.revision)).toBe(1);
  expect(Number(news.updated_at)).toBe(0);
  // 老行没有发布标识：迁移按 id 派生一个稳定值，直接能拿来编辑。
  expect(news.publish_id).toBe('legacy-news-2026-11-09');

  // 迁移完就能编辑，版本从 1 涨到 2；留痕表也写得进去。
  const edited = await new SupportDb(db, () => 2)
    .editNews({ id: 'news-2026-11-09', publishId: news.publish_id, revision: 1, title: '新标题' });
  expect(edited.item).toMatchObject({ title: '新标题', revision: 2, updatedAt: 2 });
  const audit = await new SupportDb(db, () => 2).auditList(5);
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ action: 'news.edit', targetId: 'news-2026-11-09' });
  expect(audit[0].before).toMatchObject({ title: '旧标题' });

  // 公告老行同样按 id 派生出发布标识，迁移完就能直接改。
  const legacyAnn = await db.prepare('SELECT revision, updated_at, publish_id FROM support_announcements WHERE id=?')
    .get('ann-v9-legacy') as { revision: string | number; updated_at: string | number; publish_id: string };
  expect(Number(legacyAnn.revision)).toBe(1);
  expect(Number(legacyAnn.updated_at)).toBe(0);
  expect(legacyAnn.publish_id).toBe('legacy-ann-v9-legacy');
  const editedAnn = await new SupportDb(db, () => 3)
    .editAnnouncement('ann-v9-legacy', '新公告', 1, legacyAnn.publish_id);
  expect(editedAnn.item).toMatchObject({ text: '新公告', revision: 2 });

  // 重复启动：版本已是最新，不再重复加列，数据仍在。
  await migrate(db);
  expect(await schemaVersion(db)).toBe(PG_SCHEMA_VERSION);
  expect(Number((await db.prepare('SELECT revision FROM news_items WHERE id=?')
    .get('news-2026-11-09') as { revision: string | number }).revision)).toBe(2);
  expect((await db.prepare('SELECT text FROM support_announcements WHERE id=?')
    .get('ann-v9-legacy') as { text: string }).text).toBe('新公告');

  // 离线导入的老公告没有发布标识（拷贝走「来源与目标的列交集」，新列会留成空串）：
  // 每次启动补一次，否则运营侧改不动也删不掉它们。
  await db.prepare("INSERT INTO support_announcements(id, text, created_at, publish_id) VALUES (?, ?, ?, '')")
    .run('ann-imported', '导入的公告', 4);
  await migrate(db);
  expect((await db.prepare('SELECT publish_id FROM support_announcements WHERE id=?')
    .get('ann-imported') as { publish_id: string }).publish_id).toBe('legacy-ann-imported');
});
