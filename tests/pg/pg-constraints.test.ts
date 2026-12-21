import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate, withTransaction, type Db } from '../../src/gateway/db/db.ts';
import { EventDb } from '../../src/gateway/db/event-db.ts';
import { lockCooRows } from '../../src/gateway/storage/locks.ts';
import { PgDb } from '../../src/gateway/storage/postgres.ts';
import { closeTestDb, openTestDb } from '../helpers/test-db.ts';
let db: Db;

beforeEach(async () => {
  db = await openTestDb();
});

afterEach(async () => {
  await closeTestDb(db);
});

const coo = async (id: string, kind = 'pet'): Promise<void> => {
  await db.prepare('INSERT INTO coos(id, kind, display_name, created_at) VALUES (?, ?, ?, ?)').run(id, kind, id, 1);
};

const room = async (id: string, owner: string, capacity = 8, kind = 'room'): Promise<void> => {
  await db.prepare(
    'INSERT INTO rooms(id, kind, name, owner_coo_id, visibility, capacity, epoch, seq, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 1)',
  ).run(id, kind, id, kind === 'hall' ? null : owner, 'unlisted', capacity, `epoch-${id}`);
};

const seat = async (roomId: string, id: string, cooId: string, name: string, token: string): Promise<void> => {
  await db.prepare(
    'INSERT INTO room_seats(room_id, id, coo_id, kind, name, tier, token_hash, joined_at, visible_from_seq) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)',
  ).run(roomId, id, cooId, 'pet', name, 'digest', token);
};

describe('PostgreSQL 数据约束与事务', () => {
  it('身份 → 账户 → 客厅 → 席位的基本写入', async () => {
    await coo('coo-aaaaaaaa');
    await db.prepare(
      'INSERT INTO accounts(id, coo_id, display_name, owner_key_hash, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run('a1', 'coo-aaaaaaaa', '爸爸', 'a'.repeat(64), 1);
    await room('lobby', 'coo-aaaaaaaa');
    await seat('lobby', 's1', 'coo-aaaaaaaa', '阿岚', 'token-1');

    const account = await db.prepare('SELECT coo_id, display_name FROM accounts WHERE id = ?').get('a1') as { coo_id: string; display_name: string };
    expect(account).toEqual({ coo_id: 'coo-aaaaaaaa', display_name: '爸爸' });
    const row = await db.prepare('SELECT COUNT(*) AS n FROM room_seats WHERE released_at IS NULL').get() as { n: number };
    expect(row.n).toBe(1);
  });

  it('一个 Coo 全局只能一个活跃席位', async () => {
    await coo('coo-aaaaaaaa');
    await room('lobby', 'coo-aaaaaaaa');
    await room('other', 'coo-aaaaaaaa');
    await seat('lobby', 's1', 'coo-aaaaaaaa', '阿岚', 'token-1');
    await expect(seat('other', 's1', 'coo-aaaaaaaa', '阿岚', 'token-2')).rejects.toThrow(/UNIQUE|duplicate key/i);
  });

  it('一个客厅一个活跃席位的名字唯一；释放后可以复用', async () => {
    await coo('coo-aaaaaaaa');
    await coo('coo-bbbbbbbb');
    await room('lobby', 'coo-aaaaaaaa');
    await seat('lobby', 's1', 'coo-aaaaaaaa', '阿岚', 'token-1');
    await expect(seat('lobby', 's2', 'coo-bbbbbbbb', '阿岚', 'token-2')).rejects.toThrow(/UNIQUE|duplicate key/i);

    await db.prepare('UPDATE room_seats SET released_at = 2, visible_to_seq = 0 WHERE room_id = ? AND id = ?').run('lobby', 's1');
    await expect(seat('lobby', 's3', 'coo-bbbbbbbb', '阿岚', 'token-3')).resolves.not.toThrow();
  });

  it('容量 trigger：只算活跃的非 observer 席位', async () => {
    await coo('coo-aaaaaaaa');
    await coo('coo-bbbbbbbb');
    await coo('coo-cccccccc');
    await room('lobby', 'coo-aaaaaaaa', 2);
    await seat('lobby', 's1', 'coo-aaaaaaaa', '甲', 'token-1');
    await seat('lobby', 's2', 'coo-bbbbbbbb', '乙', 'token-2');
    await expect(seat('lobby', 's3', 'coo-cccccccc', '丙', 'token-3')).rejects.toThrow(/room_full/);
  });

  it('一个 Coo 一个账户', async () => {
    await coo('coo-aaaaaaaa');
    await db.prepare('INSERT INTO accounts(id, coo_id, display_name, owner_key_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('a1', 'coo-aaaaaaaa', '爸爸', 'a'.repeat(64), 1);
    await expect(db.prepare('INSERT INTO accounts(id, coo_id, display_name, owner_key_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('a2', 'coo-aaaaaaaa', '妈妈', 'b'.repeat(64), 1)).rejects.toThrow(/UNIQUE|duplicate key/i);
  });

  it('外键打开：账户必须有对应 coo', async () => {
    await expect(db.prepare('INSERT INTO accounts(id, coo_id, display_name, owner_key_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('a1', 'coo-missing', '爸爸', 'a'.repeat(64), 1)).rejects.toThrow(/FOREIGN KEY|foreign key/i);
  });

  it('事务回滚：写一半失败不留行；提交成功才留', async () => {
    await coo('coo-aaaaaaaa');
    await expect(withTransaction(db, async () => {
      await room('lobby', 'coo-aaaaaaaa');
      throw new Error('stop');
    })).rejects.toThrow('stop');
    expect(((await db.prepare('SELECT COUNT(*) AS n FROM rooms').get()) as { n: number }).n).toBe(0);

    await withTransaction(db, async () => { await room('lobby', 'coo-aaaaaaaa'); });
    expect(((await db.prepare('SELECT COUNT(*) AS n FROM rooms').get()) as { n: number }).n).toBe(1);
  });

  it('嵌套事务：内层失败只回滚内层，外层继续提交', async () => {
    await coo('coo-aaaaaaaa');
    await withTransaction(db, async () => {
      await room('lobby', 'coo-aaaaaaaa');
      await expect(withTransaction(db, async () => {
        await room('inner', 'coo-aaaaaaaa');
        throw new Error('inner');
      })).rejects.toThrow('inner');
      await room('outer2', 'coo-aaaaaaaa');
    });
    const ids = ((await db.prepare('SELECT id FROM rooms ORDER BY id').all()) as { id: string }[]).map((row) => row.id);
    expect(ids).toEqual(['lobby', 'outer2']);
  });

  it('嵌套事务：外层失败时内层成功也一起回滚', async () => {
    await coo('coo-aaaaaaaa');
    await expect(withTransaction(db, async () => {
      await withTransaction(db, async () => { await room('lobby', 'coo-aaaaaaaa'); });
      throw new Error('outer');
    })).rejects.toThrow('outer');
    expect(((await db.prepare('SELECT COUNT(*) AS n FROM rooms').get()) as { n: number }).n).toBe(0);
  });

  it('信箱逐封 read_at：未读只数 read_at IS NULL', async () => {
    await coo('coo-aaaaaaaa');
    await room('lobby', 'coo-aaaaaaaa');
    await db.prepare('INSERT INTO mail(id, ts, coo_id, room_id, kind, from_name, text) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m1', 1, 'coo-aaaaaaaa', 'lobby', 'whisper', '阿岚', '在吗');
    await db.prepare('INSERT INTO mail(id, ts, coo_id, room_id, kind, from_name, text) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m2', 2, 'coo-aaaaaaaa', 'lobby', 'gift', '小满', '礼物');

    expect(((await db.prepare('SELECT COUNT(*) AS n FROM mail WHERE coo_id = ? AND read_at IS NULL').get('coo-aaaaaaaa')) as { n: number }).n).toBe(2);
    await db.prepare('UPDATE mail SET read_at = 3 WHERE id = ?').run('m1');
    expect(((await db.prepare('SELECT COUNT(*) AS n FROM mail WHERE coo_id = ? AND read_at IS NULL').get('coo-aaaaaaaa')) as { n: number }).n).toBe(1);
  });

  it('信箱支持 invite（跨厅邀请）', async () => {
    await coo('coo-aaaaaaaa');
    await room('lobby', 'coo-aaaaaaaa');
    await db.prepare('INSERT INTO mail(id, ts, coo_id, room_id, kind, from_name, text) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m1', 1, 'coo-aaaaaaaa', 'lobby', 'invite', '阿岚', '来我客厅');
    const row = await db.prepare('SELECT kind FROM mail WHERE id = ?').get('m1') as { kind: string };
    expect(row.kind).toBe('invite');
  });

  it('schema 7：筹码时代的表与列都不在了', async () => {
    const rel = await db.prepare("SELECT to_regclass('public.ledger_transfers') AS rel").get() as { rel: string | null };
    expect(rel.rel).toBeNull();
    const pgColumns = async (table: string): Promise<string[]> => (
      (await db.prepare('SELECT column_name AS name FROM information_schema.columns WHERE table_name = ?').all(table)) as { name: string }[]
    ).map((row) => row.name);
    expect(await pgColumns('ledger_entries')).not.toContain('is_refill');
    expect(await pgColumns('tables')).not.toContain('stake');
  });
});

describe('PostgreSQL 并发与断连', () => {
  it('身份状态锁不阻塞房主和事件收件人的外键校验', async () => {
    const owner = 'coo-aaaaaaaa';
    await coo(owner);
    await room('lobby', owner);
    await seat('lobby', 's1', owner, '房主', 'token-1');

    let markLocked!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => { markLocked = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const identityWriter = withTransaction(db, async () => {
      await lockCooRows(db, [owner]);
      markLocked();
      await held;
    });
    try {
      await Promise.race([locked, identityWriter]);
      await withTransaction(db, async () => {
        await db.exec("SET LOCAL lock_timeout = '1s'");
        await room('other', owner);
        await new EventDb(db).append('lobby', {
          type: 'parlor.whisper',
          ts: 2,
          from: 'system',
          scope: { kind: 'seat', seatId: 's1' },
          text: '收到了',
        });
      });
    } finally {
      release();
      await identityWriter;
    }

    expect(await db.prepare('SELECT coo_id FROM event_audience').get()).toEqual({ coo_id: owner });
  });

  it('借出的连接在查询间断开时返回错误，连接池可继续查询', async () => {
    if (!(db instanceof PgDb)) throw new Error('此用例需要 PostgreSQL');
    await expect(db.withClient(async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const ended = new Promise<void>((resolve) => { client.once('end', resolve); });
      expect(await db.prepare('SELECT pg_terminate_backend(?) AS terminated').get(pid)).toEqual({ terminated: 1 });
      await ended;
    })).rejects.toMatchObject({ code: '57P01' });
    expect(await db.prepare('SELECT 1 AS alive').get()).toEqual({ alive: 1 });
  });
});

describe('schema 版本保护', () => {
  it('比本程序新的库拒绝打开', async () => {
    await db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
    await expect(migrate(db)).rejects.toThrow(/schema 99/);
  });
});
