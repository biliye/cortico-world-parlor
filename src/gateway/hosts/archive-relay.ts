import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ARCHIVE_MAX_BYTES, archiveQuery, type ArchiveQuery } from '../../protocol/archive-protocol.ts';
import { HttpError, headerValue, json, readBytes } from '../http/http.ts';
import { SlidingRateLimit } from '../http/rate-limit.ts';

interface Job {
  id: string;
  query: ArchiveQuery;
  delivered: boolean;
  reading: boolean;
  finish(result?: Record<string, unknown>): void;
}

/** One waiting device and one expiring request per child, scoped to this gateway. */
export class ArchiveRelay {
  private readonly waiting = new Map<string, (job?: Job) => void>();
  private readonly jobs = new Map<string, Job>();
  private readonly rates = new SlidingRateLimit(2000, { ms: 60_000, limit: 60 });

  online(child: string) {
    return this.waiting.has(child) || !!this.jobs.get(child)?.delivered;
  }

  poll(child: string, res: ServerResponse) {
    if (res.destroyed) return;
    if (this.waiting.has(child) || this.jobs.get(child)?.delivered) throw new HttpError(409, '已有档案设备连接');
    if (this.waiting.size >= 2000) throw new HttpError(503, '档案通道繁忙');
    const clear = () => {
      clearTimeout(timer);
      res.off('close', clear);
      this.waiting.delete(child);
    };
    const send = (job?: Job) => {
      clear();
      if (res.destroyed) return;
      if (job) job.delivered = true;
      json(res, 200, job ? { id: job.id, query: job.query } : {});
    };
    const timer = setTimeout(send, 20_000);
    res.once('close', clear);
    this.waiting.set(child, send);
    const queued = this.jobs.get(child);
    if (queued) send(queued);
  }

  async request(child: string, input: unknown, res: ServerResponse) {
    if (this.jobs.has(child) || this.jobs.size >= 32 || !this.rates.take(child, Date.now())) {
      throw new HttpError(429, '正在读取档案，请稍后重试');
    }
    let query: ArchiveQuery;
    try { query = archiveQuery(input); } catch { throw new HttpError(400, '不支持的档案查询'); }
    if (res.destroyed) throw new HttpError(400, '请求已取消');
    return new Promise<unknown>((resolve, reject) => {
      const cancel = () => job.finish();
      const job: Job = {
        id: randomUUID(), query, delivered: false, reading: false,
        finish: result => {
          if (this.jobs.get(child) !== job) return;
          this.jobs.delete(child);
          clearTimeout(grace);
          clearTimeout(deadline);
          res.off('close', cancel);
          if (!result) reject(new HttpError(504, job.delivered ? '本机档案响应超时' : '本机档案未连接'));
          else if (result.unavailable || !result.result || typeof result.result !== 'object') {
            reject(new HttpError(404, '本机未保存该内容或内容过大'));
          } else resolve(result.result);
        },
      };
      // Bridge the small gap while the device renews its long poll.
      const grace = setTimeout(() => { if (!job.delivered) cancel(); }, 1200);
      const deadline = setTimeout(cancel, 18_000);
      this.jobs.set(child, job);
      res.once('close', cancel);
      this.waiting.get(child)?.(job);
    });
  }

  async reply(child: string, req: IncomingMessage) {
    const job = this.jobs.get(child);
    if (!job?.delivered || job.reading || job.id !== headerValue(req, 'x-archive-request')) {
      throw new HttpError(404, '档案请求已失效');
    }
    job.reading = true;
    try {
      const raw = await readBytes(req, ARCHIVE_MAX_BYTES);
      if (this.jobs.get(child) !== job) throw new HttpError(404, '档案请求已失效');
      job.finish(JSON.parse(raw.toString('utf8')));
    } catch (e) {
      job.finish({ unavailable: true });
      throw e instanceof HttpError ? e : new HttpError(400, '档案响应无效');
    }
  }

  close() {
    for (const send of this.waiting.values()) send();
    for (const job of this.jobs.values()) job.finish();
  }
}
