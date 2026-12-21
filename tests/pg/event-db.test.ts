import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Db } from '../../src/gateway/db/db.ts';
import { EventDb } from '../../src/gateway/db/event-db.ts';
import { pruneGatewayData } from '../../src/gateway/db/storage-retention.ts';
import { readTableReplay } from '../../src/gateway/hosts/table-replay.ts';
import { closeTestDb, openTestDb } from '../helpers/test-db.ts';
import { withTransaction } from '../../src/gateway/db/db.ts';

const A = 'coo-aaaaaaaa';
const B = 'coo-bbbbbbbb';
const C = 'coo-cccccccc';

let db: Db;
let events: EventDb;

const seed = async (): Promise<void> => {
  const coo = db.prepare('INSERT INTO coos(id, kind, display_name, created_at) VALUES (?, ?, ?, 1)');
  for (const id of [A, B, C]) await coo.run(id, 'pet', id);
  const room = db.prepare(
    `INSERT INTO rooms(id, kind, name, owner_coo_id, visibility, capacity, epoch, seq, created_at, last_active_at)
     VALUES (?, 'room', ?, ?, 'unlisted', 8, ?, 0, 1, 1)`,
  );
  for (const id of ['lobby', 'other']) await room.run(id, id, A, `epoch-${id}`);
  const seat = db.prepare(
    `INSERT INTO room_seats(room_id, id, coo_id, kind, name, tier, token_hash, joined_at, visible_from_seq)
     VALUES (?, ?, ?, 'pet', ?, 'digest', ?, 1, 0)`,
  );
  await seat.run('lobby', 's1', A, '阿岚', 'token-1');
  await seat.run('lobby', 's2', B, '小满', 'token-2');
  await seat.run('lobby', 's3', C, '小柚', 'token-3');
};

beforeEach(async () => {
  db = await openTestDb();
  await seed();
  events = new EventDb(db);
});

afterEach(async () => {
  await closeTestDb(db);
});

const say = async (roomId: string, text: string, from = 's1') => events.append(roomId, {
  type: 'parlor.say', ts: 1000, from, scope: { kind: 'room' }, text,
});

describe('客厅事件流', () => {
  it('进出共用网页20分钟额度；Coo只收进入，换席位/重建对象不重置，不同身份与厅独立', async () => {
    const presence = (type: string, ts: number, seatId = 's1', room = 'lobby') => events.append(room, {
      type, ts, from: 'system', scope: { kind: 'room' }, text: type, data: { seatId },
    });
    expect((await presence('parlor.joined', 1000)).data).toMatchObject({ presenceWeb: true, presenceCoo: true });
    expect((await presence('parlor.left', 2000)).data).toMatchObject({ presenceWeb: false, presenceCoo: false });
    await db.prepare("UPDATE room_seats SET released_at=2000 WHERE id='s1'").run();
    await db.prepare(`INSERT INTO room_seats(room_id,id,coo_id,kind,name,tier,token_hash,joined_at,visible_from_seq)
      VALUES ('lobby','s-new',?,'pet','改了名字','digest','new-token',2001,0)`).run(A);
    events = new EventDb(db);
    expect((await presence('parlor.joined', 3000, 's-new')).data).toMatchObject({ presenceWeb: false, presenceCoo: false });
    expect((await presence('parlor.joined', 3001, 's2')).data).toMatchObject({ presenceWeb: true, presenceCoo: true });
    await db.prepare("UPDATE room_seats SET released_at=3002 WHERE id='s-new'").run();
    await db.prepare(`INSERT INTO room_seats(room_id,id,coo_id,kind,name,tier,token_hash,joined_at,visible_from_seq)
      VALUES ('other','s-other',?,'pet','阿岚','digest','other-token',3002,0)`).run(A);
    expect((await presence('parlor.joined', 3002, 's-other', 'other')).data).toMatchObject({ presenceWeb: true, presenceCoo: true });
    await db.prepare("UPDATE room_seats SET released_at=3003 WHERE id='s-other'").run();
    await db.prepare("UPDATE room_seats SET released_at=NULL WHERE id='s-new'").run();
    expect((await presence('parlor.joined', 1000 + 20 * 60_000 - 1, 's-new')).data?.presenceCoo).toBe(false);
    expect((await presence('parlor.left', 1000 + 20 * 60_000, 's-new')).data).toMatchObject({ presenceWeb: true, presenceCoo: false });
    expect((await presence('parlor.joined', 1001 + 20 * 60_000, 's-new')).data).toMatchObject({ presenceWeb: false, presenceCoo: true });
    expect(await events.count('lobby')).toBe(7); // 被限频的原始事件也保留。
  });

  it('回滚的进入不消耗通知额度', async () => {
    const input = { type: 'parlor.joined', ts: 1000, from: 'system', scope: { kind: 'room' as const }, text: '进入', data: { seatId: 's1' } };
    await expect(withTransaction(db, async () => { await events.append('lobby', input); throw new Error('rollback'); })).rejects.toThrow('rollback');
    expect((await events.append('lobby', input)).data).toMatchObject({ presenceWeb: true, presenceCoo: true });
  });

  it('append 递增本房 seq；两个客厅各自从 1 开始，不串号', async () => {
    expect(await events.latest('lobby')).toBe(0);
    expect((await say('lobby', '一')).seq).toBe(1);
    expect((await say('lobby', '二')).seq).toBe(2);
    expect((await say('other', '别厅')).seq).toBe(1);
    expect(await events.latest('lobby')).toBe(2);
    expect(await events.latest('other')).toBe(1);
  });

  it('公开事件对厅内任何 coo 可见；不会跨厅泄漏', async () => {
    await say('lobby', '客厅的话');
    await say('other', '别厅的话');
    expect((await events.history('lobby', { cooId: A })).map((event) => event.text)).toEqual(['客厅的话']);
    expect((await events.history('lobby', { cooId: C })).map((event) => event.text)).toEqual(['客厅的话']);
    expect((await events.history('other', { cooId: A })).map((event) => event.text)).toEqual(['别厅的话']);
  });

  it('私聊按 coo 授权：目标看得到，别人看不到；换 seat 仍按 coo', async () => {
    await events.append('lobby', {
      type: 'parlor.whisper', ts: 1000, from: 's2',
      scope: { kind: 'seat', seatId: 's1' }, text: '只给你',
    });
    expect((await events.history('lobby', { cooId: A })).map((event) => event.text)).toEqual(['只给你']);
    expect((await events.history('lobby', { cooId: B })).map((event) => event.text)).toEqual([]);
    expect((await events.history('lobby', { cooId: C })).map((event) => event.text)).toEqual([]);
  });

  it('牌桌聊只给当时在桌的 coo；不在桌的看不到', async () => {
    await events.append('lobby', {
      type: 'parlor.table.say', ts: 1000, from: 's1',
      scope: { kind: 'table', tableId: 't1', seats: ['s1', 's2'] }, text: '桌内话',
    });
    expect((await events.history('lobby', { cooId: A })).map((event) => event.text)).toEqual(['桌内话']);
    expect((await events.history('lobby', { cooId: B })).map((event) => event.text)).toEqual(['桌内话']);
    expect((await events.history('lobby', { cooId: C })).map((event) => event.text)).toEqual([]);
  });

  it('可见区间：from 不含、until 含；区间外看不到', async () => {
    for (let index = 1; index <= 5; index += 1) await say('lobby', `#${index}`);
    const page = await events.history('lobby', {
      cooId: A,
      interval: { visibleFromSeq: 2, visibleUntilSeq: 4 },
    });
    expect(page.map((event) => event.text)).toEqual(['#3', '#4']);
  });

  it('since 与 recent：recent 取最后 N 条但按旧到新返回', async () => {
    for (let index = 1; index <= 5; index += 1) await say('lobby', `#${index}`);
    expect((await events.history('lobby', { cooId: A, since: 3 })).map((event) => event.text)).toEqual(['#4', '#5']);
    expect((await events.recent('lobby', { cooId: A, limit: 2 })).map((event) => event.text)).toEqual(['#4', '#5']);
  });

  it('补档和回放合并重叠到访，按同一游标对公开与私密事件分页', async () => {
    for (let seq = 1; seq <= 5; seq += 1) await say('lobby', `公开 ${seq}`);
    for (const [cooId, seatId] of [[A, 's1'], [B, 's2']]) {
      await events.append('lobby', {
        type: 'parlor.whisper', ts: 1000, from: 'system',
        scope: { kind: 'seat', seatId }, text: `私聊 ${seatId}`, audience: [{ cooId, seatId }],
      });
    }
    await say('lobby', '公开 8');
    await say('lobby', '公开 9');
    await db.prepare("UPDATE room_seats SET visible_from_seq=1, visible_to_seq=3, released_at=2 WHERE id='s1'").run();
    const visit = db.prepare(`INSERT INTO room_seats
      (room_id,id,coo_id,kind,name,tier,token_hash,joined_at,visible_from_seq,visible_to_seq,released_at)
      VALUES ('lobby',?,?,'pet','阿岚','digest',?,3,?,?,?)`);
    await visit.run('s1-old', A, 'token-old', 2, 4, 4);
    await visit.run('s1-new', A, 'token-new', 7, null, null);
    // Even an audience row must not grant access to a public event outside a visit.
    await db.prepare("INSERT INTO event_audience(room_id,seq,coo_id,seat_id) VALUES ('lobby',5,?,'s1')").run(A);

    const page = ({ events: items, more }: { events: { seq: number }[]; more: boolean }) => ({
      seqs: items.map(item => item.seq), more,
    });
    expect(page(await events.archive('lobby', { cooId: A, after: 0 }))).toEqual({ seqs: [2, 3, 4, 6, 8, 9], more: false });
    expect(page(await events.archive('lobby', { cooId: A, after: 2, limit: 2 }))).toEqual({ seqs: [3, 4], more: true });
    expect(page(await events.archive('lobby', { cooId: A, after: 4, limit: 2 }))).toEqual({ seqs: [6, 8], more: true });
    expect(page(await events.archive('lobby', { cooId: A, after: 8, limit: 1 }))).toEqual({ seqs: [9], more: false });
    expect(await events.archive('lobby', { cooId: A, after: 9 })).toEqual({ events: [], more: false });
    expect(await events.archive('lobby', { cooId: A, after: Number.MAX_SAFE_INTEGER })).toEqual({ events: [], more: false });

    expect(await events.replay('lobby', { cooId: A, limit: 2 })).toMatchObject({ events: [{ seq: 8 }, { seq: 9 }], older: true });
    expect(await events.replay('lobby', { cooId: A, before: 8, limit: 2 })).toMatchObject({ events: [{ seq: 4 }, { seq: 6 }], older: true });
    expect(await events.replay('lobby', { cooId: A, before: 4, limit: 2 })).toMatchObject({ events: [{ seq: 2 }, { seq: 3 }], older: false });
  });

  it.each(['密集重叠', '稀疏分离'] as const)('%s到访正反翻到底，与逐条判断权限的结果一致', async distribution => {
    const visits = Array.from({ length: 40 }, (_, i) => {
      const start = distribution === '密集重叠' ? i * 2 : i * 10;
      return [start, start + (distribution === '密集重叠' ? 15 : 5)];
    });
    visits.push([100, 105], [105, 110], [114, 114]); // 相邻、空区间
    await db.prepare("DELETE FROM room_seats WHERE coo_id=?").run(A);
    await withTransaction(db, async () => {
      for (const [i, [lo, hi]] of visits.entries()) {
        await db.prepare(`INSERT INTO room_seats
          (room_id,id,coo_id,kind,name,tier,token_hash,joined_at,visible_from_seq,visible_to_seq,released_at)
          VALUES ('lobby',?,?,'pet','访客','digest',?,1,?,?,2)`).run('visit-' + i, A, 'visit-' + i, lo, hi);
      }
    });
    await db.exec(`INSERT INTO events(room_id,seq,ts,type,from_kind,from_id,scope_kind,scope_seat_id,text)
      SELECT 'lobby',n,n,CASE WHEN n%7=0 THEN 'parlor.whisper' ELSE 'parlor.say' END,
             'system','system',CASE WHEN n%7=0 THEN 'seat' ELSE 'room' END,'s2','消息'
      FROM generate_series(1,420) n WHERE n%13<>0`);
    // 刻意给部分未到访时的公开消息也写收件人，不能绕过公开到访边界。
    await db.prepare(`INSERT INTO event_audience(room_id,seq,coo_id,seat_id)
      SELECT room_id,seq,?,'s1' FROM events WHERE seq%2=0`).run(A);
    const expected = Array.from({ length: 420 }, (_, i) => i + 1).filter(n =>
      n % 13 !== 0 && (n % 7 === 0 ? n % 2 === 0 : visits.some(([lo, hi]) => n > lo && n <= hi)));
    for (const limit of [3, 17, 200]) {
      let after = 0;
      for (let i = 0; i < expected.length; i += limit) {
        const page = await events.archive('lobby', { cooId: A, after, limit });
        expect(page.events.map(e => e.seq)).toEqual(expected.slice(i, i + limit));
        expect(page.more).toBe(i + limit < expected.length);
        after = page.events.at(-1)!.seq;
      }
      let before = 421;
      for (let i = expected.length; i > 0; i -= limit) {
        const page = await events.replay('lobby', { cooId: A, before, limit });
        expect(page.events.map(e => e.seq)).toEqual(expected.slice(Math.max(0, i - limit), i));
        expect(page.older).toBe(i > limit);
        before = page.events[0].seq;
      }
    }
    expect(await events.archive('lobby', { cooId: A, after: 420 })).toEqual({ events: [], more: false });
    expect(await events.replay('lobby', { cooId: A, before: 1 })).toEqual({ events: [], older: false });
    const recent = await events.archive('lobby', { cooId: A, after: 390 });
    expect(recent.events.map(e => e.seq)).toEqual(expected.filter(n => n > 390));
  });

  it('mentions/data/from 快照能读回', async () => {
    const event = await events.append('lobby', {
      type: 'parlor.ledger', ts: 1000, from: 'system',
      scope: { kind: 'seat', seatId: 's1' }, text: '收到礼物',
      mentions: ['s1'], data: { kind: 'gift', chips: 3 },
    });
    expect(event.scope).toEqual({ kind: 'seat', seatId: 's1' });
    const [stored] = await events.history('lobby', { cooId: A });
    expect(stored).toMatchObject({
      seq: event.seq,
      from: 'system',
      mentions: ['s1'],
      data: { kind: 'gift', chips: 3 },
    });
  });

  it('写入失败回滚：事件和 rooms.seq 都不前进', async () => {
    await say('lobby', '先有一条');
    const before = await events.latest('lobby');
    await expect(events.append('lobby', {
      type: 'parlor.whisper', ts: 1000, from: 's1',
      scope: { kind: 'seat', seatId: 's1' }, text: '坏收件人',
      audience: [{ cooId: 'coo-missing' }],
    })).rejects.toThrow(/FOREIGN KEY|foreign key/i);
    expect(await events.latest('lobby')).toBe(before);
    expect(await events.count('lobby')).toBe(1);
  });
});

describe('事件清理', () => {
  const day = 86_400_000;
  const now = 10 * day;

  it('按终局清理私视图和状态，跨天在局、普通事件及其收件人仍保留', async () => {
    const tables = [
      ['open', null], ['bidding', null], ['playing', null],
      ['ended', now - day - 1], ['abandoned', now - day - 1], ['ended', now - day],
    ] as const;
    for (const [i, [status, ended]] of tables.entries()) {
      const tableId = 'desk-' + i;
      await db.prepare(
        `INSERT INTO tables(id, room_id, room_epoch, game, status, state_json, created_at, started_at, ended_at, updated_at)
         VALUES (?, 'lobby', 'epoch-lobby', 'ddz', ?, '{}', 1, 1, ?, 1)`,
      ).run(tableId, status, ended);
      await events.append('lobby', {
        type: 'parlor.table.turn', ts: ended ? now - 2 * day : 1, from: 'system',
        scope: { kind: 'seat', seatId: 's1' }, text: '私视图', data: { tableId, table: { tableId } },
      });
    }
    for (const type of ['parlor.say', 'parlor.whisper', 'parlor.table.say', 'parlor.table.end']) {
      await events.append('lobby', {
        type, ts: now - 2 * day, from: 'system', text: type,
        scope: type === 'parlor.whisper' ? { kind: 'seat', seatId: 's1' } : { kind: 'room' },
      });
    }
    await db.prepare(`INSERT INTO table_seats(table_id, room_id, seat_id, coo_id, position, joined_at, left_at)
                      VALUES ('desk-3', 'lobby', 's1', ?, 0, 1, ?)`).run(A, now - day - 1);
    // 不让最后 500 条保底掩盖普通清理误删在局事件的问题。
    await db.prepare("UPDATE rooms SET archived_at = 1 WHERE id = 'lobby'").run();
    await pruneGatewayData(db, now);
    const seqs = async (table: 'events' | 'event_audience') =>
      (await db.prepare(`SELECT seq FROM ${table} ORDER BY seq`).all()).map(row => row.seq);
    expect(await seqs('events')).toEqual([1, 2, 3, 6, 7, 8, 9, 10]);
    expect(await seqs('event_audience')).toEqual([1, 2, 3, 6, 8]);
    expect(await db.prepare('SELECT id FROM tables WHERE state_json IS NULL ORDER BY id').all())
      .toEqual([{ id: 'desk-3' }, { id: 'desk-4' }]);
    const query = { table: 'desk-3', seq: 4, limit: 10 };
    await expect(readTableReplay(db, A, query, now, {})).rejects.toMatchObject({ code: 'gone', message: expect.stringContaining('24 小时') });
    await expect(readTableReplay(db, B, query, now, {})).rejects.toMatchObject({ code: 'not_found' });
    await pruneGatewayData(db, now + 1);
    expect(await seqs('events')).toEqual([1, 2, 3, 7, 8, 9, 10]);
    expect(await db.prepare("SELECT state_json FROM tables WHERE id = 'desk-5'").get()).toEqual({ state_json: null });
  });

  it('私视图按结算时间优先清理，孤儿和旧格式七天兜底，不误删旧活局或刚结束的长局', async () => {
    await db.exec(`INSERT INTO tables(id, room_id, room_epoch, game, status, state_json, created_at, started_at, ended_at, updated_at)
      VALUES ('done','lobby','epoch-lobby','ddz','ended','{}',1,1,NULL,1),
             ('recent','lobby','epoch-lobby','ddz','ended','{}',1,1,2,2),
             ('live','lobby','epoch-lobby','ddz','playing','{}',1,1,NULL,1)`);
    const settle = db.prepare("INSERT INTO table_finalizations(table_id,kind,at) VALUES (?,'result',?)");
    await settle.run('done', now - day - 1);
    await settle.run('recent', now - day);
    const turn = (data: Record<string, unknown>, ts = 1) => events.append('lobby', {
      type: 'parlor.table.turn', ts, from: 'system', text: '私视图', scope: { kind: 'seat', seatId: 's1' }, data,
      audience: [{ cooId: A, seatId: 's1' }],
    });
    await turn({ table: {} });
    await turn({ tableId: 'orphan' });
    await turn({ tableId: 'done' }, now - 2 * day);
    await turn({ tableId: 'recent' });
    await turn({ table: { tableId: 'live' } });
    await turn({ table: {} }, now - 7 * day);
    await db.prepare("UPDATE rooms SET archived_at = 1 WHERE id = 'lobby'").run();
    const remaining = () => db.prepare('SELECT seq FROM events ORDER BY seq').all();
    const reader = new EventDb(db, undefined, () => now);
    expect((await reader.archive('lobby', { cooId: A, after: 0, limit: 2 })).events.map(e => e.seq)).toEqual([4, 5]);
    expect((await reader.history('lobby', { cooId: A })).map(e => e.seq)).toEqual([4, 5, 6]);
    await pruneGatewayData(db, now);
    expect(await remaining()).toEqual([{ seq: 4 }, { seq: 5 }, { seq: 6 }]);
    expect(await db.prepare('SELECT id FROM tables WHERE state_json IS NULL').all()).toEqual([{ id: 'done' }]);
    await pruneGatewayData(db, now + 1);
    expect(await remaining()).toEqual([{ seq: 5 }]);
    expect(await db.prepare('SELECT id FROM tables WHERE state_json IS NOT NULL').all()).toEqual([{ id: 'live' }]);
  });

  it('归档满七天仍保底，超期后分批清空，活跃厅有序号空洞也保底 500 条', async () => {
    await db.exec(`INSERT INTO events(room_id, seq, ts, type, from_kind, from_id, scope_kind, text)
      SELECT id, n * 2, 1, 'parlor.say', 'system', 'system', 'room', '旧消息'
      FROM rooms CROSS JOIN generate_series(1, 502) AS n`);
    await db.prepare("UPDATE rooms SET archived_at = ? WHERE id = 'other'").run(now - 7 * day);
    await pruneGatewayData(db, now);
    expect(await events.count('lobby')).toBe(500);
    expect(await events.count('other')).toBe(500);
    await db.exec(`INSERT INTO events(room_id, seq, ts, type, from_kind, from_id, scope_kind, text)
      SELECT 'other', n, 2, 'parlor.say', 'system', 'system', 'room', '旧消息' FROM generate_series(2000, 6500) AS n`);
    await pruneGatewayData(db, now + 1);
    expect(await events.count('other')).toBe(1);
    await db.prepare("UPDATE rooms SET archived_at = NULL WHERE id = 'other'").run();
    await pruneGatewayData(db, now + 1);
    expect(await events.count('other')).toBe(1);
    await db.prepare("UPDATE rooms SET archived_at = 1 WHERE id = 'other'").run();
    await pruneGatewayData(db, now + 1);
    expect(await events.count('other')).toBe(0);
    expect(await events.count('lobby')).toBe(500);
  });

  it('两种回执按创建时间保留 24 小时，信箱只删已读旧牌桌提醒，邀请从处理时起保留七天', async () => {
    for (const [id, at] of [['old', now - day - 1], ['edge', now - day]] as const) {
      await db.prepare(`INSERT INTO action_receipts(coo_id, request_id, room_id, hash, receipt_json, created_at)
                        VALUES (?, ?, 'lobby', 'h', '{}', ?)`).run(A, id, at);
      await db.prepare(`INSERT INTO table_entry_receipts(coo_id, request_id, source_token_hash, result_token_hash, body_key, receipt_json, created_at)
                        VALUES (?, ?, 's', 'r', 'b', '{}', ?)`).run(A, id, at);
    }
    const edge = now - 7 * day;
    for (const [id, kind, action, ts, read] of [
      ['old', 'ledger', 'table', 1, 2], ['edge', 'ledger', 'table', edge, edge],
      ['unread', 'ledger', 'table', 1, null], ['whisper', 'whisper', null, 1, 2],
      ['gift', 'gift', null, 1, 2], ['ledger', 'ledger', 'reward', 1, 2],
    ] as const) {
      await db.prepare(`INSERT INTO mail(id, ts, coo_id, room_id, kind, action, from_name, text, read_at)
                        VALUES (?, ?, ?, 'lobby', ?, ?, '系统', '消息', ?)`).run(id, ts, A, kind, action, read);
    }
    for (const [id, status, handled, expires] of [
      ['old', 'accepted', edge - 1, edge], ['edge', 'declined', edge, edge],
      ['waiting', 'pending', null, now + day], ['due', 'pending', null, now],
    ] as const) {
      await db.prepare(`INSERT INTO room_invitations(id, room_id, invited_by, target_coo_id, status, created_at, expires_at, handled_at)
                        VALUES (?, 'lobby', ?, ?, ?, 1, ?, ?)`).run(id, A, B, status, expires, handled);
    }
    await pruneGatewayData(db, now);
    for (const table of ['action_receipts', 'table_entry_receipts']) {
      expect(await db.prepare(`SELECT request_id FROM ${table}`).all()).toEqual([{ request_id: 'edge' }]);
    }
    expect((await db.prepare('SELECT id FROM mail ORDER BY seq').all()).map(row => row.id))
      .toEqual(['edge', 'unread', 'whisper', 'gift', 'ledger']);
    expect(await db.prepare('SELECT id, status FROM room_invitations ORDER BY id').all()).toEqual([
      { id: 'due', status: 'expired' }, { id: 'edge', status: 'declined' }, { id: 'waiting', status: 'pending' },
    ]);
  });

  it('删掉超过保留期的事件，最后 500 条永远留着', async () => {
    // 601 条：seq 1 很旧，seq 2..601 都是新的。
    for (let index = 0; index < 601; index += 1) {
      await events.append('lobby', {
        type: 'parlor.say',
        ts: index === 0 ? 1 : 10_000,
        from: 's1',
        scope: { kind: 'room' },
        text: `第 ${index + 1} 条`,
      });
    }
    expect(await events.prune('lobby', 10_000 + 1, 500)).toBe(101);
    expect(await events.count('lobby')).toBe(500);
    const left = await events.recent('lobby', { cooId: A, limit: 200 });
    expect(left).toHaveLength(200);
    expect(left[0].seq).toBe(402);
    expect(left.at(-1)?.seq).toBe(601);
  });
});
