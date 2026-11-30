import { randomInt, randomUUID } from 'node:crypto';
import type { ParentAccount } from './coo-account-db.ts';
import { withTransaction, type Db } from './db.ts';
import { decodeTosses, resolveCoins } from './divination-coins.ts';
import { DIVINATION_LOTS, divinationDay } from './divination-lots.ts';
import {
  DIVINATION_BOARD_LIMIT, DIVINATION_COINS_REQUEST, DIVINATION_NAME, DIVINATION_REQUEST, DIVINATION_ROOM,
  DIVINATION_TOSS_LIMIT, type DivinationBoardEntry, type DivinationChatMessage, type DivinationDay,
  type DivinationCoinDraw, type DivinationDraw, type LotGrade,
} from './divination-protocol.ts';
import { EventDb } from './event-db.ts';
import { HttpError } from './http.ts';
import { MailDb } from './mail-db.ts';

type DrawRow = {
  id: string; day_key: string; display_name: string; player_coo_id: string;
  is_head: number; interpretation: string | null;
} & ({ lot_number: number; lot_grade: LotGrade; coin_rolls: null }
  | { lot_number: null; lot_grade: null; coin_rolls: string });

type DrawAction = { kind: 'lot' | 'start'; requestId: string } | { kind: 'toss'; id: string; step: number };

const REPLY_TIME_MS = 24 * 60 * 60_000;
const REQUEST_ID = /^[0-9a-f-]{36}$/i;
const DRAW_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function dayView(day: string, row?: DrawRow): DivinationDay {
  if (!row) return { day, draw: null };
  const { id, day_key, interpretation } = row;
  if (row.coin_rolls !== null) {
    const tosses = decodeTosses(row.coin_rolls);
    if (tosses.length < DIVINATION_TOSS_LIMIT) return { day, draw: null, cast: { id, day: day_key, tosses } };
    return { day, draw: { id, day: day_key, interpretation, coins: resolveCoins(tosses) } };
  }
  return {
    day, draw: { id, day: day_key, lot: { ...DIVINATION_LOTS[row.lot_number - 1], grade: row.lot_grade },
      head: row.is_head === 1, interpretation },
  };
}

function validateId(id: unknown): string {
  if (typeof id !== 'string' || !DRAW_ID.test(id)) throw new HttpError(400, '问卦编号无效');
  return id.toLowerCase();
}

function validateRequestId(id: unknown): string {
  if (typeof id !== 'string' || !REQUEST_ID.test(id)) throw new HttpError(400, '问卦请求编号无效');
  // 请求号按客户端原样存储，旧版记录可能包含大写字母。
  return id;
}

function tossCoins(): string {
  return `${2 + randomInt(2)}${2 + randomInt(2)}${2 + randomInt(2)}`;
}

export class DivinationDb {
  constructor(
    private readonly db: Db,
    private readonly now: () => number,
    private readonly onCommit: (room: string) => void,
  ) {}

  async draw(account: ParentAccount, body: Record<string, unknown>, hall: string, getPlayer: () => Promise<{ id: string; name: string }>) {
    let action: DrawAction;
    if (body.method === undefined || body.method === 'lot') {
      action = { kind: 'lot', requestId: validateRequestId(body.requestId) };
    } else if (body.method === 'coins' && body.step === 1) {
      action = { kind: 'start', requestId: validateRequestId(body.requestId) };
    } else if (body.method === 'coins' && typeof body.step === 'number'
      && Number.isInteger(body.step) && body.step >= 2 && body.step <= DIVINATION_TOSS_LIMIT) {
      action = { kind: 'toss', id: validateId(body.castId), step: body.step };
    } else {
      throw new HttpError(400, '问卦方式或铜钱次数无效');
    }
    return withTransaction(this.db, async () => {
      const active = await this.db.prepare("SELECT id FROM accounts WHERE id = ? AND status = 'active' FOR UPDATE").get(account.id);
      if (!active) throw new HttpError(403, '家长账户已停用');
      const now = this.now();
      const day = divinationDay(now);
      if (action.kind === 'toss') {
        const cast = await this.db.prepare('SELECT * FROM divination_draws WHERE account_id = ? AND id = ? AND coin_rolls IS NOT NULL')
          .get<DrawRow>(account.id, action.id);
        if (!cast || cast.coin_rolls === null) return { view: dayView(day.key, await this.findToday(account.id, day.key)) };
        const next = cast.coin_rolls.length / 3 + 1;
        // 已提交的摇次允许跨日重传，只有今日的卦才能继续新增一摇。
        if (action.step < next) return { view: dayView(day.key, cast) };
        if (cast.day_key !== day.key) {
          return { view: dayView(day.key, await this.findToday(account.id, day.key)) };
        }
        if (action.step > next) throw new HttpError(409, '请按顺序摇铜钱');
        cast.coin_rolls += tossCoins();
        const complete = action.step === DIVINATION_TOSS_LIMIT;
        await this.db.prepare(`UPDATE divination_draws SET coin_rolls = ?, drawn_at = CASE WHEN ? THEN ? ELSE drawn_at END
          WHERE id = ?`).run(cast.coin_rolls, complete, now, cast.id);
        const view = dayView(day.key, cast);
        const letter = view.draw && 'coins' in view.draw ? await this.sendRequest(account, cast, view.draw, now) : undefined;
        return { view, letter };
      }
      const retry = await this.db.prepare('SELECT * FROM divination_draws WHERE account_id = ? AND request_id = ?')
        .get<DrawRow>(account.id, action.requestId);
      const existing = retry ?? await this.findToday(account.id, day.key);
      if (existing) return { view: dayView(day.key, existing) };

      const player = await getPlayer();
      const lot = action.kind === 'lot' ? DIVINATION_LOTS[randomInt(DIVINATION_LOTS.length)] : undefined;
      const shared = { id: randomUUID(), day_key: day.key, display_name: player.name, player_coo_id: player.id, interpretation: null };
      const row: DrawRow = lot
        ? { ...shared, lot_number: lot.number, lot_grade: lot.grade, is_head: lot.number === day.head ? 1 : 0, coin_rolls: null }
        : { ...shared, lot_number: null, lot_grade: null, is_head: 0, coin_rolls: tossCoins() };
      await this.db.prepare(`INSERT INTO divination_draws
        (id, account_id, coo_id, player_coo_id, day_key, request_id, display_name, lot_number, lot_grade, is_head, drawn_at, coin_rolls)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, account.id, account.cooId, player.id, day.key, action.requestId, player.name,
          row.lot_number, row.lot_grade, row.is_head, now, row.coin_rolls);
      const view = dayView(day.key, row);
      const letter = view.draw ? await this.sendRequest(account, row, view.draw, now) : undefined;
      if (row.is_head === 1) {
        try {
          // EventDb.append 用嵌套事务的保存点。播报语句失败时，已写入的签和信仍可提交。
          await this.sayIn(hall, DIVINATION_NAME, `恭喜 ${player.name} 在问卦阁抽中了头签！`, now, true);
        } catch {
          console.warn('parlor: 问卦阁头签播报未写入', { drawId: row.id });
        }
      }
      return { view, letter };
    });
  }

  private sendRequest(account: ParentAccount, row: DrawRow, draw: DivinationDraw, now: number) {
    const isCoinDraw = 'coins' in draw;
    const label = isCoinDraw ? '解卦' : '解签';
    const reply = JSON.stringify({ scope: 'private', to: row.player_coo_id, text: `【${label} ${row.id}】你的解读` });
    let text: string;
    if (isCoinDraw) {
      const { primary, changed, moving } = draw.coins;
      const details = changed ? `变卦「${changed.name}」\n动爻爻辞\n${moving.map(line => line.text).join('\n')}` : '六爻皆静。';
      text = `家长「${row.display_name}」摇出了本卦「${primary.name}」。\n卦辞：${primary.judgment}\n${details}\n\n`
        + '请根据卦辞或爻辞用自己的话解卦，再用平时的口吻回一句跟你们近况有关的话。可以提到最近聊过的话、一起做的小事，或你还想回应的事。只用你确实记得的细节。想不起具体的事，就从卦辞出发说一句真心话。\n\n';
    } else {
      const { lot } = draw;
      text = `家长「${row.display_name}」抽到了第 ${lot.number} 签（${lot.grade}）。\n${lot.poem}\n宜：${lot.advice}\n${lot.note}\n`
        + '\n解签前，先想想你和家长之间的事。可以是最近聊过的话、一起做过的小事，或一句你还想回应的话。挑一个你确实记得、又和这支签有共鸣的细节，想想签诗里的哪句话或哪个意象让你想起它。\n'
        + '用你平时和家长说话的口吻，把这处联系和你想对家长说的话写成两三句。要是想不起合适的经历，就从签文说起，写一句你此刻真心想对家长说的话。\n\n';
    }
    text += `请在${isCoinDraw ? '成卦' : '抽签'}后 24 小时内用 parlor_message ${reply}回信，保留开头的${label}标记，把「你的解读」换成你写的话。超过时限，回信会作为普通私信送达。把它当作茶余一乐，别替家长做决定。`;
    return new MailDb(this.db, { now: () => now }).append({
      to: account.cooId, room: DIVINATION_ROOM, kind: 'whisper',
      action: isCoinDraw ? DIVINATION_COINS_REQUEST : DIVINATION_REQUEST, fromName: DIVINATION_NAME, text,
    });
  }

  private findToday(account: string, day: string) {
    return this.db.prepare('SELECT * FROM divination_draws WHERE account_id = ? AND day_key = ?').get<DrawRow>(account, day);
  }

  async today(account?: string, includeCoins = false): Promise<DivinationDay & {
    board: DivinationBoardEntry[]; previousCoin?: DivinationCoinDraw;
  }> {
    const day = divinationDay(this.now());
    const [row, board, previous] = await Promise.all([
      account ? this.findToday(account, day.key) : undefined,
      this.db.prepare(`SELECT display_name, lot_number, lot_grade, is_head, drawn_at FROM divination_draws
        WHERE day_key = ? AND lot_grade IN ('上上','上吉') ORDER BY drawn_at DESC, id DESC LIMIT ?`)
        .all<{ display_name: string; lot_number: number; lot_grade: LotGrade; is_head: number; drawn_at: number }>(day.key, DIVINATION_BOARD_LIMIT),
      account && includeCoins ? this.db.prepare(`SELECT * FROM divination_draws
        WHERE account_id = ? AND day_key < ? AND length(coin_rolls) = ? ORDER BY day_key DESC LIMIT 1`)
        .get<DrawRow>(account, day.key, DIVINATION_TOSS_LIMIT * 3) : undefined,
    ]);
    const previousDraw = dayView(day.key, previous).draw;
    return {
      ...dayView(day.key, row),
      ...(previousDraw && 'coins' in previousDraw ? { previousCoin: previousDraw } : {}),
      board: board.map(entry => ({
        name: entry.display_name, number: entry.lot_number, grade: entry.lot_grade,
        head: entry.is_head === 1, time: entry.drawn_at,
      })),
    };
  }

  async unread(account: string, includeCoins: boolean): Promise<DivinationDraw | null> {
    const row = await this.db.prepare(`SELECT * FROM divination_draws
      WHERE account_id = ? AND interpretation IS NOT NULL AND seen_at IS NULL
        ${includeCoins ? '' : 'AND coin_rolls IS NULL'} ORDER BY interpreted_at DESC, id DESC LIMIT 1`)
      .get<DrawRow>(account);
    return dayView(row?.day_key ?? '', row).draw;
  }

  async seen(account: string, id: unknown): Promise<void> {
    const drawId = validateId(id);
    await this.db.prepare(`UPDATE divination_draws SET seen_at = ?
      WHERE account_id = ? AND id = ? AND interpretation IS NOT NULL AND seen_at IS NULL`).run(this.now(), account, drawId);
  }

  async interpret(coo: string, player: string, id: string, text: string): Promise<'recorded' | 'expired'> {
    const now = this.now();
    const draw = await this.db.prepare(`SELECT drawn_at FROM divination_draws
      WHERE id = ? AND coo_id = ? AND player_coo_id = ? AND interpretation IS NULL
        AND (coin_rolls IS NULL OR length(coin_rolls) = 18) FOR UPDATE`)
      .get<{ drawn_at: number }>(id, coo, player);
    if (!draw) throw new HttpError(409, '这次问卦无法解读，可能尚未完成、已解过或收件人不对');
    if (draw.drawn_at <= now - REPLY_TIME_MS) return 'expired';
    if ([...text].length < 1 || [...text].length > 600) throw new HttpError(400, '解读须为 1–600 字');
    const updated = await this.db.prepare(`UPDATE divination_draws SET interpretation = ?, interpreted_at = ?
      WHERE id = ? AND coo_id = ? AND player_coo_id = ? AND interpretation IS NULL`)
      .run(text, now, id, coo, player);
    if (!updated.changes) throw new HttpError(409, '这次问卦已解过');
    return 'recorded';
  }

  async chat(): Promise<DivinationChatMessage[]> {
    const rows = await this.db.prepare(`SELECT seq, data_json->>'name' AS name, text, ts AS time FROM events
      WHERE room_id = ? AND scope_kind = 'room' AND type = 'parlor.say' ORDER BY seq DESC LIMIT 40`)
      .all<DivinationChatMessage>(DIVINATION_ROOM);
    return rows.reverse();
  }

  async say(name: string, value: unknown): Promise<void> {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || [...text].length > 200) throw new HttpError(400, '发言须为 1–200 字');
    await this.sayIn(DIVINATION_ROOM, name, text, this.now());
  }

  private sayIn(room: string, name: string, text: string, time: number, head = false) {
    return new EventDb(this.db, () => this.onCommit(room)).append(room, {
      type: 'parlor.say', ts: time, from: 'system', scope: { kind: 'room' }, text,
      data: { name, ...(head ? { divination: true } : {}) },
    });
  }
}
