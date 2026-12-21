import { createHash, randomBytes } from 'node:crypto';
import type { CooAccountDb, ParentAccount } from '../db/coo-account-db.ts';
import { withTransaction, type Db } from '../db/db.ts';
import { HttpError } from './http.ts';

const CODE_TTL = 5 * 60_000;
const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');

export async function issueParentLoginCode(db: Db, account: ParentAccount, now: number) {
  const code = randomBytes(24).toString('base64url');
  const expiresAt = now + CODE_TTL;
  await withTransaction(db, async () => {
    const active = await db.prepare(
      "SELECT id FROM accounts WHERE id=? AND status='active' AND session_version=? FOR UPDATE",
    ).get(account.id, account.sessionVersion);
    if (!active) throw new HttpError(401, '家长账户已变更，请重试');
    await db.prepare(`
      INSERT INTO parent_login_codes (account_id, code_hash, account_version, expires_at) VALUES (?,?,?,?)
      ON CONFLICT (account_id) DO UPDATE SET code_hash=excluded.code_hash,
        account_version=excluded.account_version, expires_at=excluded.expires_at
    `).run(account.id, hashCode(code), account.sessionVersion, expiresAt);
  });
  return { code, expiresAt };
}

export async function redeemParentLoginCode(db: Db, coo: CooAccountDb, code: unknown, now: () => number) {
  if (typeof code !== 'string' || !/^[\w-]{32}$/.test(code)) return null;
  const hash = hashCode(code);
  const login = await db.prepare('SELECT account_id FROM parent_login_codes WHERE code_hash=?')
    .get(hash) as { account_id: string } | undefined;
  if (!login) return null;

  return withTransaction(db, async () => {
    const active = await db.prepare(`
      SELECT a.id, a.session_version FROM accounts a JOIN coos c ON c.id=a.coo_id
      WHERE a.id=? AND a.status='active' AND c.status='active' FOR UPDATE OF a
    `).get(login.account_id) as { id: string; session_version: number } | undefined;
    if (!active) return null;
    const deleted = await db.prepare(`
      DELETE FROM parent_login_codes WHERE account_id=? AND code_hash=? AND account_version=? AND expires_at>?
    `).run(active.id, hash, active.session_version, now());
    if (!deleted.changes) return null;
    const account = await coo.byId(active.id);
    const session = await coo.createSession(active.id);
    if (!account || !session) throw new HttpError(409, '家长账户已变更，请重新扫码');
    return { account, session };
  });
}
