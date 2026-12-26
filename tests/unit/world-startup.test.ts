import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { ParlorClient, ParlorHttpError } from '../../src/client/client.ts';
import { IDENTITY_FILE, loadOrCreateIdentity } from '../../src/client/identity.ts';
import { PARLOR } from '../../src/definition.ts';
import { ParlorWorld } from '../../src/world.ts';
import { FakeHost } from '../helpers/fake-host.ts';

const origin = 'https://parlor.test';
const health = () => Response.json({ protocol: 2, globalIdentity: { authority: origin, audience: origin } });
const reset = () => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
const seat = { id: 'mine', name: '阿岚', kind: 'pet' as const, tier: 'full' as const, joinedAt: 1 };
let scratch: string;
let file: string;
let secrets: Record<string, string>;
let host: FakeHost;
let world: InstanceType<typeof ParlorWorld>;
const lamp = () => world.webUi().lamps![0];
const started = () => host.events.filter(e => e.type === 'parlor.started');
const query = () => world.tools().find(t => t.name === 'parlor_query')!.handler({}, {} as ToolCallContext);

beforeEach(() => {
  vi.useFakeTimers();
  scratch = mkdtempSync(join(tmpdir(), 'parlor-startup-'));
  const ctx = fakeWorldContext(PARLOR, { scratchDir: scratch });
  Object.assign(ctx.cfg, { serverUrl: origin, identityUrl: origin, inviteCode: 'inv', seatName: seat.name });
  secrets = { PARLOR_SEAT_TOKEN: 'original' };
  ctx.secret = name => secrets[name] ?? '';
  ctx.storeSecret = (name, value) => { secrets[name] = value; };
  file = join(ctx.dataDir, 'parlor-cursor.json');
  const { cooId } = loadOrCreateIdentity(join(ctx.dataDir, IDENTITY_FILE));
  writeFileSync(file, JSON.stringify({ version: 3, server: origin, rooms: { garden: 42 }, leftBy: cooId }));
  host = new FakeHost();
  world = new ParlorWorld(ctx);
  vi.spyOn(ParlorClient.prototype, 'stream').mockImplementation(async (_t, _s, _on, signal) => {
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
  });
  vi.spyOn(ParlorClient.prototype, 'inbox').mockResolvedValue({});
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(async () => {
  await world.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(scratch, { recursive: true, force: true });
});

it('探测连续重置、超时、503 后恢复，只启动一条消息流和一轮收件箱', async () => {
  writeFileSync(file, '{}');
  const probe = vi.mocked(fetch).mockRejectedValueOnce(reset())
    .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(health());
  vi.spyOn(ParlorClient.prototype, 'location').mockResolvedValue({ room: 'garden', seat });
  vi.spyOn(ParlorClient.prototype, 'snapshot').mockResolvedValue({
    id: 'garden', seat, seats: [seat], latest: 42, events: [], now: 1, at: '', maxSeats: 40,
  });
  await world.start(host);
  expect(lamp().state).toBe('loading');
  expect(await query()).toMatchObject({ failed: true, text: expect.stringContaining('正在连接') });
  for (const [i, delay] of [1000, 2000, 4000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(probe).toHaveBeenCalledTimes(i + 1);
    expect(started()).toHaveLength(0);
    expect(ParlorClient.prototype.inbox).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(lamp().state).toBe('online');
  expect(started()).toHaveLength(1);
  expect(ParlorClient.prototype.stream).toHaveBeenCalledOnce();
  expect(ParlorClient.prototype.inbox).toHaveBeenCalledOnce();
  expect(secrets.PARLOR_SEAT_TOKEN).toBe('original');
});

it('慢探测转后台，停止后忽略迟到的成功回包，保留原进度和主动退厅', async () => {
  const original = readFileSync(file, 'utf8');
  let release!: (value: Response) => void;
  const probe = vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const starting = world.start(host);
  await vi.advanceTimersByTimeAsync(3000);
  await starting;
  expect(lamp().state).toBe('loading');
  expect(probe).toHaveBeenCalledOnce();
  await world.stop();
  expect(probe.mock.calls[0][1]?.signal?.aborted).toBe(true);
  release(health());
  await vi.advanceTimersByTimeAsync(70_000);
  expect(started()).toHaveLength(0);
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(lamp().state).toBe('offline');
  expect(vi.getTimerCount()).toBe(0);
});

it('远端单厅入座忽略取消时，停用先于回包完成，迟到响应不能写令牌或启动接流', async () => {
  delete secrets.PARLOR_SEAT_TOKEN;
  const original = readFileSync(file, 'utf8');
  let release!: (response: Response) => void;
  const probe = vi.mocked(fetch).mockResolvedValueOnce(Response.json({ protocol: 1 }))
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const starting = world.start(host);
  await vi.advanceTimersByTimeAsync(3000);
  await starting;
  expect(probe.mock.calls[1][0]).toBe(origin + '/v1/join');
  let stopped = false;
  const stopping = world.stop().then(() => { stopped = true; });
  await vi.advanceTimersByTimeAsync(0);
  try {
    expect(probe.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(stopped).toBe(true);
  } finally {
    release(Response.json({ room: 'lobby', seat, token: 'late', ownerToken: 'late-owner', maxSeats: 30 }));
    await stopping;
  }
  await vi.advanceTimersByTimeAsync(70_000);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(secrets).toEqual({});
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(ParlorClient.prototype.stream).not.toHaveBeenCalled();
  expect(started()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('单厅入座回包丢失不重发写请求', async () => {
  delete secrets.PARLOR_SEAT_TOKEN;
  const probe = vi.mocked(fetch).mockResolvedValueOnce(Response.json({ protocol: 1 })).mockRejectedValueOnce(reset());
  await expect(world.start(host)).rejects.toThrow('ECONNRESET');
  await vi.advanceTimersByTimeAsync(70_000);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(started()).toHaveLength(0);
});

it.each([
  { global: true, status: 401, reason: '缺少身份' },
  { global: false, status: 401, reason: '身份通行证无效' },
  { global: false, status: 403, reason: '缺少身份' },
])('重试定位不能绕过鉴权（统一身份 $global，$status $reason）', async ({ global, status, reason }) => {
  writeFileSync(file, '{}');
  delete secrets.PARLOR_SEAT_TOKEN;
  vi.mocked(fetch).mockResolvedValueOnce(global ? health() : Response.json({ protocol: 2 }));
  const enter = vi.spyOn(ParlorClient.prototype, 'join').mockRejectedValue(reset());
  const locate = vi.spyOn(ParlorClient.prototype, 'location').mockRejectedValue(new ParlorHttpError(status, reason));
  await world.start(host);
  await vi.advanceTimersByTimeAsync(70_000);
  expect(lamp()).toMatchObject({ state: 'error', hint: expect.stringContaining(reason) });
  expect(enter).toHaveBeenCalledOnce();
  expect(locate).toHaveBeenCalledOnce();
  expect(started()).toHaveLength(0);
});

it('退避封顶 60 秒，等待中停止不再发请求', async () => {
  const original = readFileSync(file, 'utf8');
  const probe = vi.mocked(fetch).mockRejectedValue(new TypeError('fetch failed'));
  await world.start(host);
  await vi.advanceTimersByTimeAsync(122_999);
  expect(probe).toHaveBeenCalledTimes(7);
  await vi.advanceTimersByTimeAsync(1);
  expect(probe).toHaveBeenCalledTimes(8);
  await world.stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(probe).toHaveBeenCalledTimes(8);
  expect(vi.getTimerCount()).toBe(0);
  expect(readFileSync(file, 'utf8')).toBe(original);
});

it('后台拿到明确拒绝后亮错误灯并停止重试', async () => {
  const probe = vi.mocked(fetch).mockRejectedValueOnce(reset()).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await world.start(host);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(lamp()).toMatchObject({ state: 'error', hint: expect.stringContaining('403') });
  expect(await query()).toMatchObject({ failed: true, text: expect.stringContaining('停止重试') });
  expect(started()).toHaveLength(0);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(host.events.filter(e => e.type === 'parlor.link')).toHaveLength(1);
});

it.each([301, 401, 403])('首轮探测 HTTP %s 直接拒绝', async status => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }));
  await expect(world.start(host)).rejects.toMatchObject({ status });
  expect(fetch).toHaveBeenCalledOnce();
});

it('停止取消身份票据请求，不能继续入座', async () => {
  writeFileSync(file, '{}');
  delete secrets.PARLOR_SEAT_TOKEN;
  const probe = vi.mocked(fetch).mockResolvedValueOnce(health())
    .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    }));
  const starting = world.start(host);
  await vi.advanceTimersByTimeAsync(3000);
  await starting;
  expect(String(probe.mock.calls[1][0])).toContain('/v1/identity/session');
  await world.stop();
  expect(probe.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(started()).toHaveLength(0);
});

it('身份服务重定向不能被当成普通 fetch failed 重试', async () => {
  writeFileSync(file, '{}');
  delete secrets.PARLOR_SEAT_TOKEN;
  const probe = vi.mocked(fetch).mockResolvedValueOnce(health()).mockResolvedValueOnce(new Response(null, {
    status: 307, headers: { location: 'https://other.test' },
  }));
  await expect(world.start(host)).rejects.toThrow('身份服务返回了重定向');
  expect(probe.mock.calls[1][1]?.redirect).toBe('manual');
  expect(probe).toHaveBeenCalledTimes(2);
});

it('定位临时失败后保留原令牌，不发起新入座', async () => {
  writeFileSync(file, '{}');
  vi.mocked(fetch).mockResolvedValueOnce(health());
  const locate = vi.spyOn(ParlorClient.prototype, 'location').mockRejectedValueOnce(reset())
    .mockResolvedValue({ room: 'garden', seat });
  const enter = vi.spyOn(ParlorClient.prototype, 'join');
  vi.spyOn(ParlorClient.prototype, 'snapshot').mockResolvedValue({
    id: 'garden', seat, seats: [seat], latest: 42, events: [], now: 1, at: '', maxSeats: 40,
  });
  await world.start(host);
  expect(started()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1000);
  expect(locate).toHaveBeenCalledTimes(2);
  expect(enter).not.toHaveBeenCalled();
  expect(started()).toHaveLength(1);
  expect(secrets.PARLOR_SEAT_TOKEN).toBe('original');
});

it.each([401, 403])('改名重试遇到普通鉴权拒绝 HTTP %s 时不重新入座', async status => {
  writeFileSync(file, '{}');
  vi.mocked(fetch).mockResolvedValueOnce(health());
  vi.spyOn(ParlorClient.prototype, 'location').mockResolvedValue({ room: 'hall', seat });
  vi.spyOn(ParlorClient.prototype, 'snapshot').mockResolvedValue({
    id: 'hall', seat: { ...seat, name: '原名' }, seats: [seat], latest: 42, events: [], now: 1, at: '', maxSeats: 40,
  });
  const rename = vi.spyOn(ParlorClient.prototype, 'rename').mockRejectedValueOnce(reset())
    .mockRejectedValue(new ParlorHttpError(status, '身份验证失败'));
  const enter = vi.spyOn(ParlorClient.prototype, 'join');
  await world.start(host);
  await vi.advanceTimersByTimeAsync(70_000);
  expect(lamp()).toMatchObject({ state: 'error', hint: expect.stringContaining('身份验证失败') });
  expect(rename).toHaveBeenCalledTimes(2);
  expect(enter).not.toHaveBeenCalled();
  expect(started()).toHaveLength(0);
});

it.each([true, false])('同一次入座的 429 预算跨 503 累计（长候位=%s）', async waitForJoin => {
  vi.useRealTimers();
  writeFileSync(file, '{}');
  delete secrets.PARLOR_SEAT_TOKEN;
  const capabilities = waitForJoin ? ['coo-self-table-v1'] : [];
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ protocol: 2, capabilities }));
  const budget = waitForJoin ? 3 : 8;
  const locate = vi.spyOn(ParlorClient.prototype, 'location').mockResolvedValue({ room: null, seat: null });
  const statuses: number[] = [];
  const enter = vi.spyOn(ParlorClient.prototype, 'join').mockImplementation(async () => {
    const status = statuses.length === 2 ? 503 : 429;
    statuses.push(status);
    throw new ParlorHttpError(status, '排队繁忙', status === 429 ? 'rate_limited' : undefined, '0');
  });
  await world.start(host);
  await vi.waitFor(() => expect(lamp().state).toBe('error'), { timeout: 4000 });
  expect(!!enter.mock.calls[0][1].waitForJoin).toBe(waitForJoin);
  expect(locate).toHaveBeenCalledOnce();
  expect(statuses).toEqual([429, 429, 503, ...Array(budget - 2).fill(429)]);
  expect(started()).toHaveLength(0);
});

it('入座后的快照失败只补快照，不重复入座', async () => {
  writeFileSync(file, '{}');
  delete secrets.PARLOR_SEAT_TOKEN;
  vi.mocked(fetch).mockResolvedValueOnce(health());
  const joinRoom = vi.spyOn(ParlorClient.prototype, 'join').mockResolvedValue({
    room: 'hall', seat, token: 'new', ownerToken: '', maxSeats: 30,
  });
  const read = vi.spyOn(ParlorClient.prototype, 'snapshot')
    .mockRejectedValueOnce(new ParlorHttpError(504, 'timeout'))
    .mockResolvedValue({ id: 'hall', seat, seats: [seat], latest: 1, events: [], now: 1, at: '', maxSeats: 30 });
  await world.start(host);
  await vi.advanceTimersByTimeAsync(1000);
  expect(joinRoom).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(2);
  expect(started()).toHaveLength(1);
});
