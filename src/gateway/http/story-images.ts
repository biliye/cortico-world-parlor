import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ImageStore } from './image-store.ts';
import { HttpError, headerValue, json, readBytes } from './http.ts';
import { SlidingRateLimit } from './rate-limit.ts';
import { STORY_UPLOAD_BYTES, STORY_VISITOR_ID } from '../../protocol/story-protocol.ts';
import { StoryError, type StoryDb } from '../db/story-db.ts';

export class StoryImages {
  readonly store: ImageStore;
  private readonly limits = new SlidingRateLimit(1024, { ms: 60_000, limit: 30 });
  private active = 0;

  constructor(directory: string) { this.store = new ImageStore(directory); }

  async serve(req: IncomingMessage, res: ServerResponse, url: URL, story: StoryDb,
    actor: () => Promise<string>, authenticated: boolean) {
    const match = /^\/v1\/story\/rounds\/([^/]+)\/images(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match || !STORY_VISITOR_ID.test(match[1]) || (match[2] && !STORY_VISITOR_ID.test(match[2]))) {
      throw new HttpError(404, '图片地址无效');
    }
    const [, round, id] = match;
    if (id && req.method === 'GET') {
      if (!await story.mayReadImage(round, id, authenticated ? await actor() : undefined)) throw new HttpError(404, '图片不存在或已过期');
      const data = await this.store.read(id, url.searchParams.get('size') === 'display' ? 'display' : 'preview');
      res.writeHead(200, { 'content-type': 'image/webp', 'content-length': data.length,
        'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' });
      res.end(data);
      return;
    }
    const owner = await actor();
    if (id && req.method === 'DELETE') {
      await story.removeDraft(round, owner, id);
      await this.store.remove(id);
      return json(res, 200, { ok: true });
    }
    if (id || req.method !== 'POST') throw new HttpError(405, '图片操作无效');
    await story.checkSpeaker(round, owner);
    const key = headerValue(req, 'idempotency-key');
    if (!/^[a-zA-Z0-9_-]{1,72}$/.test(key)) throw new HttpError(400, '请提供有效的上传编号');
    if (Number(req.headers['content-length']) > STORY_UPLOAD_BYTES) throw new HttpError(413, '图片不得超过 8 MiB');
    if (this.active >= 3 || !this.limits.take(owner, Date.now())) throw new HttpError(429, '图片上传繁忙，请稍后重试');
    this.active++;
    try {
      const timer = setTimeout(() => req.destroy(), 60_000);
      const bytes = await readBytes(req, STORY_UPLOAD_BYTES).finally(() => clearTimeout(timer));
      const digest = createHash('sha256').update(bytes).digest('hex');
      const existing = await story.existingImage(round, owner, key, digest);
      if (existing) return json(res, 200, existing);
      const image = await this.store.put(bytes);
      const saved = await story.saveImage(round, owner, key, digest, image).catch(async error => {
        // A transport failure during COMMIT has an unknown outcome. The orphan sweep will reconcile it.
        if (error instanceof StoryError) await this.store.remove(image.imageId);
        throw error;
      });
      if (saved.imageId !== image.imageId) await this.store.remove(image.imageId);
      json(res, 200, saved);
    } finally { this.active--; }
  }
}
