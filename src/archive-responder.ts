import { setTimeout as sleep } from 'node:timers/promises';
import type { LocalHistory } from './local-history.ts';
import type { ParlorClient } from './room/client.ts';
import { ARCHIVE_MAX_BYTES, archiveQuery } from './room/archive-protocol.ts';

/** Only locally saved material. No network backfill, model calls or mark-as-read here. */
export function readParentArchive(history: LocalHistory, input: unknown) {
  const query = archiveQuery(input);
  switch (query.kind) {
    case 'stories': return history.storyList(query.before);
    case 'story': return history.story(query.id);
    case 'image': {
      const bytes = history.image(query.id, query.imageId);
      if (!bytes) throw new Error('插图未保存');
      return { webp: Buffer.from(bytes).toString('base64') };
    }
    default: {
      const page = history.query({ ...query, limit: 40 }, true, query.kind);
      return { next: page.next, messages: page.messages.map(({ id, ts, room, type, direction, sender, recipient, text }) =>
        ({ id, ts, room, type, direction, sender, recipient, text })) };
    }
  }
}

export async function serveArchive(client: ParlorClient, history: LocalHistory, signal: AbortSignal) {
  let retry = 1000;
  while (!signal.aborted) {
    try {
      const task = await client.pollArchive(signal);
      signal.throwIfAborted();
      if (task.id) {
        let body: string;
        try {
          body = JSON.stringify({ result: readParentArchive(history, task.query) });
          if (Buffer.byteLength(body) > ARCHIVE_MAX_BYTES) throw new Error('超出中转上限');
        } catch {
          body = JSON.stringify({ unavailable: true });
        }
        await client.replyArchive(task.id, body, signal);
      }
      retry = 1000;
    } catch {
      if (signal.aborted) return;
      await sleep(retry, undefined, { signal, ref: false }).catch(() => {});
      retry = Math.min(30_000, 2 * retry);
    }
  }
}
