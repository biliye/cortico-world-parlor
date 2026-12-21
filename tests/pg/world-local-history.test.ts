import { toolForOperation } from '../helpers/tool-operations.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { PARLOR } from '../../src/definition.ts';
import { ParlorClient } from '../../src/client/client.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { loadOrCreateIdentity, IDENTITY_FILE } from '../../src/client/identity.ts';
import { FakeHost } from '../helpers/fake-host.ts';
import { ownerKeyBinding } from '../../src/world-storage.ts';
import { pgServerStorage } from '../helpers/pg.ts';
import { LocalHistory, type HistoryMessage } from '../../src/local-history.ts';
import type { StoryArchive, StoryPage, StoryState } from '../../src/protocol/story-protocol.ts';

let world: ReturnType<typeof PARLOR.create> | undefined;
let server: WorldServer | undefined;
let dir: string;
afterEach(async () => { await world?.stop(); await server?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });
const until = async (check: () => Promise<boolean>) => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error('等待消息落盘超时');
};
const messages = async (): Promise<HistoryMessage[]> => {
  const result = await world!.webUi!().invoke!('history', 'query', [{}]) as { messages: HistoryMessage[] };
  return result.messages;
};

describe('World 本地消息档案端到端', () => {
  const setupRelay = async () => {
    dir = mkdtempSync(join(tmpdir(), 'parlor-relay-'));
    server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), inviteCode: 'inv', defaultRoomId: 'lobby' });
    await server.listen();
    const base = server.url;
    const ctx = fakeWorldContext(PARLOR, { scratchDir: dir });
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    ctx.secret = key => secrets[key] ?? '';
    ctx.storeSecret = (key, value) => { secrets[key] = value; };
    ctx.cfg.serverUrl = ctx.cfg.identityUrl = base;
    ctx.cfg.room = 'lobby'; ctx.cfg.seatName = '小满';
    expect(ctx.cfg.parentArchive).toBe(false);
    ctx.cfg.parentArchive = true;
    const identity = loadOrCreateIdentity(join(ctx.dataDir, IDENTITY_FILE));
    const child = new ParlorClient(base, identity);
    const first = await child.join('inv', { name: '小满', tier: 'off' }, 'lobby');
    secrets.PARLOR_SEAT_TOKEN = first.token;
    secrets.PARLOR_OWNER_TOKEN = first.ownerKey!;
    secrets.PARLOR_OWNER_TOKEN_ISSUER = ownerKeyBinding(base + '|' + identity.cooId, first.ownerKey!);
    const headers = { 'content-type': 'application/json' };
    const session = await fetch(base + '/v1/parent/session', { method: 'POST', headers, body: JSON.stringify({ key: first.ownerKey }) });
    const cookie = session.headers.get('set-cookie')!.split(';')[0];
    const accountId = (await session.json() as { account: { id: string } }).account.id;
    const query = (q: unknown, account = accountId, signal?: AbortSignal) => fetch(base + '/v1/parent/archive', {
      method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify({ accountId: account, query: q }), signal,
    });
    const status = async () => (await (await fetch(base + '/v1/parent/view?view=compact-v1&mail=none', { headers: { cookie } })).json() as
      { state: { archiveOnline: boolean } }).state.archiveOnline;
    return { base, ctx, identity, child, first, query, cookie, status };
  };

  it.each([
    ['lot', '解签', false],
    ['lot', '解签', true],
    ['coins', '解卦', false],
    ['coins', '解卦', true],
  ] as const)('问卦阁 %s 的%s指令仅留在本机，近期与历史文案一致（在线=%s）', async (method, label, online) => {
    const { base, ctx, child, first, query, cookie, status } = await setupRelay();
    const start = async () => {
      world = PARLOR.create(ctx);
      await world.start(new FakeHost());
      await until(async () => !(await world!.webUi!().invoke!('history', 'info', []) as { syncing: boolean }).syncing);
    };
    if (online) await start();
    else expect(await child.leaveSeat(first.seat.id)).toMatchObject({ left: true });
    let castId: string | undefined;
    for (let step = 1; step <= (method === 'coins' ? 6 : 1); step++) {
      const reply = await fetch(base + '/v1/divination/draw', {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ method, requestId: randomUUID(), step, castId }),
      });
      expect(reply.status).toBe(200);
      castId = (await reply.json() as { cast?: { id: string } }).cast?.id;
    }
    if (!online) await start();
    await until(async () => (await messages()).some(m => m.text.includes('parlor_message')));
    const recent = await fetch(base + '/v1/parent/view?view=compact-v1', { headers: { cookie } });
    const { mail } = await recent.json() as { mail: { text: string }[] };
    expect(mail[0].text).toContain('正在等' + label);
    const archived = await query({ kind: 'mail' });
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({ messages: [{ text: mail[0].text }] });
    expect(await (await query({ kind: 'mail', search: 'parlor_message' })).json()).toEqual({ messages: [], next: null });
    // 等设备重新挂上长轮询，再确认停用后网关已释放通道。
    await until(status);
    await world!.stop(); world = undefined;
    await until(async () => !await status());
  }, 25_000);

  it('家长取消查档后立即重开，旧回复失效且新查询一次成功', async () => {
    const { ctx, query, status } = await setupRelay();
    world = PARLOR.create(ctx);
    await world.start(new FakeHost());
    await until(status);
    const controller = new AbortController();
    const original = ParlorClient.prototype.replyArchive;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const replies = vi.spyOn(ParlorClient.prototype, 'replyArchive').mockImplementationOnce(async function (this: ParlorClient, ...args) {
      await blocked;
      return original.apply(this, args);
    });
    try {
      const pending = query({ kind: 'stories' }, undefined, controller.signal);
      await until(async () => replies.mock.calls.length === 1);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await until(async () => !await status());
      const next = query({ kind: 'chat', room: 'empty' });
      // 留出 500ms 模拟在途回复；额外退避 1s 会错过网关的 1200ms 等待期。
      await new Promise(resolve => setTimeout(resolve, 500));
      release();
      await expect(replies.mock.results[0].value).rejects.toMatchObject({ status: 404 });
      const response = await next;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ messages: [], next: null });
    } finally {
      release();
      replies.mockRestore();
      await until(status);
      await world.stop(); world = undefined;
      await until(async () => !await status());
    }
  }, 20_000);

  it('家长只读中转本机聊天、私聊、说书和插图，关闭后离线', async () => {
    const { base, ctx, identity, first, query, status } = await setupRelay();
    const history = new LocalHistory(ctx.dataDir, base, identity.cooId);
    for (const [index, type] of ['parlor.say','parlor.whisper','parlor.table.turn','parlor.say'].entries()) {
      history.append({ id: 'sample' + index, room: 'old', ts: 123 + index, sender: '小满', recipient: '白桃',
        direction: 'sent', text: '记录' + index, type, private: index === 3 });
    }
    history.saveStory({ id: 'old', title: '过河', speaker: '白桃', startedAt: 1, endedAt: 2, snacks: 0,
      parts: [{ seq: 1, text: '小狐狸', blocks: [{ type: 'image', imageId: 'fox' }] }] });
    history.saveImage('old','fox',Buffer.from('fox'));
    history.close();
    expect(await status()).toBe(false);
    world = PARLOR.create(ctx);
    await world.start(new FakeHost());
    await until(status);
    expect((await query({ kind: 'chat' }, 'other')).status).toBe(403);
    expect((await query({ kind: 'file' })).status).toBe(400);
    expect((await fetch(base + '/v1/me/archive/poll', { headers: { authorization: 'Bearer ' + first.token } })).status).toBe(403);
    const page = async (q: unknown) => {
      const reply = await query(q);
      expect(reply.status).toBe(200);
      expect(reply.headers.get('cache-control')).toContain('no-store');
      return reply.json();
    };
    expect(await page({ kind: 'chat', room: 'old' })).toMatchObject({ messages: [{ text: '记录0' }] });
    expect(await page({ kind: 'mail', room: 'old' })).toMatchObject({ messages: [{ text: '记录1' }] });
    expect(await page({ kind: 'activity', room: 'old' })).toMatchObject({ messages: [{ text: '记录0' }] });
    expect(await page({ kind: 'stories' })).toMatchObject({ rounds: [{ id: 'old' }] });
    expect(await page({ kind: 'story', id: 'old' })).toMatchObject({ parts: [{ text: '小狐狸' }] });
    expect(await page({ kind: 'image', id: 'old', imageId: 'fox' })).toEqual({ webp: 'Zm94' });
    expect((await query({ kind: 'image', id: 'wrong', imageId: 'fox' })).status).toBe(404);
    await world.stop(); world = undefined;
    await until(async () => !await status());
    expect((await query({ kind: 'stories' })).status).toBe(504);
  }, 25_000);

  it('信箱首次不可用时补收同厅旧席位的发言，重启后自动归入收发对话', async () => {
    dir = mkdtempSync(join(tmpdir(), 'parlor-seat-history-'));
    server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), inviteCode: 'inv', defaultRoomId: 'lobby' });
    await server.listen();
    const ctx = fakeWorldContext(PARLOR, { scratchDir: dir });
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    ctx.secret = key => secrets[key] ?? '';
    ctx.storeSecret = (key, value) => { secrets[key] = value; };
    ctx.cfg.serverUrl = ctx.cfg.identityUrl = server.url;
    ctx.cfg.room = 'lobby'; ctx.cfg.seatName = '孩子'; ctx.cfg.wakeTier = 'off';
    const child = new ParlorClient(server.url, loadOrCreateIdentity(join(ctx.dataDir, IDENTITY_FILE)));
    const first = await child.join('inv', { name: '孩子', tier: 'off' }, 'lobby');
    const text = '旧席位的发言';
    await child.action(first.token, { type: 'say', text }, 'lobby');
    const hall = await child.switchTo(first.token, 'lobby', 'hall');
    const back = await child.switchTo(hall.token, 'hall', 'lobby');
    expect(back.seat.id).not.toBe(first.seat.id);
    secrets.PARLOR_SEAT_TOKEN = back.token;
    secrets.PARLOR_OWNER_TOKEN = first.ownerKey!;
    const start = async () => {
      world = PARLOR.create(ctx);
      await world.start(new FakeHost());
      await until(async () => !(await world!.webUi!().invoke!('history', 'info', []) as { syncing: boolean }).syncing);
    };
    const mailbox = vi.spyOn(ParlorClient.prototype, 'messageHistory').mockRejectedValue(new Error('信箱暂时不可用'));
    try {
      await start();
      expect((await messages()).filter(item => item.text === text)).toHaveLength(1);
      await world!.stop();
    } finally { mailbox.mockRestore(); }
    await start();
    const invoke = world!.webUi!().invoke!;
    expect(await invoke('history', 'query', [{ conversation: true, search: text }])).toMatchObject({
      messages: [{ text, direction: 'sent' }],
    });
    expect((await messages()).filter(item => item.text === text)).toHaveLength(1);
  });

  it.each([false, true])('重连收尾只收一次纸条，散场图文离线可读（首次下载失败后退厅重试=%s）', async retryAfterLeave => {
    let now = Date.now();
    dir = mkdtempSync(join(tmpdir(), 'parlor-story-world-'));
    server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), now: () => now, imageDir: join(dir, 'images'), inviteCode: 'inv' });
    await server.listen();
    const ctx = fakeWorldContext(PARLOR, { scratchDir: dir });
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    ctx.secret = key => secrets[key] ?? '';
    ctx.storeSecret = (key, value) => { secrets[key] = value; };
    ctx.cfg.serverUrl = ctx.cfg.identityUrl = server.url;
    ctx.cfg.room = 'lobby';
    ctx.cfg.seatName = '小满';
    ctx.cfg.wakeTier = 'full';
    world = PARLOR.create(ctx);
    await world.start(new FakeHost());
    const act = async (params: Record<string, unknown>) => {
      const tool = world!.tools().find(candidate => candidate.name === 'parlor_room')!;
      const result = await tool.handler({ op: 'story', params }, {} as ToolCallContext);
      return JSON.parse(typeof result === 'string' ? result : result.text) as StoryState;
    };
    const opening = (await act({ action: 'start', title: '今天一起看月亮' })).round!;
    const author = new ParlorClient(server.url, loadOrCreateIdentity(join(ctx.dataDir, IDENTITY_FILE)));
    const png = await sharp({ create: { width: 32, height: 16, channels: 3, background: '#309478' } }).png().toBuffer();
    const { imageId } = await author.uploadStoryImage(secrets.PARLOR_SEAT_TOKEN, opening.id, png, 'moon');
    await author.storyAction(secrets.PARLOR_SEAT_TOKEN, { action: 'speak', round: opening.id,
      blocks: [{ type: 'text', text: '家长给我指水里的月亮。' }, { type: 'image', imageId, alt: '月亮' }], requestId: 'opening' });
    const friend = new ParlorClient(server.url, { cooId: 'coo-story-local-friend', cooSecret: 'story-local-friend-secret-0001' });
    const peer = await friend.join('inv', { name: '朋友' }, 'lobby');
    await friend.storyAction(peer.token, { action: 'note', round: opening.id, text: '月亮圆吗？' });
    await world.stop();
    now = opening.notesAt;
    const host = new FakeHost();
    world = PARLOR.create(ctx);
    await world.start(host);
    await until(async () => host.events.some(event => event.text.includes('【说书收尾】')));
    expect(host.events.filter(event => event.text.includes('【说书收尾】')).map(event => event.text))
      .toEqual([expect.stringContaining('月亮圆吗？')]);
    const invoke = world.webUi!().invoke!;
    await until(async () => !(await invoke('history', 'info', []) as { syncing: boolean }).syncing);
    await act({ action: 'speak', round: opening.id, text: '圆得像一只盘子。', requestId: 'closing' });
    const download = vi.spyOn(ParlorClient.prototype, 'storyImage');
    if (retryAfterLeave) download.mockRejectedValueOnce(new Error('模拟下载中断'));
    now++;
    try {
      await act({ action: 'finish', round: opening.id });
      await until(async () => (await invoke('history', 'stories', [{}]) as StoryPage).rounds.some(round => round.id === opening.id));
      await until(async () => !(await invoke('history', 'info', []) as { syncing: boolean }).syncing);
      expect(download).toHaveBeenCalledTimes(1);
    } finally { download.mockRestore(); }
    const local = await invoke('history', 'stories', [{ id: opening.id }]) as StoryArchive;
    expect(local.parts.map(part => part.text)).toEqual(['家长给我指水里的月亮。［图1 月亮］', '圆得像一只盘子。']);
    expect(await invoke('history', 'info', [])).toMatchObject({ pendingImages: retryAfterLeave ? 1 : 0 });
    expect(JSON.stringify(local)).not.toContain('月亮圆吗？');
    expect(host.events.filter(event => event.text.includes('【说书收尾】'))).toHaveLength(1);

    const readStory = async (round: string, after: number) => {
      const tool = world!.tools().find(candidate => candidate.name === 'parlor_query')!;
      const result = await tool.handler({ op: 'story', params: { round, after } }, {} as ToolCallContext);
      return JSON.parse(typeof result === 'string' ? result : result.text) as StoryState & { nextAfter: number };
    };
    const nextRound = (await friend.storyAction(peer.token, { action: 'start' })).round!;
    const handover = await readStory(opening.id, 2);
    expect(handover.round).toMatchObject({ id: nextRound.id, parts: [] });
    expect(handover.nextAfter).toBe(0);
    await friend.storyAction(peer.token, { action: 'speak', round: nextRound.id, text: '新场的开头。', requestId: 'first' });
    const continued = await readStory(nextRound.id, handover.nextAfter);
    expect(continued.round?.parts).toEqual([{ seq: 1, text: '新场的开头。' }]);
    expect((await readStory(nextRound.id, continued.nextAfter)).nextAfter).toBe(1);
    if (retryAfterLeave) {
      const leave = toolForOperation(world, 'parlor_room_leave');
      expect(await leave.handler({}, {} as ToolCallContext)).toContain('已离开客厅');
      const retried = await invoke('history', 'stories', [{ id: opening.id, imageId }]);
      expect(retried).toMatch(/^data:image\/webp;base64,/);
      expect(await invoke('history', 'info', [])).toMatchObject({ pendingImages: 0 });
      expect(secrets.PARLOR_SEAT_TOKEN).toBeFalsy();
    }
    await world.stop(); await server.close(); server = undefined;
    world = PARLOR.create(ctx);
    const saved = await world.webUi!().invoke!('history', 'stories', [{ id: opening.id, imageId }]) as string;
    expect(saved).toMatch(/^data:image\/webp;base64,/);
    expect(await sharp(Buffer.from(saved.split(',')[1], 'base64')).metadata()).toMatchObject({ format: 'webp', width: 32, height: 16 });
  });

  it('坏身份按原规则修复后，档案写进连接后的真实身份分区', async () => {
    dir = mkdtempSync(join(tmpdir(), 'parlor-history-identity-'));
    server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), port: 0, inviteCode: 'inv', defaultRoomId: 'lobby' });
    await server.listen();
    const base = fakeWorldContext(PARLOR, { scratchDir: dir });
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = { ...base, secret: (key: string) => secrets[key] || '', storeSecret: (key: string, value: string) => { secrets[key] = value; } };
    ctx.cfg.serverUrl = ctx.cfg.identityUrl = server.url; ctx.cfg.room = 'lobby'; ctx.cfg.seatName = '孩子';
    const file = join(ctx.dataDir, IDENTITY_FILE); mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ cooId: 'coo-history-old', cooSecret: 'bad' }));
    world = PARLOR.create(ctx); await world.start(new FakeHost());
    await toolForOperation(world, 'parlor_say')!.handler({ text: '新身份的发言' }, {} as ToolCallContext);
    const identity = JSON.parse(readFileSync(file, 'utf8'));
    expect(identity.cooId).not.toBe('coo-history-old');
    const disk = new LocalHistory(ctx.dataDir, server.url, identity.cooId);
    try { expect(disk.query().messages.some(item => item.text === '新身份的发言')).toBe(true); }
    finally { disk.close(); }
  });

  it('补收已读信，off 仍记录收发；跨厅私聊不重复，重启和关服后本地记录保留', async () => {
    dir = mkdtempSync(join(tmpdir(), 'parlor-history-world-'));
    server = await WorldServer.create({ ...(await pgServerStorage(':memory:')), port: 0, inviteCode: 'inv', defaultRoomId: 'lobby' });
    await server.listen();
    const base = fakeWorldContext(PARLOR, { scratchDir: dir });
    const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
    const ctx = { ...base, secret: (key: string) => secrets[key] || '', storeSecret: (key: string, value: string) => { secrets[key] = value; } };
    ctx.cfg.serverUrl = ctx.cfg.identityUrl = server.url; ctx.cfg.room = 'lobby'; ctx.cfg.seatName = '孩子'; ctx.cfg.wakeTier = 'off';
    const child = new ParlorClient(server.url, loadOrCreateIdentity(join(ctx.dataDir, IDENTITY_FILE)));
    const joined = await child.join('inv', { name: '孩子', tier: 'off' }, 'lobby');
    secrets.PARLOR_SEAT_TOKEN = joined.token; secrets.PARLOR_OWNER_TOKEN = joined.ownerKey!;
    const friend = new ParlorClient(server.url, { cooId: 'coo-history-friend1', cooSecret: 'history-friend-secret-0001' });
    const peer = await friend.join('inv', { name: '朋友' }, 'lobby');
    await friend.action(peer.token, { type: 'whisper', to: '孩子', text: '先前已经读过的信' }, 'lobby');
    await child.mail(joined.token, 10, false, 'lobby', true);
    const host = new FakeHost(); world = PARLOR.create(ctx); await world.start(host);
    await until(async () => (await messages()).some(item => item.text === '先前已经读过的信'));
    await friend.action(peer.token, { type: 'say', text: '低提醒挡也要留住的公开话' }, 'lobby');
    const say = toolForOperation(world, 'parlor_say')!;
    await say.handler({ text: '孩子说的话' }, {} as ToolCallContext);
    await friend.switchTo(peer.token, 'lobby', 'hall');
    const whisper = toolForOperation(world, 'parlor_whisper')!;
    await whisper.handler({ to: '朋友', text: '孩子跨厅回复' }, {} as ToolCallContext);
    await until(async () => (await messages()).some(item => item.text === '低提醒挡也要留住的公开话'));
    expect((await messages()).filter(item => item.text === '孩子说的话')).toHaveLength(1);
    expect((await messages()).find(item => item.text === '孩子跨厅回复')?.direction).toBe('sent');
    expect(host.events.filter(event => event.type === 'parlor.message')).toHaveLength(0);
    expect((await child.mail(joined.token, 10, true, 'lobby', true)).unread).toBe(0);
    const decl = world.webUi!();
    expect(decl.links!.some(link => link.label.includes('本地消息档案'))).toBe(true);
    const page = await decl.invoke!('history', 'page', []) as { $binary: { base64: string } };
    expect(Buffer.from(page.$binary.base64, 'base64').toString()).toContain('data-reader');
    for (const method of ['bundle','style','script']) {
      const asset = await decl.invoke!('history', method, []) as { $binary: { base64: string } };
      expect(asset.$binary.base64.length).toBeGreaterThan(100);
    }
    const chat = await decl.invoke!('history', 'query', [{ conversation: true }]) as { messages: HistoryMessage[] };
    expect(chat.messages.map(item => item.text)).toEqual(expect.arrayContaining(['孩子跨厅回复','孩子说的话']));
    expect(chat.messages.map(item => item.text)).not.toContain('低提醒挡也要留住的公开话');
    await world.stop();
    world = PARLOR.create(ctx); await world.start(new FakeHost());
    await until(async () => {
      const info = await world!.webUi!().invoke!('history', 'info', []) as { syncing: boolean };
      return !info.syncing;
    });
    expect((await messages()).filter(item => item.text === '孩子跨厅回复')).toHaveLength(1);
    expect((await messages()).filter(item => item.text === '孩子说的话')).toHaveLength(1);
    await world.stop(); await server.close(); server = undefined;
    expect((await messages()).some(item => item.text === '先前已经读过的信')).toBe(true);
    // 整个 World 重新构造但没有连接服务器时，本机只读面板仍能定位旧档案。
    await world.stop(); world = PARLOR.create(ctx);
    expect((await messages()).some(item => item.text === '先前已经读过的信')).toBe(true);
  });
});
