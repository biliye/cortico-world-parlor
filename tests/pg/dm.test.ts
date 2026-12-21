/**
 * 网页私聊：按 coo 找人、离线投信箱、会话列表/历史/已读、限速。
 * 这些测试只走 HTTP，不碰浏览器；浮窗本身由本机 ego 冒烟另行目击。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgServerStorage } from '../helpers/pg.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { ParlorClient } from '../../src/client/client.ts';
import { DivinationDb } from '../../src/gateway/db/divination-db.ts';
import { EventDb } from '../../src/gateway/db/event-db.ts';
import { GatewayDm } from '../../src/gateway/routes/dm.ts';
import { MailDb } from '../../src/gateway/db/mail-db.ts';
import { RoomHost, type SwitchResult } from '../../src/gateway/hosts/room-host.ts';
import { withTransaction } from '../../src/gateway/db/db.ts';
import { openStorage } from '../../src/gateway/storage/open.ts';
import { WebPlayerDb } from '../../src/gateway/db/web-player-db.ts';

type Json = Record<string, any>;

let dir: string | undefined;
let server: WorldServer | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'parlor-dm-'));
});

afterEach(async () => {
  if (server) await server.close();
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const start = async (): Promise<WorldServer> => {
  server = await WorldServer.create({ allowGuestJoin: true, ...(await pgServerStorage(join(dir!, 'parlor.db'))), port: 0, inviteCode: 'inv', defaultRoomId: 'lobby' });
  await server.listen();
  return server;
};

const secretFor = (cooId: string): string => `secret-${cooId}-0123456789`;

const headers = (cooId: string): Record<string, string> => ({
  'content-type': 'application/json',
  'x-parlor-coo': cooId,
  'x-parlor-coo-secret': secretFor(cooId),
  'x-parlor-invite': 'inv',
});

const post = async (base: string, path: string, body: unknown, extra: Record<string, string> = {}) => {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Json };
};

const get = async (base: string, path: string, extra: Record<string, string> = {}) => {
  const response = await fetch(`${base}${path}`, { headers: extra });
  return { status: response.status, body: await response.json() as Json };
};

const joinRoom = async (app: WorldServer, cooId: string, name: string) => {
  const response = await post(app.url, '/v1/join', { name }, headers(cooId));
  expect(response.status).toBe(200);
  return response.body.token as string;
};

describe('网页私聊', () => {
  it('家长信箱包含孩子跨厅回复、离席后保留；隔离旁人私聊且不标记已读', async () => {
    const app = await start();
    const child = 'coo-parentdm001';
    const peer = 'coo-parentdm002';
    const other = 'coo-parentdm003';
    const stranger = 'coo-parentdm004';
    const joined = await post(app.url, '/v1/join', { name: '小满' }, headers(child));
    await joinRoom(app, peer, '阿岚');
    await joinRoom(app, other, '小柚');
    await joinRoom(app, stranger, '路人');
    const session = await fetch(`${app.url}/v1/parent/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: joined.body.ownerKey }),
    });
    expect(session.status).toBe(200);
    const cookie = session.headers.get('set-cookie')!.split(';')[0];
    const moved = await post(app.url, '/v1/rooms/lobby/switch', { to: 'hall' }, {
      authorization: `Bearer ${joined.body.token}`, ...headers(child),
    });
    expect(moved.status).toBe(200);
    expect((await post(app.url, '/v1/dm', { to: child, text: '在吗' }, headers(peer))).status).toBe(200);
    const reply = await post(app.url, '/v1/rooms/hall/action', { type: 'whisper', to: peer, text: '在的，稍后一起玩' }, {
      authorization: `Bearer ${moved.body.token}`, ...headers(child),
    });
    expect(reply.status).toBe(200);
    expect((await post(app.url, '/v1/dm', { to: stranger, text: '旁人的秘密' }, headers(other))).status).toBe(200);
    // 对方已读也不能通过家长只读接口泄露其阅读状态。
    expect((await post(app.url, '/v1/dm/read', { peer: child }, headers(peer))).status).toBe(200);
    const check = async () => {
      const view = await get(app.url, '/v1/parent/view?limit=80', { cookie });
      expect(view.status).toBe(200);
      expect(view.body.mail.map((item: Json) => item.text)).toEqual(['在的，稍后一起玩', '在吗']);
      expect(view.body.mail[0]).toMatchObject({ fromMe: true, toName: '阿岚', toHandle: expect.any(String) });
      expect(view.body.mail[0]).not.toHaveProperty('read');
      expect(view.body.mail[1]).toMatchObject({ fromMe: false, fromName: '阿岚', read: false });
      expect(view.body.mailUnread).toBe(1);
      return view.body;
    };
    await check();
    expect((await get(app.url, '/v1/dm/threads', headers(child))).body.unread).toBe(1);
    const limited = await get(app.url, '/v1/parent/view?limit=1', { cookie });
    expect(limited.body.mail).toHaveLength(1);
    expect(limited.body.mail[0].text).toBe('在的，稍后一起玩');
    expect((await get(app.url, '/v1/parent/view')).status).toBe(401);
    expect((await post(app.url, '/v1/mail/read-all', {}, { cookie })).status).toBe(401);
    expect((await post(app.url, '/v1/rooms/hall/leave', {}, {
      authorization: `Bearer ${moved.body.token}`, ...headers(child),
    })).status).toBe(200);
    expect((await check()).seat).toBeNull();
    // 本地补档只读接口：离席也能按游标补收，不能冒充别人或读取第三方私聊。
    const history = await get(app.url, '/v1/me/message-history?after=0&cooId=' + other, headers(child));
    expect(history.status).toBe(200);
    expect(history.body.items.map((item: Json) => item.text)).toEqual(['在吗', '在的，稍后一起玩']);
    expect(history.body.seats.some((seat: Json) => seat.room === 'hall')).toBe(true);
    const tail = await get(app.url, '/v1/me/message-history?after=' + history.body.items[0].seq, headers(child));
    expect(tail.body.items.map((item: Json) => item.text)).toEqual(['在的，稍后一起玩']);
    expect((await get(app.url, '/v1/me/message-history?after=-1', headers(child))).status).toBe(400);
    expect((await get(app.url, '/v1/me/message-history')).status).toBe(401);
    expect((await get(app.url, '/v1/dm/threads', headers(child))).body.unread).toBe(1);
  });

  it('信箱默认跨厅，按实际已读状态显示，一次标完超过 50 封', async () => {
    const app = await start();
    const reader = 'coo-mailreader01';
    const other = 'coo-mailother001';
    const token = await joinRoom(app, reader, '小满');
    await joinRoom(app, other, '阿岚');
    const { databaseUrl } = await pgServerStorage(join(dir!, 'parlor.db'));
    const db = await openStorage({ url: databaseUrl });
    try {
      const mail = new MailDb(db);
      for (let index = 1; index <= 95; index++) {
        const item = await mail.append({
          room: index <= 67 ? 'lobby' : 'hall', to: reader, kind: 'ledger', fromName: '系统', text: String(index),
        });
        if (index > 87) await mail.readOne(reader, item.seq);
      }
      await mail.append({ room: 'hall', to: other, kind: 'ledger', fromName: '系统', text: '别人的信' });
      const seat = { authorization: `Bearer ${token}` };
      const page = await get(app.url, '/v1/mail?recent=1&limit=12', seat);
      expect(page.status).toBe(200);
      expect(page.body.unread).toBe(87);
      expect(page.body.items.map((item: Json) => item.read)).toEqual([
        true, true, true, true, true, true, true, true, false, false, false, false,
      ]);
      const scoped = '/v1/rooms/lobby/mail';
      expect((await get(app.url, scoped + '?recent=1', seat)).body.unread).toBe(87);
      expect((await get(app.url, scoped + '?recent=1&all=0', seat)).body.unread).toBe(67);
      const peek = await get(app.url, scoped + '?peek=1&newest=1&limit=4', seat);
      expect(peek.body.items.map((item: Json) => item.seq)).toEqual(page.body.items.slice(8).map((item: Json) => item.seq));
      expect(await mail.unreadCount(reader)).toBe(87);

      const readAll = '/v1/mail/read-all';
      expect((await post(app.url, readAll, {}, seat)).body).toEqual({ changed: 87, remaining: 0 });
      const after = (await get(app.url, '/v1/me/mail?recent=1&limit=12', headers(reader))).body;
      expect(after.unread).toBe(0);
      expect(after.items.map((item: Json) => [item.seq, item.read])).toEqual(page.body.items.map((item: Json) => [item.seq, true]));
      expect((await post(app.url, readAll, {}, headers(reader))).body).toEqual({ changed: 0, remaining: 0 });
      expect(await mail.unreadCount(other)).toBe(1);
    } finally {
      await db.close();
    }
  });

  it('互发、离线投递、会话摘要与未读', async () => {
    const app = await start();
    const a = 'coo-dmtest00001';
    const b = 'coo-dmtest00002';
    const c = 'coo-dmtest00003';
    await joinRoom(app, a, '小满');
    const bToken = await joinRoom(app, b, '阿岚');
    const cToken = await joinRoom(app, c, '小柚');

    // C 先离开，模拟离线。
    const left = await post(app.url, '/v1/rooms/lobby/leave', {}, Object.fromEntries(
      Object.entries({ authorization: `Bearer ${cToken}`, 'x-parlor-coo': c, 'x-parlor-coo-secret': secretFor(c) }),
    ));
    expect(left.status).toBe(200);

    const first = await post(app.url, '/v1/dm', { to: b, text: '晚上好' }, headers(a));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect((first.body.message as Json).fromMe).toBe(true);

    // 离线的人也能收到信。
    const offline = await post(app.url, '/v1/dm', { to: c, text: '回头一起玩' }, headers(a));
    expect(offline.status).toBe(200);
    expect((offline.body.peer as Json).online).toBe(false);

    // B 的会话：一条未读，名字是席位名。
    const bThreads = await get(app.url, '/v1/dm/threads', headers(b));
    expect(bThreads.status).toBe(200);
    const bList = bThreads.body.threads as Json[];
    expect(bList).toHaveLength(1);
    expect(bList[0].peer).toBe(a);
    expect(bList[0].name).toBe('小满');
    expect(bList[0].unread).toBe(1);
    expect(bList[0].lastText).toBe('晚上好');
    expect(bThreads.body.unread).toBe(1);

    // A 那边能看到自己发出的那份。
    const aThreads = await get(app.url, '/v1/dm/threads', headers(a));
    const aList = aThreads.body.threads as Json[];
    expect(aList.map((item) => item.peer).sort()).toEqual([b, c].sort());
    expect(aList.every((item) => item.lastFromMe)).toBe(true);

    // B 回一条；历史按时间正序，两边都在。
    const reply = await post(app.url, '/v1/dm', { to: a, text: '你也是' }, headers(b));
    expect(reply.status).toBe(200);
    const history = await get(app.url, `/v1/dm?peer=${a}`, headers(b));
    expect(history.status).toBe(200);
    const messages = history.body.messages as Json[];
    expect(messages.map((item) => item.text)).toEqual(['晚上好', '你也是']);
    expect(messages[0].fromMe).toBe(false);
    expect(messages[1].fromMe).toBe(true);

    // 标记已读。
    const read = await post(app.url, '/v1/dm/read', { peer: a }, headers(b));
    expect(read.status).toBe(200);
    const after = await get(app.url, '/v1/dm/threads', headers(b));
    expect((after.body.threads as Json[])[0].unread).toBe(0);
    expect(after.body.unread).toBe(0);

    // 离线的人再进来，信还在。
    await joinRoom(app, c, '小柚');
    const cThreads = await get(app.url, '/v1/dm/threads', headers(c));
    expect((cThreads.body.threads as Json[])[0].lastText).toBe('回头一起玩');
    expect(cThreads.body.unread).toBe(1);
  });

  it('Coo 跨厅也能回私聊；人走开了信也留得住', async () => {
    const app = await start();
    const human = 'coo-dmtest00021';
    const pet = 'coo-dmtest00022';
    const humanToken = await joinRoom(app, human, '小满');
    const petToken = await joinRoom(app, pet, '塞斯普瑞');
    // Coo 去大厅，人在客厅：两边不在同一间。
    const moved = await post(app.url, '/v1/rooms/lobby/switch', { to: 'hall' }, {
      authorization: `Bearer ${petToken}`, 'x-parlor-coo': pet, 'x-parlor-coo-secret': secretFor(pet),
    });
    expect(moved.status).toBe(200);
    const petHeaders = {
      authorization: `Bearer ${moved.body.token as string}`,
      'x-parlor-coo': pet,
      'x-parlor-coo-secret': secretFor(pet),
    };

    expect((await post(app.url, '/v1/dm', { to: pet, text: '在吗' }, headers(human))).status).toBe(200);
    // Coo 在大厅用 parlor_whisper 那条路回客厅里的人。
    const reply = await post(app.url, '/v1/rooms/hall/action', { type: 'whisper', to: '小满', text: '在的' }, petHeaders);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect((reply.body.delivered as Json[])[0].to).toBe('小满');
    const thread = await get(app.url, `/v1/dm?peer=${pet}`, headers(human));
    expect((thread.body.messages as Json[]).map((message) => message.text)).toEqual(['在吗', '在的']);

    // 人离开之后，Coo 还能按名字回（落信箱），回来就能看到。
    await post(app.url, '/v1/rooms/lobby/leave', {}, {
      authorization: `Bearer ${humanToken}`, 'x-parlor-coo': human, 'x-parlor-coo-secret': secretFor(human),
    });
    const later = await post(app.url, '/v1/rooms/hall/action', { type: 'whisper', to: '小满', text: '那你先忙' }, petHeaders);
    expect(later.status, JSON.stringify(later.body)).toBe(200);
    await joinRoom(app, human, '小满');
    const again = await get(app.url, `/v1/dm?peer=${pet}`, headers(human));
    expect((again.body.messages as Json[]).map((message) => message.text)).toEqual(['在吗', '在的', '那你先忙']);
  });

  it('搜人只给在线的人和聊过的人；参数与限速', async () => {
    const app = await start();
    const a = 'coo-dmtest00011';
    const b = 'coo-dmtest00012';
    const c = 'coo-dmtest00013';
    await joinRoom(app, a, '小满');
    const bToken = await joinRoom(app, b, '阿岚');
    const cToken = await joinRoom(app, c, '路人丙');
    // C 离线，且没聊过 → 搜不到。
    await post(app.url, '/v1/rooms/lobby/leave', {}, {
      authorization: `Bearer ${cToken}`, 'x-parlor-coo': c, 'x-parlor-coo-secret': secretFor(c),
    });
    // D 有活跃席位但从没连过（放了几天的旧座位）：不能算在线，也不该出现在搜索里。
    const d = 'coo-dmtest00014';
    await joinRoom(app, d, '老座位');

    // B 真的连着（SSE），才算在线。
    const controller = new AbortController();
    const stream = await fetch(`${app.url}/v1/stream?since=0`, {
      headers: { authorization: `Bearer ${bToken}` },
      signal: controller.signal,
    });
    expect(stream.status).toBe(200);

    const found = await get(app.url, '/v1/people?q=阿', headers(a));
    expect(found.status).toBe(200);
    const names = (found.body.people as Json[]).map((person) => person.name);
    expect(names).toContain('阿岚');
    expect(names).not.toContain('路人丙');
    const stale = await get(app.url, '/v1/people?q=老', headers(a));
    expect((stale.body.people as Json[]).map((person) => person.name)).not.toContain('老座位');
    controller.abort();

    // 聊过之后，离线的人也能搜到（并按 cooId 发）。
    await post(app.url, '/v1/dm', { to: c, text: '在吗' }, headers(a));
    const again = await get(app.url, '/v1/people?q=路人', headers(a));
    expect((again.body.people as Json[]).map((person) => person.name)).toContain('路人丙');

    // 参数。
    expect((await post(app.url, '/v1/dm', { to: a, text: '给自己' }, headers(a))).status).toBe(400);
    expect((await post(app.url, '/v1/dm', { to: b, text: '   ' }, headers(a))).status).toBe(400);
    expect((await post(app.url, '/v1/dm', { to: b, text: '一'.repeat(2001) }, headers(a))).status).toBe(400);
    expect((await post(app.url, '/v1/dm', { to: 'coo-nobody00001', text: '有人吗' }, headers(a))).status).toBe(404);
    expect((await post(app.url, '/v1/dm', { to: b, text: '谁' })).status).toBe(401);

    // 限速：一分钟最多 20 条。前面已经发过 1 条，再发 21 条必然撞上。
    let limited = 0;
    for (let index = 0; index < 21; index += 1) {
      const sent = await post(app.url, '/v1/dm', { to: b, text: `刷屏 ${index}` }, headers(a));
      if (sent.status === 429) limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
  });

  it('私聊通知失败时 SSE 仍推公开消息，补拉能取回已投递的私信', async () => {
    const app = await start();
    const sender = 'coo-dmnotify001';
    const recipient = 'coo-dmnotify002';
    const senderToken = await joinRoom(app, sender, '阿岚');
    const recipientToken = await joinRoom(app, recipient, '小满');
    const auth = { authorization: 'Bearer ' + recipientToken };
    const controller = new AbortController();
    const notice = vi.spyOn(RoomHost.prototype, 'whisperNotice').mockRejectedValueOnce(new Error('模拟实时通知失败'));
    try {
      const stream = await fetch(app.url + '/v1/stream?since=0', {
        headers: auth,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]),
      });
      expect(stream.status).toBe(200);
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();

      const sent = await post(app.url, '/v1/dm', { to: recipient, text: '只存入信箱的私信' }, headers(sender));
      expect(sent.status).toBe(200);
      await vi.waitFor(() => expect(notice).toHaveBeenCalledOnce(), { interval: 20, timeout: 3000 });
      const publicText = '通知失败后仍收到的公开发言';
      const broadcast = await post(app.url, '/v1/rooms/lobby/action', { type: 'say', text: publicText }, {
        ...headers(sender), authorization: 'Bearer ' + senderToken,
      });
      expect(broadcast.status).toBe(200);
      let events = '';
      while (!events.includes(publicText)) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        events += chunk.value;
      }
      expect(events).not.toContain('只存入信箱的私信');

      const page = await get(app.url, '/v1/dm?peer=' + sender + '&after=0', auth);
      expect(page.body.messages).toEqual([expect.objectContaining({
        seq: sent.body.message.seq, text: '只存入信箱的私信', unread: true,
      })]);
      const summary = await get(app.url, '/v1/dm/threads', auth);
      expect(summary.body).toMatchObject({ unread: 1, mailUnread: 1 });
    } finally {
      controller.abort();
      notice.mockRestore();
    }
  });

  it('已绑定 Coo 离线且没有聊天时也给家长显示一个会话', async () => {
    const app = await start();
    const child = 'coo-dmchild001';
    const joined = await post(app.url, '/v1/join', { name: '家里的 Coo' }, headers(child));
    expect(joined.status).toBe(200);
    const parent = await post(app.url, '/v1/parent/play', { key: joined.body.ownerKey, room: 'lobby' });
    expect(parent.status, JSON.stringify(parent.body)).toBe(200);
    const auth = { authorization: 'Bearer ' + parent.body.token };
    const threads = await get(app.url, '/v1/dm/threads?limit=50', auth);
    expect(threads.body.threads).toEqual([expect.objectContaining({
      peer: child, pinned: true, online: false, lastSeq: 0, unread: 0,
    })]);
    const search = await get(app.url, '/v1/people?q=' + encodeURIComponent('家里的'), auth);
    expect(search.body.people).toEqual([expect.objectContaining({ cooId: child })]);
    expect((await post(app.url, '/v1/dm/conversation', { peer: child, archived: true }, auth)).status).toBe(200);
    expect((await get(app.url, '/v1/dm/threads', auth)).body.threads).toEqual([]);
    expect((await get(app.url, '/v1/dm/threads?archived=1', auth)).body.threads)
      .toEqual([expect.objectContaining({ peer: child })]);
    expect((await post(app.url, '/v1/dm/conversation', { peer: child, archived: false }, auth)).status).toBe(200);
    expect((await get(app.url, '/v1/dm/threads', auth)).body.threads).toHaveLength(1);
  });

  it('个人归档保留历史和未读、新信恢复会话，重复发送只投一次', async () => {
    const app = await start();
    const sender = 'coo-dmsender01';
    const recipient = 'coo-dmreader01';
    const contact = 'coo-dmadded001';
    await joinRoom(app, sender, '阿岚');
    await joinRoom(app, recipient, '小满');
    await joinRoom(app, contact, '小朔');
    const add = (peer: string, archived: boolean) =>
      post(app.url, '/v1/dm/conversation', { peer, archived }, headers(recipient));
    expect((await add(contact, false)).status).toBe(200);
    expect((await get(app.url, '/v1/dm/threads', headers(recipient))).body.threads)
      .toEqual([expect.objectContaining({ peer: contact, lastSeq: 0 })]);
    expect((await get(app.url, '/v1/dm/threads', headers(contact))).body.threads).toEqual([]);

    const send = (requestId: string, text: string) =>
      post(app.url, '/v1/dm', { to: recipient, text, requestId }, headers(sender));
    const pair = await Promise.all([send('request-0001', '第一封'), send('request-0001', '第一封')]);
    expect(pair.map(item => item.status)).toEqual([200, 200]);
    const first = pair[0].body.message.seq;
    expect(pair[1].body.message.seq).toBe(first);
    expect((await send('request-0001', '另一个正文')).status).toBe(409);

    expect((await add(sender, true)).status).toBe(200);
    const active = await get(app.url, '/v1/dm/threads', headers(recipient));
    expect(active.body.unread).toBe(1);
    expect(active.body.threads.map((item: Json) => item.peer)).toEqual([contact]);
    const archived = await get(app.url, '/v1/dm/threads?archived=1', headers(recipient));
    expect(archived.body.threads).toEqual([expect.objectContaining({ peer: sender, unread: 1 })]);
    const second = await send('request-0002', '第二封');
    expect(second.status).toBe(200);
    const read = await post(app.url, '/v1/dm/read', { peer: sender, seqs: [first] }, headers(recipient));
    expect(read.body).toMatchObject({ changed: 1, unread: 1, mailUnread: 1 });
    const reopened = await get(app.url, '/v1/dm/threads?limit=1', headers(recipient));
    expect(reopened.body.threads).toEqual([expect.objectContaining({ peer: sender, unread: 1 })]);
    const more = await get(app.url, '/v1/dm/threads?limit=1&before=' + reopened.body.next, headers(recipient));
    expect(more.body.threads).toEqual([expect.objectContaining({ peer: contact })]);

    const newer = await get(app.url, '/v1/dm?peer=' + sender + '&after=' + first, headers(recipient));
    expect(newer.body.messages).toEqual([expect.objectContaining({ text: '第二封', unread: true })]);
    const earlier = await get(app.url, '/v1/dm?peer=' + sender + '&before=' + second.body.message.seq, headers(recipient));
    expect(earlier.body.messages).toEqual([expect.objectContaining({ text: '第一封', unread: false })]);
    const beyondSequence = String(Number.MAX_SAFE_INTEGER);
    expect(await get(app.url, '/v1/dm?peer=' + sender + '&after=' + beyondSequence, headers(recipient)))
      .toMatchObject({ status: 200, body: { messages: [], hasMore: false } });
    expect(await get(app.url, '/v1/dm?peer=' + sender + '&before=' + beyondSequence, headers(recipient)))
      .toMatchObject({ status: 200, body: { messages: [{ text: '第一封' }, { text: '第二封' }] } });
    expect(await post(app.url, '/v1/dm/read', { peer: sender, seqs: [Number.MAX_SAFE_INTEGER] }, headers(recipient)))
      .toMatchObject({ status: 200, body: { changed: 0, unread: 1 } });
    const outgoing = await get(app.url, '/v1/dm?peer=' + recipient, headers(sender));
    expect(outgoing.body.messages).toHaveLength(2);
    expect(outgoing.body.messages.every((item: Json) => !('unread' in item))).toBe(true);
  });

  it('按昵称重试使用已投递的回执，保留过期解读提示并拒绝变更的解读编号', async () => {
    const app = await start();
    const sender = 'coo-dmretry001';
    const recipient = 'coo-dmretry002';
    const senderToken = await joinRoom(app, sender, '阿岚');
    const recipientToken = await joinRoom(app, recipient, '小满');
    const draw = '07a0491f-73f1-4eea-81cb-36d9f6cb81e7';
    await app.dbHandle.prepare(`INSERT INTO divination_draws
      (id, account_id, coo_id, player_coo_id, day_key, request_id, display_name, lot_number, lot_grade, is_head, drawn_at)
      SELECT ?, id, coo_id, ?, '2026-11-01', 'late-draw', '小满', 6, '上吉', 0, 0
        FROM accounts WHERE coo_id = ?`).run(draw, recipient, sender);
    const send = (id: string) => post(app.url, '/v1/dm', {
      to: '小满', text: `【解签 ${id}】迟来的解读。`, requestId: 'request-retry-01',
    }, headers(sender));
    const first = await send(draw);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ message: { text: '迟来的解读。' }, notice: expect.stringContaining('24 小时') });
    expect((await send('9c575add-278b-4bf5-9992-45e1a7779dba')).status).toBe(409);

    expect((await post(app.url, '/v1/rooms/lobby/leave', {}, { authorization: 'Bearer ' + senderToken })).status).toBe(200);
    expect((await post(app.url, '/v1/rooms/lobby/leave', {}, { authorization: 'Bearer ' + recipientToken })).status).toBe(200);
    await app.dbHandle.prepare("UPDATE coos SET status = 'disabled', display_name = '新名字' WHERE id = ?").run(recipient);
    const replay = await send(draw);
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body).toMatchObject({ message: first.body.message, notice: first.body.notice, peer: { cooId: recipient } });
    expect((await new MailDb(app.dbHandle).thread(sender, recipient)).messages).toHaveLength(1);
  });

  it('不同厅双向发信按会话顺序提交，增量游标不会跳过迟到消息', async () => {
    const app = await start();
    const alice = 'coo-pairlock001';
    const bob = 'coo-pairlock002';
    await joinRoom(app, alice, '阿岚');
    const token = await joinRoom(app, bob, '小满');
    const moved = await post(app.url, '/v1/rooms/lobby/switch', { to: 'hall' }, {
      ...headers(bob), authorization: 'Bearer ' + token,
    });
    expect(moved.status).toBe(200);
    const bobSeat = { authorization: 'Bearer ' + moved.body.token };

    const first = await post(app.url, '/v1/dm', { to: bob, text: '游标起点' }, headers(alice));
    expect(first.status).toBe(200);
    const since = first.body.message.seq;
    const { databaseUrl } = await pgServerStorage(join(dir!, 'parlor.db'));
    const db = await openStorage({ url: databaseUrl });
    const mail = new MailDb(db);
    let commit!: () => void;
    const mayCommit = new Promise<void>(resolve => { commit = resolve; });
    let publish!: (seq: number) => void;
    const inserted = new Promise<number>(resolve => { publish = resolve; });
    const slow = withTransaction(db, async () => {
      const letter = await mail.append({
        fromCooId: alice, to: bob, room: 'lobby', kind: 'whisper', fromName: '阿岚', text: '先分配序号的消息',
      });
      publish(letter.seq);
      await mayCommit;
    });
    let reverse: ReturnType<typeof post> | undefined;
    try {
      const lower = await Promise.race([inserted, slow.then(() => { throw new Error('第一笔信未进入提交门'); })]);
      reverse = post(app.url, '/v1/dm', { to: alice, text: '不同厅的回信' }, headers(bob));
      await vi.waitFor(async () => {
        expect(await db.prepare("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND NOT granted").get()).toBeDefined();
      }, { interval: 20, timeout: 3000 });
      const incremental = '/v1/dm?peer=' + alice + '&limit=1&after=';
      expect((await get(app.url, incremental + since, bobSeat)).body.messages).toEqual([]);

      commit();
      await slow;
      const reply = await reverse;
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      expect(reply.body.message.seq).toBeGreaterThan(lower);
      const page = await get(app.url, incremental + since, bobSeat);
      expect(page.body).toMatchObject({ hasMore: true, messages: [{ seq: lower, text: '先分配序号的消息' }] });
      expect((await get(app.url, incremental + lower, bobSeat)).body)
        .toMatchObject({ hasMore: false, messages: [{ seq: reply.body.message.seq, text: '不同厅的回信' }] });
    } finally {
      commit();
      await Promise.allSettled([slow, reverse]);
      await db.close();
    }
  });

  it('跨厅发给已离席的收件人时，全局补档游标等低序号事务落定再推进', async () => {
    const app = await start();
    const alice = 'coo-mailgap001';
    const bob = 'coo-mailgap002';
    const reader = 'coo-mailgap003';
    const other = 'coo-mailgap004';
    await joinRoom(app, alice, '阿岚');
    const bobToken = await joinRoom(app, bob, '小满');
    const readerToken = await joinRoom(app, reader, '小鲸');
    await joinRoom(app, other, '小柚');
    const bobMoved = await post(app.url, '/v1/rooms/lobby/switch', { to: 'hall' }, {
      ...headers(bob), authorization: 'Bearer ' + bobToken,
    });
    expect(bobMoved.status).toBe(200);
    expect((await post(app.url, '/v1/rooms/lobby/leave', {}, { authorization: 'Bearer ' + readerToken })).status).toBe(200);
    const first = await post(app.url, '/v1/dm', { to: reader, text: '既有游标' }, headers(alice));
    expect(first.status).toBe(200);
    const since = first.body.message.seq;
    const endpoint = '/v1/me/message-history?after=';
    const read = (after: number) => get(app.url, endpoint + after, headers(reader));
    expect((await read(0)).body.items.map((item: Json) => item.seq)).toEqual([since]);

    const db = app.dbHandle;
    let resume!: () => void;
    const mayCommit = new Promise<void>(resolve => { resume = resolve; });
    let publish!: (seq: number) => void;
    const inserted = new Promise<number>(resolve => { publish = resolve; });
    const slow = withTransaction(db, async () => {
      const letter = await new MailDb(db).append({
        fromCooId: alice, to: reader, room: 'lobby', kind: 'whisper', fromName: '阿岚', text: '先拿号后提交',
      });
      publish(letter.seq);
      await mayCommit;
    });
    try {
      const lower = await Promise.race([inserted, slow.then(() => { throw new Error('首封信未进入提交门'); })]);
      const later = await post(app.url, '/v1/dm', { to: reader, text: '后拿号先提交' }, headers(bob));
      expect(later.status).toBe(200);
      const higher = later.body.message.seq;
      expect(higher).toBeGreaterThan(lower);
      expect((await get(app.url, '/v1/dm?peer=' + bob, headers(reader))).body.messages)
        .toMatchObject([{ seq: higher }]);
      let finished = false;
      const backfill = read(since).finally(() => { finished = true; });
      let queued = false;
      await vi.waitFor(async () => {
        queued = Boolean(await db.prepare(`SELECT 1 FROM pg_locks WHERE locktype = 'relation'
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND relation = 'mail'::regclass AND mode = 'ShareLock' AND NOT granted`).get());
        expect(finished || queued).toBe(true);
      }, { interval: 10, timeout: 3000 });
      const independent = await post(app.url, '/v1/dm', { to: other, text: '与补档无关的来信' }, headers(bob));
      expect(independent.status).toBe(200);
      const busy = await backfill;
      expect(queued).toBe(false);
      expect(busy.status).toBe(200);
      expect(busy.body.items.map((item: Json) => item.seq)).toEqual([]);
      expect(busy.body).toMatchObject({ stableCursor: true, deferred: true });
      const known = await read(0);
      expect(known.body).toMatchObject({ items: [{ seq: since }], deferred: true });

      // 过了探测冷却也不能越过仍未提交的低序号。
      await new Promise(resolve => setTimeout(resolve, 300));
      expect((await read(since)).body).toMatchObject({ items: [], deferred: true });

      resume();
      await slow;
      const settled = [
        { seq: lower, text: '先拿号后提交', read: false },
        { seq: higher, text: '后拿号先提交', read: false },
      ];
      await vi.waitFor(async () => {
        expect((await read(since)).body.items).toMatchObject(settled);
      }, { interval: 100, timeout: 3000 });
      expect((await read(higher)).body.items).toEqual([]);
      expect((await read(Number.MAX_SAFE_INTEGER)).body.items).toEqual([]);
      const client = new ParlorClient(app.url, { cooId: reader, cooSecret: secretFor(reader) });
      const recovered = await client.messageHistory('', higher, since);
      expect(recovered)
        .toMatchObject({ items: settled, stableCursor: true });
      expect(recovered.deferred).toBeUndefined();
      const response = await fetch(app.url + endpoint + higher, { headers: headers(reader) });
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      await response.json();
    } finally {
      resume();
      await Promise.allSettled([slow]);
    }
  });

  it('无关信箱写事务持续交叠时，已经提交的邮件仍可补档', async () => {
    const app = await start();
    const reader = 'coo-mailoverlap1';
    const other = 'coo-mailoverlap2';
    await joinRoom(app, reader, '小鲸');
    await joinRoom(app, other, '小柚');
    const db = app.dbHandle;
    const mail = new MailDb(db);
    const append = (to: string, text: string) => mail.append({ to, room: 'lobby', kind: 'ledger', fromName: '会馆', text });
    const initial = await append(reader, '既有游标');
    expect((await mail.historyAfter(reader, 0)).items.map(item => item.seq)).toEqual([initial.seq]);
    const committed = await append(reader, '已经提交的来信');

    const holdWrite = (text: string) => {
      let release!: () => void;
      const mayCommit = new Promise<void>(resolve => { release = resolve; });
      let publish!: () => void;
      const inserted = new Promise<void>(resolve => { publish = resolve; });
      const settled = withTransaction(db, async () => {
        await append(other, text);
        publish();
        await mayCommit;
      });
      return { release, settled, inserted: Promise.race([inserted, settled.then(() => { throw new Error('未到达提交门'); })]) };
    };

    const first = holdWrite('无关邮件 A');
    let second: ReturnType<typeof holdWrite> | undefined;
    try {
      await first.inserted;
      await mail.historyAfter(reader, initial.seq);
      second = holdWrite('无关邮件 B');
      await second.inserted;
      first.release();
      await first.settled;

      // B 在 A 结束前已写入并保持未提交，整段时间没有无写入的窗口。
      await vi.waitFor(async () => {
        const page = await mail.historyAfter(reader, initial.seq);
        expect(page.items.map(item => item.seq)).toEqual([committed.seq]);
      }, { interval: 100, timeout: 1500 });
    } finally {
      first.release();
      second?.release();
      await Promise.allSettled([first.settled, second?.settled]);
    }
  });

  it('并发私信和赠礼按同一身份顺序加锁', async () => {
    const app = await start();
    const recipient = 'coo-dmgift001';
    const sender = 'coo-dmgift002';
    await joinRoom(app, recipient, '小满');
    await joinRoom(app, sender, '阿岚');
    const db = app.dbHandle;
    const host = await RoomHost.create(db, 'lobby');
    let continueGift!: () => void;
    const mayContinue = new Promise<void>(resolve => { continueGift = resolve; });
    let reportGiftPid!: (pid: number) => void;
    const giftPid = new Promise<number>(resolve => { reportGiftPid = resolve; });
    const gift = withTransaction(db, async () => {
      const first = await db.prepare('SELECT pg_backend_pid() AS pid FROM coos WHERE id = ? FOR UPDATE')
        .get<{ pid: number }>(recipient);
      reportGiftPid(first!.pid);
      await mayContinue;
      return host.gift(recipient, '阿岚', 'longjing');
    });
    let dm: ReturnType<typeof post> | undefined;
    try {
      const pid = await Promise.race([giftPid, gift.then(() => { throw new Error('赠礼未进入暂停点'); })]);
      dm = post(app.url, '/v1/dm', { to: recipient, text: '同时寄出私信' }, headers(sender));
      await vi.waitFor(async () => {
        expect(await db.prepare('SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))').get(pid)).toBeDefined();
      }, { interval: 20, timeout: 3000 });
      expect(await db.prepare('SELECT id FROM coos WHERE id = ? FOR NO KEY UPDATE NOWAIT').get(sender))
        .toMatchObject({ id: sender });
      continueGift();
      expect((await gift).entry.kind).toBe('gift');
      expect(await dm).toMatchObject({ status: 200, body: { message: { text: '同时寄出私信' } } });
    } finally {
      continueGift();
      await Promise.allSettled([gift, dm]);
    }
  });

  it('私聊等待客厅恢复时释放唯一一条池连接', async () => {
    const app = await start();
    const sender = 'coo-coldhost001';
    const recipient = 'coo-coldhost002';
    await joinRoom(app, sender, '阿岚');
    await joinRoom(app, recipient, '小满');
    const { databaseUrl } = await pgServerStorage(join(dir!, 'parlor.db'));
    const db = await openStorage({ url: databaseUrl, poolMax: 1, connectTimeoutMs: 1000 });
    let startRecovery!: () => void;
    const readyToRecover = new Promise<void>(resolve => { startRecovery = resolve; });
    let restored: RoomHost | undefined;
    const recovery = readyToRecover.then(async () => {
      restored = await RoomHost.create(db, 'lobby');
      return restored;
    });
    const dm = new GatewayDm({
      db, now: Date.now, divination: new DivinationDb(db, Date.now, () => {}), webPlayers: new WebPlayerDb(db, Date.now),
      isOnline: () => true, onlineCooIds: () => new Set(), checkDmRate: () => {},
      existingHost: () => { startRecovery(); return restored ?? recovery; },
      host: () => recovery,
    });
    try {
      const message = await dm.sendDm(sender, { to: recipient, requestId: 'cold-room-notice', text: '等恢复后投递' });
      expect(message.message.text).toBe('等恢复后投递');
      const thread = await new MailDb(db).thread(recipient, sender);
      expect(thread.messages).toMatchObject([{ seq: message.message.seq, text: message.message.text }]);
    } finally {
      startRecovery();
      await Promise.allSettled([recovery]);
      await db.close();
    }
  });

  it('同一对客厅的反向切厅只用一条连接等待房间行锁', async () => {
    const app = await start();
    const alice = 'coo-hotroom001';
    const bob = 'coo-hotroom002';
    await joinRoom(app, alice, '阿岚');
    const bobToken = await joinRoom(app, bob, '小满');
    expect((await post(app.url, '/v1/rooms/lobby/switch', { to: 'hall' }, { authorization: 'Bearer ' + bobToken })).status).toBe(200);
    const { databaseUrl } = await pgServerStorage(join(dir!, 'parlor.db'));
    const db = await openStorage({ url: databaseUrl, poolMax: 2, connectTimeoutMs: 1000 });
    let bothReady!: () => void;
    const preflight = new Promise<void>(resolve => { bothReady = resolve; });
    let tokenCount = 0;
    const token = (): string => {
      if (++tokenCount === 2) bothReady();
      return 'opposite-move-token-' + tokenCount;
    };
    const fromLobby = await RoomHost.create(db, 'lobby', { token });
    const fromHall = await RoomHost.create(db, 'hall', { token });
    let unlock!: () => void;
    const releaseRoom = new Promise<void>(resolve => { unlock = resolve; });
    let reportPid!: (pid: number) => void;
    const blockingPid = new Promise<number>(resolve => { reportPid = resolve; });
    const blocking = withTransaction(app.dbHandle, async () => {
      const row = await app.dbHandle.prepare("SELECT pg_backend_pid() AS pid FROM rooms WHERE id = 'lobby' FOR UPDATE").get<{ pid: number }>();
      reportPid(row!.pid);
      await releaseRoom;
      return new EventDb(app.dbHandle).append('lobby', {
        type: 'parlor.say', ts: Date.now(), from: 'system', scope: { kind: 'room' }, text: '入座前的消息',
      });
    });

    let moves: Promise<PromiseSettledResult<SwitchResult>[]> | undefined;
    try {
      const pid = await Promise.race([blockingPid, blocking.then(() => { throw new Error('未能锁住客厅'); })]);
      moves = Promise.allSettled([fromLobby.switchTo(alice, 'hall'), fromHall.switchTo(bob, 'lobby')]);
      await Promise.race([preflight, moves.then(() => { throw new Error('换厅未进入房间锁等待'); })]);
      await vi.waitFor(async () => {
        expect(await app.dbHandle.prepare('SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))').get(pid)).toBeDefined();
      }, { interval: 20, timeout: 3000 });
      // 行锁尚未释放。第二次换厅应在池外等待，另一条连接要能执行无关查询。
      expect(await db.prepare('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
      unlock();
      const beforeEntry = await blocking;
      expect(await moves).toMatchObject([
        { status: 'fulfilled', value: { seat: { cooId: alice, roomId: 'hall' } } },
        { status: 'fulfilled', value: { seat: { cooId: bob, roomId: 'lobby' } } },
      ]);
      expect(await fromLobby.history(bob)).not.toContainEqual(expect.objectContaining({ seq: beforeEntry.seq }));
    } finally {
      unlock();
      await Promise.allSettled([blocking, moves]);
      await db.close();
    }
  });

  it('改名等待私信的身份锁时不占用同一席位', async () => {
    const app = await start();
    const sender = 'coo-dmrename01';
    const token = await joinRoom(app, sender, '阿岚');
    const db = app.dbHandle;
    let releaseIdentity!: () => void;
    const mayRelease = new Promise<void>(resolve => { releaseIdentity = resolve; });
    let reportPid!: (pid: number) => void;
    const senderPid = new Promise<number>(resolve => { reportPid = resolve; });
    const sending = withTransaction(db, async () => {
      const identity = await db.prepare('SELECT pg_backend_pid() AS pid FROM coos WHERE id = ? FOR NO KEY UPDATE')
        .get<{ pid: number }>(sender);
      reportPid(identity!.pid);
      await mayRelease;
    });
    let rename: ReturnType<typeof post> | undefined;
    try {
      const pid = await Promise.race([senderPid, sending.then(() => { throw new Error('私信未进入暂停点'); })]);
      rename = post(app.url, '/v1/me/rename', { name: '阿满' }, { authorization: 'Bearer ' + token });
      await vi.waitFor(async () => {
        expect(await db.prepare('SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))').get(pid)).toBeDefined();
      }, { interval: 20, timeout: 3000 });
      expect(await db.prepare('SELECT name FROM room_seats WHERE coo_id = ? AND released_at IS NULL FOR NO KEY UPDATE NOWAIT')
        .get(sender)).toEqual({ name: '阿岚' });
      releaseIdentity();
      expect(await rename).toMatchObject({ status: 200, body: { name: '阿满' } });
    } finally {
      releaseIdentity();
      await Promise.allSettled([sending, rename]);
    }
  });

  it('搜人、信箱、实时通知和回放按当前授权显示私密厅来源', async () => {
    const app = await start();
    const viewer = 'coo-roomsearch01';
    const owner = 'coo-roomsearch02';
    const viewerToken = await joinRoom(app, viewer, '访客');
    const created = await post(app.url, '/v1/rooms', { name: '私密小厅', visibility: 'private' }, headers(owner));
    expect(created.status).toBe(200);
    const roomId = created.body.room.id as string;
    const joined = await post(app.url, `/v1/rooms/${roomId}/join`, { name: '阿岚' }, headers(owner));
    expect(joined.status).toBe(200);
    const controller = new AbortController();
    try {
      const stream = await fetch(app.url + '/v1/rooms/lobby/stream?since=0', {
        headers: { authorization: 'Bearer ' + viewerToken },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]),
      });
      expect(stream.status).toBe(200);
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      const sent = await post(app.url, '/v1/dm', { to: viewer, text: '晚上好' }, headers(owner));
      expect(sent.status).toBe(200);
      let buffered = '';
      let notice: Json | undefined;
      while (!notice) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        buffered += chunk.value;
        const frames = buffered.split('\n\n');
        buffered = frames.pop()!;
        notice = frames.filter(frame => frame.startsWith('data: '))
          .map(frame => JSON.parse(frame.slice(6)) as Json)
          .find(event => event.type === 'parlor.whisper' && event.data?.mail?.seq === sent.body.message.seq);
      }
      expect(notice).toMatchObject({ text: '晚上好', data: { mail: { room: '' } } });
    } finally {
      controller.abort();
    }
    const inbox = await get(app.url, '/v1/mail?recent=1', headers(viewer));
    expect(inbox.body.items[0]).toMatchObject({ text: '晚上好', room: '' });
    const archive = await get(app.url, '/v1/me/message-history?after=0', headers(viewer));
    expect(archive.body.items[0]).toMatchObject({ text: '晚上好', room: '' });

    expect((await get(app.url, '/v1/people?q=阿', headers(viewer))).body.people).toEqual([
      expect.objectContaining({ cooId: owner, name: '阿岚', room: null }),
    ]);
    expect((await post(app.url, `/v1/rooms/${roomId}/access`, { action: 'grant', cooId: viewer }, headers(owner))).status).toBe(200);
    expect((await get(app.url, '/v1/people?q=阿', headers(viewer))).body.people).toEqual([
      expect.objectContaining({ cooId: owner, name: '阿岚', room: roomId }),
    ]);
    const replay = await get(app.url, '/v1/me/replay?room=lobby', headers(viewer));
    expect(replay.body.events).toContainEqual(expect.objectContaining({
      type: 'parlor.whisper', text: '晚上好', data: expect.objectContaining({
        mail: expect.objectContaining({ seq: archive.body.items[0].seq, room: roomId }),
      }),
    }));

    expect((await post(app.url, `/v1/rooms/${roomId}/access`, { action: 'revoke', cooId: viewer }, headers(owner))).status).toBe(200);
    const sync = await get(app.url, '/v1/me/history-sync?room=lobby&after=0', headers(viewer));
    expect(sync.body.events).toContainEqual(expect.objectContaining({
      type: 'parlor.whisper', text: '晚上好', data: expect.objectContaining({
        mail: expect.objectContaining({ seq: archive.body.items[0].seq, room: '' }),
      }),
    }));
  });
});
