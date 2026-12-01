/**
 * 全局 Coo 身份 + 家长账户的 SQLite store。
 *
 * 一个 Coo 一个家长账户（1:1）：Coo 第一次注册身份时自动建账户，服务器生成一把
 * 全局 ownerKey，明文只在创建/轮换时交给调用方一次；库里只存 SHA-256 哈希。
 * 账户视图（views()/publicAccount）不包含 ownerKeyHash。
 *
 * 与 accounts.ts（JSON 原型）语义一致，但唯一真相在 coos/accounts 两张表：
 * - accounts.coo_id 的 UNIQUE 管住「一个 Coo 一个账户」；
 * - accounts.owner_key_hash 的 UNIQUE 管住「一把 key 只对应一个账户」；
 * - session_version 在轮换 key / 退出所有设备时 +1，旧会话按版本失效。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { migrate, withTransaction, type Db } from './db.ts';
import { hasInvalidNameCharacters, MAX_DISPLAY_NAME, normalizeDisplayName, truncateDisplayName } from './display-name.ts';
import { isCooId, isCooSecret, type ClaimResult } from './ledger.ts';

/**
 * 家长账户的默认容量。
 *
 * 这是**应用层**的一个上限（accounts 表没有库级 CHECK），只用来兜住异常增长；
 * 0.37.5 及以前是 500，把自己钉死在「一个客厅最多 500 位家人」上——Coo 身份 882 个、
 * 账户已经 500 条、连续多天新增 15～131 条，于是新的 Coo 全都进不来。
 * 现在按「够用很多年」取 5000，并允许用 `--account-limit` / `PARLOR_ACCOUNT_LIMIT` 覆盖。
 */
export const DEFAULT_ACCOUNT_LIMIT = 5000;

/**
 * 账户表满：这是**容量**问题，不是请求写错了。
 * 单独一个类型，网关才能回 503 并给一句人话，而不是把内部文案原样 500 弹给用户。
 */
export class AccountLimitError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`客厅的家长账户已满（上限 ${limit} 位家人），暂时接待不了新的家人；请联系房主扩容`);
    this.name = 'AccountLimitError';
    this.limit = limit;
  }
}

export class AccountCreationRateError extends Error {
  constructor() {
    super('新家长账户创建过于频繁，请稍后重试');
    this.name = 'AccountCreationRateError';
  }
}
/** ownerKey 是 24 字节随机；SHA-256 足够，不拿它当低熵密码。 */
export const OWNER_KEY_BYTES = 24;

export const COO_KINDS = ['pet', 'human', 'legacy', 'system'] as const;
export type CooKind = (typeof COO_KINDS)[number];
export type CooStatus = 'active' | 'disabled';

export const isCooKind = (value: unknown): value is CooKind => (
  typeof value === 'string' && (COO_KINDS as readonly string[]).includes(value)
);

export interface ParentAccount {
  id: string;
  cooId: string;
  displayName: string;
  createdAt: number;
  ownerKeyHash: string;
  /** 轮换 key / 退出所有设备时 +1；会话拿旧版本就失效。 */
  sessionVersion: number;
  lastLoginAt: number | null;
  status: CooStatus;
}

/** 发给网页/World 的账户视图：不带 ownerKeyHash。 */
export interface AccountView {
  id: string;
  cooId: string;
  displayName: string;
  createdAt: number;
}

export interface CooRecord {
  id: string;
  kind: CooKind;
  displayName: string;
  createdAt: number;
  lastSeenAt: number | null;
  status: CooStatus;
  /** coos.secret_hash 是否存在；哈希本身不往外给。 */
  hasSecret: boolean;
}

/** 家长门户的会话：只存 token 哈希，明文只在 Set-Cookie 时出现一次。 */
export interface ParentSession {
  id: string;
  accountId: string;
  token: string;
  createdAt: number;
  expiresAt: number;
}

export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

export interface CooAccountDbOptions {
  now?: () => number;
  limit?: number;
  creationLimitPerHour?: number;
  onCapacityWarning?: (count: number, limit: number) => void;
}

export interface EnsureAccountResult {
  account: ParentAccount;
  /** 只在这次新建时返回；之后只能从 Coo 部署的 .env 拿，或显式轮换。 */
  ownerKey?: string;
  created: boolean;
}

interface AccountRow {
  id: string;
  coo_id: string;
  display_name: string;
  owner_key_hash: string;
  session_version: number;
  created_at: number;
  last_login_at: number | null;
  status: string;
}

interface CooRow {
  id: string;
  kind: string;
  display_name: string;
  secret_hash: string | null;
  created_at: number;
  last_seen_at: number | null;
  status: string;
}

const ACCOUNT_COLUMNS = 'id, coo_id, display_name, owner_key_hash, session_version, created_at, last_login_at, status';
const ACCOUNT_COLUMNS_A = 'a.id, a.coo_id, a.display_name, a.owner_key_hash, a.session_version, a.created_at, a.last_login_at, a.status';
const COO_COLUMNS = 'id, kind, display_name, secret_hash, created_at, last_seen_at, status';
const HEX64 = /^[0-9a-f]{64}$/;
const OWNER_KEY_SHAPE = /^[A-Za-z0-9_-]{32}$/;

const cleanName = (value: unknown): string => (
  truncateDisplayName(normalizeDisplayName(value), MAX_DISPLAY_NAME)
);

const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');

/**
 * 默认账户名的唯一出处：「<孩子名>的家长」。
 *
 * 建账户的时机可能早于落座（join 先建账户再落座，避免留下僵尸席位），
 * 那时库里还查不到席位名，所以调用方要把孩子名直接传进来，走同一个约定。
 */
export const parentAccountName = (child: string): string => {
  const name = truncateDisplayName(normalizeDisplayName(child), MAX_DISPLAY_NAME - '的家长'.length);
  return name ? `${name}的家长` : '家长';
};

const sameHash = (a: string, b: string): boolean => {
  if (!HEX64.test(a) || !HEX64.test(b)) return false;
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
};

const makeOwnerKey = (): string => randomBytes(OWNER_KEY_BYTES).toString('base64url');

const toParentAccount = (row: AccountRow): ParentAccount => ({
  id: row.id,
  cooId: row.coo_id,
  displayName: row.display_name,
  createdAt: Number(row.created_at),
  ownerKeyHash: row.owner_key_hash,
  sessionVersion: Number(row.session_version),
  lastLoginAt: row.last_login_at === null ? null : Number(row.last_login_at),
  status: row.status === 'disabled' ? 'disabled' : 'active',
});

/** 默认的账户视图：永远不带 ownerKeyHash。 */
export const publicAccount = (account: ParentAccount): AccountView => ({
  id: account.id,
  cooId: account.cooId,
  displayName: account.displayName,
  createdAt: account.createdAt,
});

let savepointSeq = 0;

/**
 * 一段写入要原子生效。外层没有事务时用 withTransaction（BEGIN IMMEDIATE）；
 * 已经被调用方包在事务里时改用 SAVEPOINT，只回滚这一段，不拆外层事务。
 */
const atomically = async <T>(db: Db, fn: () => Promise<T>): Promise<T> => {
  const flag = (db as Db & { isTransaction?: boolean }).isTransaction;
  if (flag === false) return withTransaction(db, fn);
  savepointSeq += 1;
  const name = `coo_account_sp_${savepointSeq}`;
  await db.exec(`SAVEPOINT ${name}`);
  try {
    const value = await fn();
    await db.exec(`RELEASE SAVEPOINT ${name}`);
    return value;
  } catch (error) {
    try {
      await db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
      await db.exec(`RELEASE SAVEPOINT ${name}`);
    } catch { /* 连接已经坏了；保留原始错误 */ }
    throw error;
  }
};

export class CooAccountDb {
  readonly db: Db;
  private readonly now: () => number;
  private readonly limit: number;
  private readonly creationLimitPerHour?: number;
  private readonly onCapacityWarning?: (count: number, limit: number) => void;
  private capacityWarningIssued = false;

  constructor(db: Db, options: CooAccountDbOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    const limit = options.limit ?? DEFAULT_ACCOUNT_LIMIT;
    this.limit = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_ACCOUNT_LIMIT;
    this.creationLimitPerHour = options.creationLimitPerHour;
    this.onCapacityWarning = options.onCapacityWarning;
  }

  get size(): Promise<number> {
    return this.count();
  }

  async count(): Promise<number> {
    const row = await this.db.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number };
    return Number(row.n);
  }

  async checkCapacityWarning(): Promise<void> {
    if (this.onCapacityWarning) this.warnIfNearCapacity(await this.count());
  }

  private warnIfNearCapacity(count: number): void {
    if (!this.onCapacityWarning || this.capacityWarningIssued || count < Math.ceil(this.limit * 0.8)) return;
    this.capacityWarningIssued = true;
    this.onCapacityWarning(count, this.limit);
  }

  /**
   * 注册/认领一份全局 Coo 身份。第一次带 secret 注册就建 coos 行；
   * 已存在且 secret 对得上返回 ok（只更新 last_seen_at），对不上返回 mismatch。
   * 同一个 secret 不能绑到第二个 coo（secret_hash 的唯一索引兜底）。
   */
  async registerCoo(cooId: string, secret: string, kind: CooKind = 'pet', displayName = ''): Promise<ClaimResult> {    if (!isCooId(cooId) || !isCooSecret(secret) || !isCooKind(kind)) return 'invalid';
    const hash = hashKey(secret);
    return await atomically(this.db, async () => {
      const row = await this.cooRow(cooId);
      const now = this.now();
      const holder = await this.db.prepare('SELECT id FROM coos WHERE secret_hash = ?').get(hash) as { id: string } | undefined;
      if (holder && holder.id !== cooId) return 'invalid';

      if (!row) {
        await this.db.prepare(
          `INSERT INTO coos(id, kind, display_name, secret_hash, created_at, last_seen_at, status)
           VALUES (?, ?, ?, ?, ?, ?, 'active')`,
        ).run(cooId, kind, cleanName(displayName), hash, now, now);
        return 'ok';
      }
      if (row.status !== 'active') return 'invalid';
      if (!row.secret_hash) {
        // 先由 ensureAccount 建的占位身份：第一次带 secret 注册时认领它。
        const name = cleanName(displayName);
        await this.db.prepare(
          `UPDATE coos SET secret_hash = ?, kind = ?,
             display_name = CASE WHEN ? <> '' THEN ? ELSE display_name END,
             last_seen_at = ?
           WHERE id = ?`,
        ).run(hash, kind, name, name, now, cooId);
        return 'ok';
      }
      if (!sameHash(row.secret_hash, hash)) return 'mismatch';
      await this.db.prepare('UPDATE coos SET last_seen_at = ? WHERE id = ?').run(now, cooId);
      return 'ok';
    });
  }

  /**
   * 只校验，不自动注册。未知 coo、没注册过 secret、被禁用都算 invalid；
   * 已注册但 secret 不同是 mismatch。
   */
  async claimIdentity(cooId: string, secret: string): Promise<ClaimResult> {
    if (!isCooId(cooId) || !isCooSecret(secret)) return 'invalid';
    return await atomically(this.db, async () => {
      const row = await this.cooRow(cooId);
      if (!row || row.status !== 'active' || !row.secret_hash) return 'invalid';
      if (!sameHash(row.secret_hash, hashKey(secret))) return 'mismatch';
      await this.db.prepare('UPDATE coos SET last_seen_at = ? WHERE id = ?').run(this.now(), cooId);
      return 'ok';
    });
  }

  /** 家长自己下场用的固定玩家身份（human coo）；第一次下场时才建。 */
  async playerCooOf(accountId: string): Promise<string | null> {
    const row = await this.db.prepare('SELECT player_coo_id FROM accounts WHERE id = ?')
      .get(accountId) as { player_coo_id: string | null } | undefined;
    return row?.player_coo_id ?? null;
  }

  /** 这个 coo 是不是某个家长账户的下场身份（网页邀请只对这类人开放）。 */
  async isPlayerCoo(cooId: string): Promise<boolean> {
    const row = await this.db.prepare(
      `SELECT 1 AS hit FROM accounts
        WHERE player_coo_id = ? AND status = 'active' LIMIT 1`,
    ).get(cooId) as { hit: number } | undefined;
    return row !== undefined;
  }

  /**
   * 按名字找家长；人不在座也能找到。
   * 玩家身份的显示名（也就是席位名）与账户显示名都认。
   * `cooId` 为 null = 这个账户还没下过场，没有可收信的下场身份。
   */
  async findParentsByName(name: string): Promise<{ accountId: string; cooId: string | null; name: string }[]> {
    const clean = cleanName(name);
    if (!clean) return [];
    // 旧账户的显示名可能仍保留全角等兼容字符。
    const original = hasInvalidNameCharacters(name) ? clean : truncateDisplayName(name.trim().replace(/\s+/g, ' '), MAX_DISPLAY_NAME);
    const rows = await this.db.prepare(
      `SELECT a.id AS account_id, a.player_coo_id AS coo_id, a.display_name AS account_name,
              COALESCE(c.display_name, '') AS player_name
         FROM accounts a
         LEFT JOIN coos c ON c.id = a.player_coo_id
        WHERE a.status = 'active'
          AND (lower(a.display_name) IN (lower(?), lower(?)) OR lower(c.display_name) IN (lower(?), lower(?)))`,
    ).all(clean, original, clean, original) as {
      account_id: string; coo_id: string | null; account_name: string; player_name: string;
    }[];
    const seen = new Set<string>();
    const out: { accountId: string; cooId: string | null; name: string }[] = [];
    for (const row of rows) {
      const key = row.coo_id ?? `account:${row.account_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        accountId: row.account_id,
        cooId: row.coo_id,
        name: row.player_name || row.account_name,
      });
    }
    return out;
  }

  /** 这个 coo 的显示名（家长玩家席位沿用它，换房不丢名字）。 */
  async cooDisplayName(cooId: string): Promise<string> {
    const row = await this.cooRow(cooId);
    return row ? row.display_name : '';
  }

  /** 改 coo 的显示名（不动 secret、不动身份）。 */
  async renameCooDisplay(cooId: string, displayName: string): Promise<boolean> {
    const name = cleanName(displayName);
    if (!name) return false;
    const result = await this.db.prepare('UPDATE coos SET display_name = ? WHERE id = ?').run(name, cooId);
    return Number(result.changes) > 0;
  }

  async bindPlayerCoo(accountId: string, cooId: string): Promise<void> {
    await this.db.prepare('UPDATE accounts SET player_coo_id = ? WHERE id = ?').run(cooId, accountId);
  }

  /**
   * 给已存在的 coo 换一个新 secret（旧 secret 立即失效）。
   * 家长每次下场玩都会拿一枚新的；数据库仍然只存哈希。
   */
  async rotateSecret(cooId: string, secret: string): Promise<void> {
    const row = await this.cooRow(cooId);
    if (!row) throw new Error('这个 Coo 身份不存在');
    await this.db.prepare('UPDATE coos SET secret_hash = ?, last_seen_at = ? WHERE id = ?')
      .run(hashKey(secret), this.now(), cooId);
  }

  /**
   * 自动注册：一个 cooId 只建一个账户。已存在时原样返回，不改名字（改名走 rename）。
   * 新建时返回一次 ownerKey；之后只能从部署的 .env 拿，或轮换。
   * 若 coo 还没注册身份，会在 coos 里先建一个占位（没 secret），之后可由 registerCoo 认领。
   */
  async ensureAccount(cooId: string, displayName?: string, beforeCreate?: () => void): Promise<EnsureAccountResult> {
    if (!isCooId(cooId)) throw new Error('cooId 格式不对');
    const current = await this.byCooId(cooId);
    if (current) return { account: current, created: false };

    return withTransaction(this.db, async () => {
      // 不同身份共享容量。串行核对并写入，以免并发创建超过上限。
      if (this.db.kind === 'postgres') {
        await this.db.prepare("SELECT pg_advisory_xact_lock(hashtext('cortico-parlor-account-capacity'))").get();
      }
      const existing = await this.byCooId(cooId);
      if (existing) return { account: existing, created: false };
      const now = this.now();
      const usage = (await this.db.prepare('SELECT COUNT(*) AS total, COUNT(CASE WHEN created_at > ? THEN 1 END) AS recent FROM accounts')
        .get<{ total: number; recent: number }>(now - 3_600_000))!;
      const count = Number(usage.total);
      if (count >= this.limit) throw new AccountLimitError(this.limit);
      if (this.creationLimitPerHour !== undefined && Number(usage.recent) >= this.creationLimitPerHour) {
        throw new AccountCreationRateError();
      }
      beforeCreate?.();

      const name = cleanName(displayName) || (await this.defaultAccountName(cooId));
      if (!(await this.cooRow(cooId))) {
        await this.db.prepare(
          `INSERT INTO coos(id, kind, display_name, secret_hash, created_at, last_seen_at, status)
           VALUES (?, 'pet', ?, NULL, ?, ?, 'active')`,
        ).run(cooId, name, now, now);
      }

      const ownerKey = makeOwnerKey();
      const account: ParentAccount = {
        id: randomUUID(),
        cooId,
        displayName: name || '家长',
        createdAt: now,
        ownerKeyHash: hashKey(ownerKey),
        sessionVersion: 1,
        lastLoginAt: null,
        status: 'active',
      };
      await this.insertAccount(account);
      this.db.afterCommit(() => this.warnIfNearCapacity(count + 1));
      return { account, ownerKey, created: true };
    });
  }

  /** 家长账户的默认显示名：「<孩子名>的家长」；孩子不在座就退回 coo 显示名，最后「家长」。 */
  private async defaultAccountName(cooId: string): Promise<string> {
    const seat = await this.db.prepare(
      'SELECT name FROM room_seats WHERE coo_id = ? AND released_at IS NULL ORDER BY joined_at DESC LIMIT 1',
    ).get(cooId) as { name: string } | undefined;
    const coo = await this.cooRow(cooId);
    const child = (seat?.name || coo?.display_name || '').trim();
    return parentAccountName(child);
  }

  /** 用 ownerKey 找账户；找不到/格式不对/账户或 coo 被禁用返回 null。 */
  async verifyOwnerKey(key: string): Promise<ParentAccount | null> {
    if (typeof key !== 'string' || key.length < 16 || key.length > 128) return null;
    const row = await this.db.prepare(
      `SELECT ${ACCOUNT_COLUMNS_A}
         FROM accounts a JOIN coos c ON c.id = a.coo_id
        WHERE a.owner_key_hash = ? AND a.status = 'active' AND c.status = 'active'`,
    ).get(hashKey(key)) as AccountRow | undefined;
    return row ? toParentAccount(row) : null;
  }

  /** 换一把 ownerKey；旧 key 立即失效，session_version +1，所有旧会话也失效。 */
  async rotateOwnerKey(cooId: string): Promise<string | null> {
    if (!isCooId(cooId)) return null;
    return await atomically(this.db, async () => {
      const account = await this.byCooId(cooId);
      const coo = await this.cooRow(cooId);
      if (!account || account.status !== 'active' || !coo || coo.status !== 'active') return null;
      const ownerKey = makeOwnerKey();
      await this.db.prepare(
        'UPDATE accounts SET owner_key_hash = ?, session_version = session_version + 1 WHERE id = ?',
      ).run(hashKey(ownerKey), account.id);
      return ownerKey;
    });
  }

  /** 登录后改显示名；空名字拒绝。 */
  async rename(accountId: string, displayName: string): Promise<ParentAccount | null> {
    if (typeof accountId !== 'string' || accountId.length === 0) return null;
    const name = cleanName(displayName);
    if (!name) return null;
    return await atomically(this.db, async () => {
      const result = await this.db.prepare('UPDATE accounts SET display_name = ? WHERE id = ?').run(name, accountId);
      if (Number(result.changes) === 0) return null;
      return (await this.byId(accountId)) ?? null;
    });
  }

  /** 退出所有设备；不动 ownerKey，session_version +1。 */
  async bumpSession(accountId: string): Promise<boolean> {
    if (typeof accountId !== 'string' || accountId.length === 0) return false;
    const result = await this.db.prepare(
      'UPDATE accounts SET session_version = session_version + 1 WHERE id = ?',
    ).run(accountId);
    return Number(result.changes) > 0;
  }

  async byCooId(cooId: string): Promise<ParentAccount | undefined> {
    const row = await this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE coo_id = ?`)
      .get(cooId) as AccountRow | undefined;
    return row ? toParentAccount(row) : undefined;
  }

  async byId(accountId: string): Promise<ParentAccount | undefined> {
    const row = await this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`)
      .get(accountId) as AccountRow | undefined;
    return row ? toParentAccount(row) : undefined;
  }

  /** 全局 Coo 身份；不含 secret 哈希。 */
  async findCoo(cooId: string): Promise<CooRecord | undefined> {
    const row = await this.cooRow(cooId);
    if (!row) return undefined;
    return {
      id: row.id,
      kind: isCooKind(row.kind) ? row.kind : 'legacy',
      displayName: row.display_name,
      createdAt: Number(row.created_at),
      lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
      status: row.status === 'disabled' ? 'disabled' : 'active',
      hasSecret: row.secret_hash !== null && row.secret_hash !== '',
    };
  }

  view(account: ParentAccount): AccountView {
    return publicAccount(account);
  }

  /** 所有账户的对外视图；不带 ownerKeyHash。 */
  async views(): Promise<AccountView[]> {
    return (await this.all()).map(publicAccount);
  }

  /** 所有账户（含哈希，仅供服务端内部用）。 */
  async all(): Promise<ParentAccount[]> {
    const rows = await this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts ORDER BY created_at, id`)
      .all() as unknown as AccountRow[];
    return rows.map(toParentAccount);
  }

  /** 调用方先验证家长身份。会馆账号开的家长会话随对应的会馆会话失效。 */
  async createSession(accountId: string, ttlMs = SESSION_TTL_MS,
    webSession?: { tokenHash: string; expiresAt: number }): Promise<ParentSession | null> {
    const account = await this.byId(accountId);
    if (!account || account.status !== 'active') return null;
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    const now = this.now();
    const expiresAt = Math.min(now + Math.max(60_000, ttlMs), webSession?.expiresAt ?? Infinity);
    if (expiresAt <= now) return null;
    await this.db.prepare(
      `INSERT INTO account_sessions(id, account_id, token_hash, session_version, created_at, last_seen_at, expires_at
        ${webSession ? ', web_session_hash' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?${webSession ? ', ?' : ''})`,
    ).run(id, accountId, hashKey(token), account.sessionVersion, now, now, expiresAt,
      ...(webSession ? [webSession.tokenHash] : []));
    return { id, accountId, token, createdAt: now, expiresAt };
  }

  /** 认会话：过期、被撤销、版本变了（轮换 key/退出所有设备）都不认。 */
  async verifySession(token: string): Promise<{
    account: ParentAccount; sessionId: string; expiresAt: number; webSessionHash?: string;
  } | null> {
    if (typeof token !== 'string' || token.length < 16 || token.length > 128) return null;
    const now = this.now();
    const postgres = this.db.kind === 'postgres';
    const webSessionCheck = postgres ? `
          AND (s.web_session_hash IS NULL OR EXISTS (
            SELECT 1 FROM web_player_sessions w JOIN coos p ON p.id=w.coo_id AND p.status='active'
            WHERE w.token_hash=s.web_session_hash AND w.account_id=a.id AND p.id=a.player_coo_id
              AND w.account_version=a.session_version AND w.expires_at>?
          ))` : '';
    const row = await this.db.prepare(
      `SELECT s.id AS session_id, s.expires_at AS expires_at,
              ${postgres ? 's.web_session_hash,' : ''}
              ${ACCOUNT_COLUMNS_A}
         FROM account_sessions s
         JOIN accounts a ON a.id = s.account_id
         JOIN coos c ON c.id = a.coo_id
        WHERE s.token_hash = ? AND s.revoked_at IS NULL
          AND s.expires_at > ? AND s.session_version = a.session_version
          AND a.status = 'active' AND c.status = 'active'${webSessionCheck}`,
    ).get(hashKey(token), now, ...(postgres ? [now] : [])) as (AccountRow & {
      session_id: string; expires_at: number; web_session_hash?: string;
    }) | undefined;
    if (!row) return null;
    const account = toParentAccount(row);
    await this.db.prepare('UPDATE account_sessions SET last_seen_at = ? WHERE id = ?')
      .run(now, row.session_id);
    return { account, sessionId: row.session_id, expiresAt: Number(row.expires_at),
      ...(row.web_session_hash ? { webSessionHash: row.web_session_hash } : {}) };
  }

  async revokeSession(token: string): Promise<boolean> {
    const result = await this.db.prepare(
      'UPDATE account_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
    ).run(this.now(), hashKey(token));
    return Number(result.changes) > 0;
  }

  /** 轮换 key / 退出所有设备时顺手撤掉所有会话。 */
  async revokeAllSessions(accountId: string): Promise<void> {
    await this.db.prepare('UPDATE account_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL')
      .run(this.now(), accountId);
  }

  /** 清理已过期或撤销超过保留期的家长会话，避免 account_sessions 无限增长。 */
  async pruneSessions(now = this.now(), revokedRetentionMs = 7 * 24 * 3_600_000): Promise<number> {
    const revokedBefore = now - Math.max(0, revokedRetentionMs);
    const result = await this.db.prepare(
      'DELETE FROM account_sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)',
    ).run(now, revokedBefore);
    return Number(result.changes);
  }

  private async cooRow(cooId: string): Promise<CooRow | undefined> {
    return await this.db.prepare(`SELECT ${COO_COLUMNS} FROM coos WHERE id = ?`).get(cooId) as CooRow | undefined;
  }

  private async insertAccount(account: ParentAccount): Promise<void> {
    await this.db.prepare(
      `INSERT INTO accounts(id, coo_id, display_name, owner_key_hash, session_version, created_at, last_login_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      account.id,
      account.cooId,
      account.displayName,
      account.ownerKeyHash,
      account.sessionVersion,
      account.createdAt,
      account.lastLoginAt,
      account.status,
    );
  }
}

/** 打开（或新建）一个库并建表，返回 store；用完由调用方关闭 `store.db`。 */
export const openCooAccountDb = async (
  file = ':memory:',
  options: CooAccountDbOptions = {},
): Promise<CooAccountDb> => {
    const { openDb } = await import('./storage/sqlite.ts');
    const db = openDb(file);
  await migrate(db);
  return new CooAccountDb(db, options);
};

/** 只给测试/诊断用：判断字符串是不是本模块生成的 ownerKey 形状。 */
export const isOwnerKeyShape = (value: unknown): value is string => (
  typeof value === 'string' && OWNER_KEY_SHAPE.test(value)
);
