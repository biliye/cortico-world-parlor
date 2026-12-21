import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from './http.ts';
import { STORY_IMAGE_BYTES, STORY_VISITOR_ID } from '../../protocol/story-protocol.ts';

async function normalize(bytes: Buffer) {
  const { default: sharp } = await import('sharp');
  try {
    const source = sharp(bytes, { limitInputPixels: 20_000_000, pages: 1, failOn: 'warning' });
    const meta = await source.metadata();
    if (!['jpeg', 'png', 'gif', 'webp', 'heif'].includes(meta.format) ||
      (meta.format === 'heif' && meta.compression !== 'av1')) throw new HttpError(415, '请上传 JPEG、PNG、GIF、WebP 或 AVIF');
    if (Math.max(meta.width, meta.height) > 8192 || (meta.pages ?? 1) > 256) throw new HttpError(413, '图片尺寸或帧数超限');
    const display = await source.rotate().resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 83 }).timeout({ seconds: 8 }).toBuffer({ resolveWithObject: true });
    const preview = await sharp(display.data).resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 }).toBuffer();
    if (preview.length + display.data.length > STORY_IMAGE_BYTES) throw new HttpError(413, '压缩后仍超过 2 MiB，请缩小图片');
    return { preview, display: display.data, width: display.info.width, height: display.info.height };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(415, '图片无效、过大或无法解码');
  }
}

/** Only re-encoded, opaque named variants live here. Access decisions belong to the caller. */
export class ImageStore {
  private readonly root: string;
  constructor(root: string) { this.root = join(root, 'story-v1'); }

  async initialize() {
    await import('sharp');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  private file(id: string, size: 'preview' | 'display') {
    if (!STORY_VISITOR_ID.test(id)) throw new HttpError(404, '图片不存在');
    return join(this.root, id + '.' + size + '.webp');
  }

  async put(bytes: Buffer) {
    const { preview, display, width, height } = await normalize(bytes);
    const imageId = randomUUID();
    try {
      for (const [size, data] of [['preview', preview], ['display', display]] as const) {
        await writeFile(this.file(imageId, size), data, { flag: 'wx', mode: 0o600 });
      }
      return { imageId, width, height };
    } catch (error) {
      await this.remove(imageId);
      throw error;
    }
  }

  async read(id: string, size: 'preview' | 'display') {
    try { return await readFile(this.file(id, size)); }
    catch { throw new HttpError(404, '插图不可用'); }
  }

  async remove(id: string) {
    for (const size of ['preview', 'display'] as const) {
      await unlink(this.file(id, size)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') console.warn('parlor: 图片清理将在下轮重试', err.code);
      });
    }
  }

  /** Snapshot file names before querying references. Allow time for uploads in flight. */
  async sweep(references: () => Promise<Set<string>>) {
    const names = await readdir(this.root);
    const keep = await references();
    const cutoff = Date.now() - 3600_000;
    for (const name of names) {
      const [id, size, ext, ...rest] = name.split('.');
      if (rest.length || !STORY_VISITOR_ID.test(id) || (size !== 'preview' && size !== 'display') || ext !== 'webp' || keep.has(id)) continue;
      const info = await stat(this.file(id, size)).catch(() => null);
      if (info && info.mtimeMs < cutoff) await this.remove(id);
    }
  }
}
