import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import sharp from 'sharp';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { PARLOR } from '../../src/definition.ts';
import { apply } from '../../adapters/dsh/src/host.ts';
import { storyImagePath, type StoryImage, type StoryState } from '../../src/protocol/story-protocol.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { FakeHost } from '../helpers/fake-host.ts';
import { pgServerStorage } from '../helpers/pg.ts';

type Args = Record<string, unknown>;
type DshTool = {
  execute(args: Args, execution: unknown): Promise<object>;
  output: { render(args: Args, result: unknown): { type: string }[] };
};

function dshHarness(url: string, png: Buffer) {
  const tools = new Map<string, DshTool>();
  const dispose: (() => void)[] = [];
  let credentials: unknown;
  const ref = { attachmentId: 'fixture', width: 20, height: 12, mediaType: 'image/png', bytes: png.length };
  const session = { id: 'speaker', snapshotEvents: () => [
    { type: 'user/message', data: { content: [{ type: 'image', attachment: ref }] } },
  ] };
  let saved: Uint8Array | undefined;
  const attachments = {
    async readImage(value: unknown) { expect(value).toEqual(ref); return { data: png }; },
    async saveImage({ data }: { data: Uint8Array }) {
      saved = data;
      return { ...ref, attachmentId: 'received', mediaType: 'image/webp', bytes: data.length };
    },
  };
  apply({
    profileContext: { name: 'test' }, agents: { get() {} },
    get: (key: string) => key === 'attachments' ? attachments : undefined,
    effect: (fn: () => () => void) => dispose.push(fn()), on() {}, inject() {},
    credentials: { async modifyRecord(_key: string, fn: (v: unknown) => Promise<unknown>) {
      credentials = (await fn(credentials)) ?? credentials;
      return credentials;
    } },
    tools: { register(tool: DshTool & { name: string }) { tools.set(tool.name, tool); } },
  } as unknown as Parameters<typeof apply>[0], { serverUrl: url, room: 'lobby', inviteCode: 'inv' });
  return {
    async call(name: string, params: Args) {
      const tool = tools.get(name)!;
      const args = { op: 'story', params };
      const result = await tool.execute(args, { signal: new AbortController().signal, agent: { session } });
      if (name === 'parlor_query' && params.imageId) {
        expect(tool.output.render(args, result).map(x => x.type)).toEqual(['text', 'image']);
      }
      return result;
    },
    saved: () => saved, dispose: () => dispose.forEach(fn => fn()),
  };
}

it('Coo World、DSH 插件和 Web HTTP 轮流发图，另外两端按需读回同一张图', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'parlor-clients-'));
  const server = await WorldServer.create({
    ...(await pgServerStorage(':memory:')), inviteCode: 'inv', allowGuestJoin: true, imageDir: dir,
  });
  const png = await sharp({ create: { width: 20, height: 12, channels: 3, background: '#ee9933' } }).png().toBuffer();
  await server.listen();
  const dsh = dshHarness(server.url, png);
  const ctx = fakeWorldContext(PARLOR, { scratchDir: dir });
  ctx.cfg.serverUrl = ctx.cfg.identityUrl = server.url;
  ctx.cfg.room = 'lobby';
  ctx.cfg.seatName = '小满';
  const secrets: Record<string, string> = { PARLOR_INVITE_CODE: 'inv' };
  ctx.secret = key => secrets[key] ?? '';
  ctx.storeSecret = (key, value) => { secrets[key] = value; };
  const world = PARLOR.create(ctx);
  const host = new FakeHost();
  host.blob = handle => handle === 'log:picture' ? { bytes: png, mime: 'image/png' } : null;
  const coo = async (name: string, params: Args) => {
    const result = await world.tools().find(t => t.name === name)!.handler({ op: 'story', params }, {} as ToolCallContext);
    if (typeof result === 'string') return JSON.parse(result);
    if (result.failed) throw new Error(result.text);
    return result.blobs;
  };
  try {
    await world.start(host);
    const join = await fetch(server.url + '/v1/player/join', { method: 'POST',
      headers: { 'x-parlor-invite': 'inv', 'content-type': 'application/json' }, body: JSON.stringify({ name: '阿岚', room: 'lobby' }) });
    expect(join.status).toBe(200);
    const { token } = await join.json() as { token: string };
    const headers = { authorization: 'Bearer ' + token };
    const web = async (params: Args) => {
      const res = await fetch(server.url + '/v1/story/action', { method: 'POST', headers, body: JSON.stringify(params) });
      expect(res.status).toBe(200);
      return res.json() as Promise<StoryState>;
    };
    await expect(dsh.call('parlor_room', { action: 'upload_image', imageIndex: 2 })).rejects.toThrow('图片序号');
    for (const who of ['Coo', 'DSH', 'Web']) {
      const act = (params: Args) => who === 'Web' ? web(params)
        : who === 'Coo' ? coo('parlor_room', params) : dsh.call('parlor_room', params);
      const round = (await act({ action: 'start', title: who })).round.id;
      const upload = { action: 'upload_image', round, requestId: 'picture' };
      const { imageId } = (who === 'Web' ? await (await fetch(server.url + storyImagePath(round), {
        method: 'POST', headers: { ...headers, 'idempotency-key': 'picture' }, body: new Uint8Array(png),
      })).json() : await act({ ...upload, ...(who === 'Coo' ? { handle: 'log:picture' } : { imageIndex: 1 }) })) as StoryImage;
      await act({ action: 'speak', round, requestId: 'part-1', blocks: [{ type: 'image', imageId }, { type: 'text', text: who }] });
      const params = { round, imageId };
      const [blob] = await coo('parlor_query', params);
      await dsh.call('parlor_query', params);
      const webImage = await fetch(server.url + storyImagePath(round, imageId));
      expect(webImage.status).toBe(200);
      const expected = Buffer.from(await webImage.arrayBuffer());
      expect(Buffer.from(blob.bytes)).toEqual(expected);
      expect(Buffer.from(dsh.saved()!)).toEqual(expected);
      expect((await dsh.call('parlor_query', { round, after: 0 }) as StoryState).round!.parts[0].text).toContain(who);
      await act({ action: 'finish', round });
      expect((await coo('parlor_query', { id: round })).parts[0].blocks[0].imageId).toBe(imageId);
    }
  } finally {
    dsh.dispose();
    await world.stop();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
