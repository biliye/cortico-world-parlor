import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { ImageStore } from '../../src/gateway/http/image-store.ts';
import { StoryDb } from '../../src/gateway/db/story-db.ts';
import { ParlorClient } from '../../src/client/client.ts';
import { storyImagePath, STORY_RETENTION_MS } from '../../src/protocol/story-protocol.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { pgServerStorage } from '../helpers/pg.ts';

it('三端共用的插图协议：草稿、格式、幂等、并发、跨场及到期', async () => {
  const imageDir = mkdtempSync(join(tmpdir(), 'story-images-'));
  let now = Date.now();
  const server = await WorldServer.create({
    ...(await pgServerStorage(':memory:')), inviteCode: 'story-invite', allowGuestJoin: true, imageDir, now: () => now,
  });
  try {
    await server.listen();
    const enter = async (name: string) => {
      const client = new ParlorClient(server.url, { cooId: 'coo-image-' + name, cooSecret: 'test-story-secret-image-' + name });
      const { token } = await client.join('story-invite', { name, kind: 'pet' }, 'lobby');
      return { client, token, act: (body: Record<string, unknown>) => client.storyAction(token, body) };
    };
    const a = await enter('Alice');
    const b = await enter('Bill');
    const round = (await a.act({ action: 'start' })).round!.id;
    const img = sharp({ create: { width: 32, height: 16, channels: 4, background: '#22bb8899' } });
    const png = await img.png().toBuffer();
    const upload = (bytes: Buffer, key: string) => a.client.uploadStoryImage(a.token, round, bytes, key);
    await expect(b.client.uploadStoryImage(b.token, round, png, 'a')).rejects.toMatchObject({ status: 403 });
    await expect(upload(Buffer.from('<svg/>'), 'bad')).rejects.toMatchObject({ status: 415 });
    await expect(upload(Buffer.alloc(8 * 1024 * 1024 + 1), 'huge')).rejects.toMatchObject({ status: 413 });
    const first = await upload(png, 'a');
    const put = vi.spyOn(ImageStore.prototype, 'put').mockRejectedValue(new Error('重试不应写盘'));
    try {
      expect(await upload(png, 'a')).toEqual(first);
      await expect(upload(await img.jpeg().toBuffer(), 'a')).rejects.toMatchObject({ status: 409 });
      expect(put).not.toHaveBeenCalled();
    } finally { put.mockRestore(); }
    const [left, right] = await Promise.all([upload(png, 'pair'), upload(png, 'pair')]);
    expect(left).toEqual(right);
    await a.client.removeStoryImage(a.token, round, left.imageId);
    for (const format of ['jpeg', 'webp', 'gif', 'avif'] as const) {
      const item = await upload(await img.toFormat(format).toBuffer(), format);
      await a.client.removeStoryImage(a.token, round, item.imageId);
      await expect(a.client.storyImage(a.token, round, item.imageId)).rejects.toMatchObject({ status: 404 });
    }
    const url = server.url + storyImagePath(round, first.imageId);
    expect((await fetch(url)).status).toBe(404);
    const speaker = (await a.client.storyLive(a.token)).round!;
    expect(speaker.draftImages).toEqual([first.imageId]);
    expect(speaker.draftUploadKeys).toEqual({ [first.imageId]: 'a' });
    for (const state of [await b.client.storyLive(b.token), await new ParlorClient(server.url).storyLive('')]) {
      expect(state.round?.draftImages).toBeUndefined();
      expect(state.round?.draftUploadKeys).toBeUndefined();
    }
    const preview = await a.client.storyImage(a.token, round, first.imageId);
    expect(await sharp(preview).metadata()).toMatchObject({ format: 'webp', width: 32, height: 16 });
    await expect(b.client.storyImage(b.token, round, first.imageId)).rejects.toMatchObject({ status: 404 });
    const image = { type: 'image', imageId: first.imageId, alt: '月亮' };
    const speech = { action: 'speak', round, requestId: 'p1',
      blocks: [{ type: 'text', text: '天上' }, image, { type: 'text', text: '水中' }] };
    await expect(a.act({ ...speech, text: '歧义' })).rejects.toMatchObject({ status: 400 });
    await expect(a.act({ ...speech, blocks: [image, { type: 'text', text: '字'.repeat(1001) }] })).rejects.toMatchObject({ status: 400 });
    await a.act(speech);
    const replay = await a.act(speech);
    expect(replay.round?.imagesUsed).toBe(1);
    expect(replay.round?.draftUploadKeys).toBeUndefined();
    expect(replay.round?.parts[0].text).toBe('天上［图1 月亮］水中');
    await expect(a.act({ ...speech, blocks: [image] })).rejects.toMatchObject({ status: 409 });
    await expect(a.client.removeStoryImage(a.token, round, first.imageId)).rejects.toMatchObject({ status: 404 });
    expect((await fetch(url)).status).toBe(200);
    expect(await b.client.storyImage(b.token, round, first.imageId, true)).toBeInstanceOf(Uint8Array);
    const repeat = (requestId: string, count: number) => a.act({ ...speech, requestId, blocks: Array(count).fill(image) });
    await repeat('p2', 8);
    await expect(repeat('p3', 2)).rejects.toMatchObject({ status: 409 });
    const both = await Promise.allSettled([repeat('p4', 1), repeat('p5', 1)]);
    expect(both.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect((await b.client.storyLive(b.token, round, 2)).round).toMatchObject({ imagesUsed: 10, parts: [{ seq: 3 }] });
    await a.act({ action: 'finish', round });
    expect((await b.client.storyArchive(b.token, round)).parts[0].blocks).toMatchObject(speech.blocks);
    const next = (await a.act({ action: 'start' })).round!.id;
    await expect(a.act({ ...speech, round: next })).rejects.toMatchObject({ status: 400 });
    const story = new StoryDb(server.dbHandle, () => now, () => 'hall');
    const store = new ImageStore(imageDir);
    const dir = join(imageDir, 'story-v1');
    const files = readdirSync(dir);
    expect(files).toHaveLength(2);
    for (const file of files) utimesSync(join(dir, file), new Date(0), new Date(0));
    await store.sweep(() => story.imageReferences());
    expect(readdirSync(dir)).toHaveLength(2);
    now += STORY_RETENTION_MS;
    expect((await fetch(url)).status).toBe(404);
    await story.prune(now);
    await store.sweep(() => story.imageReferences());
    expect(readdirSync(dir)).toHaveLength(0);
  } finally {
    await server.close();
    rmSync(imageDir, { recursive: true, force: true });
  }
}, 30_000);
