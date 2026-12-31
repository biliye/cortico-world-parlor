import { RoomLifecycle } from './hosts/lifecycle.ts';
import { pruneGatewayData } from './db/storage-retention.ts';
import { ActivityHallDb } from './db/activity-hall-db.ts';
import { ACTIVITY_HALL_CAPABILITY } from '../protocol/activity-survey-protocol.ts';
import { DivinationDb } from './db/divination-db.ts';
import { DIVINATION_CAPABILITY } from '../protocol/divination-protocol.ts';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { messageOf } from '../protocol/error-message.ts';
import { CooAccountDb } from './db/coo-account-db.ts';
import { migrate, type Db } from './db/db.ts';
import { openStorage } from './storage/open.ts';
import { MailDb } from './db/mail-db.ts';
import { RatingBoards } from './ratings/board.ts';
import { isBlockedPort } from '../protocol/ports.ts';
import { IdentityRegistry, enableGlobalIdentity } from './http/global-identity.ts';
import { GLOBAL_HEADER, identityOrigin, type GlobalPerson } from '../protocol/identity-protocol.ts';
import { HostError, RoomHost } from './hosts/room-host.ts';
import { StaleRevisionError } from './http/host-error.ts';
import { bearer, headerValue, HttpError, json, readJson } from './http/http.ts';
import { SlidingRateLimit } from './http/rate-limit.ts';
import { ArchiveRelay } from './hosts/archive-relay.ts';
import { ARCHIVE_CAPABILITY } from '../protocol/archive-protocol.ts';
import { RoomSeatError, activeSeatForCoo, activeSeats, getRoom, hashSeatToken, listRooms } from './db/room-seat-db.ts';
import { COO_SELF_TABLE_CAPABILITY } from '../protocol/protocol.ts';
import { TableDiscovery } from './hosts/table-discovery.ts';
import { RecruitSnapshot } from './hosts/recruit-snapshot.ts';
import { StoryImages } from './http/story-images.ts';
import { STORY_IMAGE_CAPABILITY } from '../protocol/story-protocol.ts';
import { StoryDb } from './db/story-db.ts';
import { isStoryPath, serveStoryRoute, StoryPresence } from './routes/story-routes.ts';
import { WebPlayerDb, isWebSeatToken } from './db/web-player-db.ts';
import { SseHub } from './routes/gateway-sse.ts';
import { serveSupportRoute } from './routes/gateway-support.ts';
import { serveActivityRoute } from './routes/gateway-activity.ts';
import { serveDivinationRoute } from './routes/gateway-divination.ts';
import { serveParentRoute } from './routes/gateway-parent.ts';
import { GatewayDm, checkDmRate, peopleLookupActor, serveDmRoute } from './routes/dm.ts';
import {
  type WorldServerOptions, MINUTE_MS, HOUR_MS, RATE_KEY_CAPACITY, PUBLIC_RATE_OVERFLOW,
  GUEST_WRITE_PATHS, PACKAGE_VERSION, cookieOf, statusOf, HOST_IDLE_EVICT_MS,
} from './server-support.ts';
import { ensureDefaultRoom, ensureHall, guestRoom } from './hosts/bootstrap.ts';
import { assertRoomEntry, roomManager } from './routes/access.ts';
import {
  recoverOpenTables, heartbeat, scheduleClock, pokeClock, tickClock, runLifecycle,
  releaseEndedWebSeats, logoutWebPlayer, releaseOfflineSeats,
} from './hosts/clock.ts';
import {
  audienceUrl, authorityUrl, identityRoute, prepareIdentity, cooAuth, identify, cooOrSeat,
  supportActor, activityActor, leaveOwnSeat, seatAuth, checkInvite, checkOperator, checkWebRate,
  requestIpRateKey, ensureAccount, desktopParent, webCookie, requireWebPost, parentRouteContext,
  checkParentKeyRate, checkOwnerKeyVerifyRate, parentCookie, clearParentCookie, parentSession,
} from './routes/auth.ts';
import {
  acquireRoomSnapshot, waitForRoomSnapshot, releaseRoomSnapshot, tryWebEntryPreview,
  webPlayerRoute,
} from './routes/entry.ts';
import { roomRoute } from './routes/room-actions.ts';
import { mailPage, serveMeRoute } from './routes/me.ts';
import {
  resolveInviteTarget, enterPlayerRoom, ensurePlayerCoo, defaultPlayerName, checkInviteRate,
  serveHallRoute,
} from './routes/hall.ts';
import { serveWeb, serveOriginFile, sendWeb } from './routes/web.ts';
import { serveRoomsRoute } from './routes/rooms.ts';

export { type WorldServerOptions } from './server-support.ts';

class WorldServer {
  readonly archiveRelay = new ArchiveRelay();
  readonly story: StoryDb;
  private readonly images?: StoryImages;
  private readonly activity: ActivityHallDb;
  private readonly divination: DivinationDb;
  private readonly storyPresence: StoryPresence;
  readonly db: Db;
  readonly mailHistory: MailDb;
  readonly operatorHash?: Buffer;
  readonly identityAuthority?: string;
  readonly publicUrl?: string;
  readonly trustLoopbackProxy: boolean;
  readonly registry: IdentityRegistry;
  readonly verifiedPeople = new WeakMap<IncomingMessage, GlobalPerson>();
  readonly identityRates = new SlidingRateLimit(2_000, { ms: MINUTE_MS, limit: 120 }, PUBLIC_RATE_OVERFLOW);
  readonly newAccountIpRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: 10 * MINUTE_MS, limit: 20 }, PUBLIC_RATE_OVERFLOW);
  private readonly publicChatRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: HOUR_MS, limit: 120 }, { burst: { ms: 10_000, limit: 8 } });
  readonly coo: CooAccountDb;
  readonly webPlayers: WebPlayerDb;
  /** 每类重查询的并发上限。 */
  readonly expensiveReadConcurrency: number;
  readonly peopleRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: MINUTE_MS, limit: 60 }, PUBLIC_RATE_OVERFLOW);
  private readonly activityHallRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: MINUTE_MS, limit: 120 }, PUBLIC_RATE_OVERFLOW);
  private readonly activityFeedbackRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: HOUR_MS, limit: 5 }, PUBLIC_RATE_OVERFLOW);
  private peopleInFlight = 0;
  roomSnapshotsInFlight = 0;
  readonly roomSnapshotWaiters = new Set<(admitted: boolean) => void>();
  readonly hallJoinCoos = new Set<string>();
  webEntryPreviews = 0;
  readonly roomCreationRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: 10 * MINUTE_MS, limit: 5 });
  readonly webLoginIpRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: MINUTE_MS, limit: 20 }, PUBLIC_RATE_OVERFLOW);
  readonly webRedeemIpRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: 10 * MINUTE_MS, limit: 20 }, PUBLIC_RATE_OVERFLOW);
  readonly webLoginNameRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: MINUTE_MS, limit: 10 }, PUBLIC_RATE_OVERFLOW);
  readonly webCredentialRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: MINUTE_MS, limit: 5 });
  readonly parentWebSessionRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: MINUTE_MS, limit: 10 });
  readonly mobileCodeIssueRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: MINUTE_MS, limit: 5 });
  readonly mobileCodeRedeemRates = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: MINUTE_MS, limit: 20 }, PUBLIC_RATE_OVERFLOW);
  readonly tableDiscovery: TableDiscovery;
  readonly ratingBoards: RatingBoards;
  /** 招募快照按网关共享 30 秒：132 个 Coo 每分钟要的是同一份，不必各查一次。 */
  private readonly recruitSnapshot: RecruitSnapshot;
  readonly now: () => number;
  private readonly startedAt = performance.now();
  readonly defaultRoomId: string;
  readonly inviteCode: string;
  readonly allowGuestJoin: boolean;
  readonly offlineReleaseMs: number;
  readonly cooOfflineReleaseMs: number;
  private readonly tableTurnMs?: number;
  private readonly hostIdleEvictMs: number;
  readonly lifecycle: RoomLifecycle;
  private readonly hostName: string;
  private readonly port: number;
  private server?: Server;
  baseUrl = '';
  readonly sseHub: SseHub;
  readonly dm: GatewayDm;
  private pumpTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private janitorTimer?: NodeJS.Timeout;
  private janitorFirstTimer?: NodeJS.Timeout;
  /** 启动恢复基准：进程起来时读一次旧的 last_healthy_at，所有客厅共用。 */
  private readonly recovery: { lastHealthyAt?: number };
  lastHeartbeatAt = 0;
  /** 每厅一个 RoomHost：牌桌引擎在内存里，必须跨请求共用同一个实例。 */
  readonly hosts = new Map<string, RoomHost>();
  /** 最近一次访问 RoomHost 的时间戳，用于淘汰无席位无牌局无 SSE 的闲置客厅。 */
  private readonly hostTouchedAt = new Map<string, number>();
  /** 正在建、还没建完的 host：同一客厅并发首访共用同一个 Promise，不会建出两份。 */
  private readonly hostPending = new Map<string, Promise<RoomHost>>();
  /** 定向邀请的限频：每个 Coo 一小时的发送时刻。 */
  readonly inviteTimes = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: HOUR_MS, limit: 20 });
  /** 家长链接试错限频：每个 IP 一小时最多 10 次。 */
  readonly parentKeyTimes = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: HOUR_MS, limit: 10 }, PUBLIC_RATE_OVERFLOW);
  /**
   * 只读校验钥匙的限频：跟真实家长登录分开算。多个 Coo 在同一出口 IP 启动时
   * 不该把家长本人的 10 次额度吃掉，所以额度更宽（一小时 60 次）。
   */
  readonly ownerKeyVerifyTimes = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: HOUR_MS, limit: 60 }, PUBLIC_RATE_OVERFLOW);
  readonly dmTimes = new SlidingRateLimit(RATE_KEY_CAPACITY, { ms: HOUR_MS, limit: 200 }, { burst: { ms: MINUTE_MS, limit: 20 } });
  /** 事件清理：每小时一次，超过 7 天且不在最后 500 条的删掉。 */
  lastPrune = 0;
  /** 客厅时钟改成异步后，上一轮没跑完就跳过这一轮。 */
  clocking = false;
  closing = false;
  private shutdown?: Promise<void>;
  private readonly pending = new Map<Promise<unknown>, ServerResponse | undefined>();
  /** 时钟是「睡到下一次要推进的时刻」的自调度定时器，不是每秒 setInterval。 */
  clockTimer?: NodeJS.Timeout;
  clockAt = 0;
  /** 大厅 id 的同步快照：init() 建完大厅后填上，供 hallId 这个同步属性读。 */
  hallIdValue = '';
  divinationAvailable = false;

  private constructor(db: Db, options: WorldServerOptions = {}) {
    this.db = db;
    this.mailHistory = new MailDb(db);
    if (options.operatorKey) this.operatorHash = createHash('sha256').update(options.operatorKey).digest();
    this.now = options.now ?? Date.now;
    this.activity = new ActivityHallDb(db, this.now);
    this.webPlayers = new WebPlayerDb(this.db, this.now);
    this.sseHub = new SseHub(this.db, this.webPlayers, this.now);
    if (options.imageDir) this.images = new StoryImages(options.imageDir);
    this.story = new StoryDb(db, this.now, () => this.hallId);
    this.divination = new DivinationDb(db, this.now, id => this.sseHub.markDirty(id));
    this.storyPresence = new StoryPresence(options.now);
    this.tableDiscovery = new TableDiscovery(db, (room) => this.host(room), this.now);
    this.ratingBoards = new RatingBoards(db, this.now);
    this.recruitSnapshot = new RecruitSnapshot(db, this.now);
    this.expensiveReadConcurrency = Math.max(1, Math.min(4, Math.floor((options.poolMax ?? 8) / 2)));
    this.coo = new CooAccountDb(this.db, {
      now: this.now,
      creationLimitPerHour: 120,
      onCapacityWarning: (count, limit) => console.warn('parlor: 家长账户容量达到 80%', { count, limit }),
      ...(options.accountLimit !== undefined ? { limit: options.accountLimit } : {}),
    });
    this.identityAuthority = options.identityAuthority === 'self' ? 'self'
      : options.identityAuthority ? identityOrigin(options.identityAuthority) : undefined;
    this.publicUrl = options.publicUrl ? identityOrigin(options.publicUrl) : undefined;
    this.registry = new IdentityRegistry(this.db, this.now);
    this.defaultRoomId = options.defaultRoomId ?? 'lobby';
    this.inviteCode = options.inviteCode ?? '';
    this.allowGuestJoin = options.allowGuestJoin ?? false;
    this.offlineReleaseMs = Math.max(0, options.offlineReleaseHours ?? 6) * 3_600_000;
    this.cooOfflineReleaseMs = Math.max(0, options.cooOfflineReleaseHours ?? 6) * 3_600_000;
    this.tableTurnMs = options.tableTurnMs !== undefined && options.tableTurnMs > 0 ? options.tableTurnMs : undefined;
    this.hostIdleEvictMs = options.hostIdleEvictMs !== undefined ? Math.max(0, options.hostIdleEvictMs) : HOST_IDLE_EVICT_MS;
    this.hostName = options.host ?? '127.0.0.1';
    this.trustLoopbackProxy = options.trustLoopbackProxy ?? (this.publicUrl !== undefined);
    this.port = options.port ?? 0;
    this.dm = new GatewayDm({
      db: this.db,
      now: this.now,
      webPlayers: this.webPlayers,
      divination: this.divination,
      identityAuthority: this.identityAuthority,
      isOnline: cooId => this.sseHub.isOnline(cooId),
      onlineCooIds: () => this.sseHub.onlineCooIds(),
      existingHost: roomId => this.hosts.get(roomId) ?? this.hostPending.get(roomId),
      host: roomId => this.host(roomId),
      checkDmRate: cooId => this.checkDmRate(cooId),
    });
    // 启动恢复基准在 init() 里读；构造函数只落字段，不碰库。
    this.recovery = {};
    this.lifecycle = new RoomLifecycle(db, room => this.host(room), () => this.hallIdValue, this.defaultRoomId,
      (options.cooIdleMinutes ?? 300) * 60_000, (options.roomArchiveHours ?? 48) * 3_600_000,
      cooId => this.sseHub.allowIdleMove(cooId));
  }

  /**
   * 开库 + 迁移 + 初始化，全部完成后才返回。
   * 迁移是异步的，服务必须先 await 完迁移再开始接请求，所以构造不能是同步的。
   */
  static async create(options: WorldServerOptions = {}): Promise<WorldServer> {
    // 服务端缺少 PG 连接串时立即失败，不回退到本地空库。
    const db = await openStorage({
      storage: options.storage ?? 'postgres',
      ...(options.dbFile !== undefined ? { file: options.dbFile } : {}),
      ...(options.databaseUrl !== undefined ? { url: options.databaseUrl } : {}),
      ...(options.poolMax !== undefined ? { poolMax: options.poolMax } : {}),
      ...(options.statementTimeoutMs !== undefined ? { statementTimeoutMs: options.statementTimeoutMs } : {}),
    });
    await migrate(db);
    const server = new WorldServer(db, options);
    await server.activity.configure(options.activityPeriod);
    await server.init();
    return server;
  }

  /** 迁移之后的一次性初始化：建系统身份、默认客厅与大厅，读上次健康心跳。 */
  private async init(): Promise<void> {
    if (this.identityAuthority) await enableGlobalIdentity(this.db);
    await this.ensureDefaultRoom();
    await this.coo.checkCapacityWarning();
    const healthy = await this.db.prepare("SELECT value FROM meta WHERE key = 'last_healthy_at'").get() as
      { value?: string } | undefined;
    const lastHealthyAt = Number(healthy?.value ?? '');
    if (Number.isFinite(lastHealthyAt) && lastHealthyAt > 0) this.recovery.lastHealthyAt = lastHealthyAt;
  }

  get url(): string {
    return this.baseUrl;
  }

  get dbHandle(): Db {
    return this.db;
  }

  /** 断开套接字不会取消异步处理，按任务完成时间归还数据库使用权。 */
  track(task: Promise<unknown>, response?: ServerResponse): void {
    this.pending.set(task, response);
    const done = () => this.pending.delete(task);
    void task.then(done, done);
  }

  async listen(): Promise<{ url: string; host: string; port: number }> {
    // 先把所有有未结束牌局的客厅建出来：恢复要在开始接请求之前完成。
    await this.images?.store.initialize();
    await this.recoverOpenTables();
    const makeServer = (): Server => createServer((req, res) => {
      // 已建立的 keep-alive 连接在停止监听后仍可能送来下一条请求。
      if (this.closing) {
        res.setHeader('connection', 'close');
        json(res, 503, { error: '会馆正在关闭，请稍后重试' });
        return;
      }
      const request = this.handle(req, res).catch((error: unknown) => {
        if (res.headersSent) {
          try { res.end(); } catch { /* 已断开 */ }
          return;
        }
        const status = statusOf(error);
        if (status >= 500) console.error('parlor: 请求失败', { method: req.method, url: req.url?.split('?')[0], error: messageOf(error) });
        if (res.destroyed || req.socket.destroyed) return;
        const code = error instanceof HostError || error instanceof RoomSeatError ? error.code : undefined;
        if (code === 'rate_limited') res.setHeader('Retry-After', String(error instanceof HostError ? error.retryAfterSeconds ?? 1 : 1));
        const message = status === 500 && !(error instanceof HttpError) ? '会馆暂时无法处理请求' : messageOf(error);
        json(res, status, {
          error: message,
          ...(code === 'already_seated' || code === 'rate_limited' ? { code } : {}),
          ...(error instanceof StaleRevisionError
            ? { code: 'stale_revision', tableId: error.tableId, currentRevision: error.currentRevision } : {}),
        });
      });
      this.track(request, res);
    });
    const bind = (): Promise<number> => new Promise<number>((resolve, reject) => {
      const server = this.server!;
      const onError = (error: unknown): void => reject(error);
      server.once('error', onError);
      server.listen(this.port, this.hostName, () => {
        server.removeListener('error', onError);
        resolve((server.address() as AddressInfo).port);
      });
    });
    let assigned = 0;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      this.server = makeServer();
      assigned = await bind();
      // 端口 0 由系统分配，偶尔会落到 fetch 规范禁用的端口（undici 直接报 bad port）。
      // 这时换一个：只在「让系统分配」时有这个问题，生产固定端口不会走这条。
      if (this.port !== 0 || !isBlockedPort(assigned)) break;
      const server = this.server;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const address = this.server!.address() as AddressInfo;
    const host = this.hostName === '0.0.0.0' || this.hostName === '::' ? '127.0.0.1' : this.hostName;
    this.baseUrl = `http://${host}:${address.port}`;
    // 定时器回调是异步的：统一吞掉拒绝并打日志，别让一次库错误变成 unhandled rejection。
    this.pumpTimer = setInterval(() => {
      void this.sseHub.pump().catch((error) => { console.error('parlor: 推送循环出错', error); });
    }, 400);
    this.pumpTimer.unref?.();
    // 时钟不再每秒空转：睡到「下一次要推进的时刻」。动作提交后会 poke 一次，
    // 所以新产生的更早截止不会等满这一觉。
    this.scheduleClock(this.now());
    // 健康心跳：只反映「进程和数据库都能写」。有未结束牌局时每 5 秒一次。
    this.heartbeatTimer = setInterval(() => {
      this.track(this.heartbeat().catch(error => console.error('parlor: 健康心跳写入失败', error)));
    }, 5_000);
    this.heartbeatTimer.unref?.();
    await this.heartbeat(true);
    // 离线席位清理（真人 + Coo）：每 5 分钟一次；刚启动 10 秒先扫一遍（这时还没有 SSE）。
    const maintain = () => {
      this.track(this.runLifecycle().catch(error => console.error('parlor: 生命周期维护失败', error)));
      this.track(this.releaseOfflineSeats().catch(error => console.error('parlor: 离线席位清理失败', error)));
    };
    this.janitorTimer = setInterval(maintain, 5 * 60_000);
    this.janitorTimer.unref?.();
    this.janitorFirstTimer = setTimeout(maintain, 10_000);
    this.janitorFirstTimer.unref?.();
    return { url: this.baseUrl, host: this.hostName, port: address.port };
  }

  close(): Promise<void> {
    return this.shutdown ??= this.drainAndClose();
  }

  private async drainAndClose(): Promise<void> {
    this.closing = true;
    const server = this.server;
    const stopped = server && new Promise<void>(resolve => {
      // 正常请求有两秒送完回执。只强制断开超时的连接，不提前结束仍在使用的连接池。
      const force = setTimeout(() => server.closeAllConnections(), 2_000);
      server.close(() => { clearTimeout(force); resolve(); });
    });
    this.sseHub.beginClose();
    for (const response of this.pending.values()) {
      if (response && !response.headersSent) response.shouldKeepAlive = false;
    }
    if (this.pumpTimer) clearInterval(this.pumpTimer);
    this.pumpTimer = undefined;
    if (this.clockTimer) clearTimeout(this.clockTimer);
    this.clockTimer = undefined;
    this.clockAt = 0;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    if (this.janitorTimer) clearInterval(this.janitorTimer);
    this.janitorTimer = undefined;
    if (this.janitorFirstTimer) clearTimeout(this.janitorFirstTimer);
    this.janitorFirstTimer = undefined;
    this.archiveRelay.close();
    this.sseHub.closeAll();
    await stopped;
    this.server = undefined;
    // 已断开的请求仍会继续查库，也可能派生超出响应期限的快照预读。
    while (this.pending.size) await Promise.allSettled(this.pending.keys());
    while (this.sseHub.isPumping || this.clocking) await new Promise(resolve => setTimeout(resolve, 20));
    // 正常退出：把准确停止时刻记下来，下次启动算停机时长才有意义。
    try { await this.heartbeat(true); } catch { /* 库可能已经坏了 */ }
    this.hosts.clear();
    this.hostTouchedAt.clear();
    this.hostPending.clear();
    await this.db.close();
  }

  // hosts/bootstrap
  private ensureDefaultRoom = ensureDefaultRoom;
  ensureHall = ensureHall;
  guestRoom = guestRoom;

  /** 大厅 id：init() 里一定建过，之后同步读（老调用方把它当属性用）。 */
  get hallId(): string {
    return this.hallIdValue;
  }

  /** 当前缓存在内存里的 RoomHost 数量（便于运维与测试观测）。 */
  get cachedHostCount(): number {
    return this.hosts.size;
  }

  host(roomId: string): Promise<RoomHost> {
    const existing = this.hosts.get(roomId);
    if (existing) {
      this.hostTouchedAt.set(roomId, this.now());
      return Promise.resolve(existing);
    }
    const pending = this.hostPending.get(roomId);
    if (pending) return pending;
    const created = RoomHost.create(this.db, roomId, {
      now: this.now,
      ...(this.tableTurnMs !== undefined ? { turnMs: this.tableTurnMs } : {}),
      recovery: this.recovery,
      onCommit: (id: string) => this.sseHub.markDirty(id),
      onTableResult: game => this.ratingBoards.invalidate(game),
      checkPublicChatRate: cooId => {
        if (!this.publicChatRates.take(cooId, this.now())) {
          throw new HttpError(429, '客厅发言太频繁，请稍后再说（每小时最多 120 条）');
        }
      },
    }).then((host) => {
      this.hosts.set(roomId, host);
      this.hostTouchedAt.set(roomId, this.now());
      this.hostPending.delete(roomId);
      return host;
    }, (error: unknown) => {
      // 恢复失败不留下坏缓存：下一个请求重试一次。
      this.hostPending.delete(roomId);
      throw error;
    });
    this.hostPending.set(roomId, created);
    return created;
  }

  /** 淘汰长时间无席位、无未结束牌局且无 SSE 连接的 RoomHost 缓存，防止内存随房间数单调增长。 */
  async evictIdleHosts(now = this.now(), activeRooms?: ReadonlySet<string>): Promise<number> {
    if (this.hostIdleEvictMs <= 0 || this.hosts.size === 0) return 0;
    let active = activeRooms;
    if (!active) {
      const occupied = await this.db.prepare(
        'SELECT DISTINCT room_id FROM room_seats WHERE released_at IS NULL',
      ).all() as { room_id: string }[];
      const tables = await this.db.prepare(
        "SELECT DISTINCT room_id FROM tables WHERE status IN ('open','bidding','playing')",
      ).all() as { room_id: string }[];
      active = new Set([...occupied, ...tables].map(row => row.room_id));
    }
    let evicted = 0;
    for (const id of [...this.hosts.keys()]) {
      if (active.has(id) || this.sseHub.hasRoom(id) || this.hostPending.has(id)) continue;
      const touched = this.hostTouchedAt.get(id) ?? 0;
      if (now - touched < this.hostIdleEvictMs) continue;
      this.hosts.delete(id);
      this.hostTouchedAt.delete(id);
      evicted += 1;
    }
    return evicted;
  }

  // routes/access
  assertRoomEntry = assertRoomEntry;
  roomManager = roomManager;

  // hosts/clock
  private recoverOpenTables = recoverOpenTables;
  private heartbeat = heartbeat;
  scheduleClock = scheduleClock;
  pokeClock: OmitThisParameter<typeof pokeClock> = pokeClock;
  tickClock = tickClock;
  runLifecycle: OmitThisParameter<typeof runLifecycle> = runLifecycle;
  releaseEndedWebSeats: OmitThisParameter<typeof releaseEndedWebSeats> = releaseEndedWebSeats;
  logoutWebPlayer = logoutWebPlayer;
  releaseOfflineSeats: OmitThisParameter<typeof releaseOfflineSeats> = releaseOfflineSeats;

  // routes/auth
  audienceUrl = audienceUrl;
  authorityUrl = authorityUrl;
  private identityRoute = identityRoute;
  private prepareIdentity = prepareIdentity;
  cooAuth = cooAuth;
  identify = identify;
  cooOrSeat = cooOrSeat;
  private supportActor = supportActor;
  private activityActor = activityActor;
  leaveOwnSeat = leaveOwnSeat;
  seatAuth = seatAuth;
  checkInvite = checkInvite;
  checkOperator = checkOperator;
  checkWebRate = checkWebRate;
  requestIpRateKey = requestIpRateKey;
  ensureAccount = ensureAccount;
  desktopParent = desktopParent;
  webCookie = webCookie;
  requireWebPost = requireWebPost;
  parentRouteContext = parentRouteContext;

  // routes/entry
  acquireRoomSnapshot = acquireRoomSnapshot;
  private waitForRoomSnapshot = waitForRoomSnapshot;
  releaseRoomSnapshot = releaseRoomSnapshot;
  tryWebEntryPreview = tryWebEntryPreview;
  private webPlayerRoute = webPlayerRoute;

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    if (method === 'GET' && (url.pathname === '/v1/room' || /^\/v1\/rooms\/[^/]+\/room$/.test(url.pathname))) {
      // 完整快照含整厅席位和多轮查询，认证前限并发，给公聊等请求留出连接。
      if (await this.waitForRoomSnapshot(res)) {
        try {
          if (!res.destroyed && !req.socket.destroyed) await this.route(req, res, url, method);
        } finally {
          this.releaseRoomSnapshot();
        }
        return;
      }
      if (res.destroyed || req.socket.destroyed) return;
      res.setHeader('Cache-Control', 'private, no-store');
      throw new HostError('rate_limited', '客厅快照请求较多，请稍后重试');
    }
    if (method !== 'GET' || !['/v1/people', '/v1/dm', '/v1/dm/threads'].includes(url.pathname)) {
      return this.route(req, res, url, method);
    }

    res.setHeader('cache-control', 'private, no-store');
    // 搜人先占独立名额，再验通行证或席位，避免认证查询也挤进共享 PG 池。
    if (this.peopleInFlight >= this.expensiveReadConcurrency) {
      throw new HttpError(429, '搜人请求较多，请稍后再试');
    }
    this.peopleInFlight++;
    try {
      await this.route(req, res, url, method);
    } finally {
      this.peopleInFlight--;
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<void> {
    if (url.pathname.startsWith('/v1/identity/')) {
      await this.identityRoute(req, res, url.pathname, method); return;
    }
    if (headerValue(req, GLOBAL_HEADER)) await this.prepareIdentity(req);
    // HEAD 与 GET 同状态、同响应头，只是不带正文（Node 对 HEAD 会自动丢掉 write 出去的内容）。
    if ((method === 'GET' || method === 'HEAD') && this.serveWeb(url.pathname, req, res)) return;
    if (url.pathname.startsWith('/v1/web/')) {
      await this.webPlayerRoute(req, res, url, method);
      return;
    }
    const token = bearer(req);
    const webSeat = isWebSeatToken(token);
    const webSession = webSeat ? await this.webPlayers.seatSession(hashSeatToken(token)) : undefined;
    if (webSeat) {
      if (!webSession) throw new HttpError(401, '网页会话已失效，请重新进入会馆');
      if (method === 'POST' && (url.pathname === '/v1/join' || /^\/v1\/rooms\/[^/]+\/join$/.test(url.pathname))) {
        throw new HttpError(403, '请从网页入口入场');
      }
      if (webSession.guest_room_id && method !== 'GET' && method !== 'HEAD') {
        const room = '/v1/rooms/' + webSession.guest_room_id;
        if (method !== 'POST' || (!GUEST_WRITE_PATHS.has(url.pathname)
          && url.pathname !== room + '/action' && url.pathname !== room + '/leave')) {
          throw new HttpError(403, '游客只能在获邀客厅试玩，暂不能使用此操作');
        }
      }
    }

    if (isStoryPath(url.pathname)) {
      return serveStoryRoute(req, res, url, {
        story: this.story,
        images: this.images,
        presence: this.storyPresence,
        cooOrSeat: () => this.cooOrSeat(req),
        parentCooId: async () => (await this.parentSession(req)).account.cooId,
        actorName: async (id) => (await activeSeatForCoo(this.db, id))?.name || await this.coo.cooDisplayName(id) || '茶客',
        pokeClock: () => this.pokeClock(),
      });
    }

    if (url.pathname.startsWith('/v1/activity/')) {
      await serveActivityRoute(req, res, url, {
        activity: this.activity,
        actor: () => this.activityActor(req, url.searchParams.get('as') === 'parent'),
        checkHallRate: () => this.checkWebRate(this.activityHallRates, this.requestIpRateKey(req)),
        checkWriter: actor => {
          if (actor.role === 'parent') this.requireWebPost(req);
        },
        checkFeedbackRate: key => this.checkWebRate(this.activityFeedbackRates, key),
        checkOperator: () => this.checkOperator(req),
        now: this.now,
      });
      return;
    }

    if (url.pathname.startsWith('/v1/divination/')) {
      if (!this.divinationAvailable) throw new HttpError(404, '当前茶馆未开放问卦阁');
      await serveDivinationRoute(req, res, url.pathname.slice('/v1/divination/'.length), {
        db: this.db,
        coo: this.coo,
        webPlayers: this.webPlayers,
        divination: this.divination,
        hallId: this.hallId,
        cookieOf,
        host: (roomId) => this.host(roomId),
        ensurePlayerCoo: (account, requested) => this.ensurePlayerCoo(account, requested),
      }, url.searchParams.get('coins') === '1');
      return;
    }

    if (url.pathname.startsWith('/v1/support/')) {
      await serveSupportRoute(req, res, url, method, {
        db: this.db,
        now: this.now,
        recruitSnapshot: this.recruitSnapshot,
        story: this.story,
        cooOrSeat: (r) => this.cooOrSeat(r),
        supportActor: (r, u) => this.supportActor(r, u),
        personInfo: (cooId) => this.dm.personInfo(cooId),
        requireWebPost: (r) => this.requireWebPost(r),
        checkOperator: (r) => this.checkOperator(r),
      });
      return;
    }

    if (method === 'GET' && url.pathname === '/healthz') {
      const room = await getRoom(this.db, this.defaultRoomId);
      json(res, 200, {
        ok: true,
        room: this.defaultRoomId,
        version: PACKAGE_VERSION,
        protocol: 2,
        storage: 'postgres',
        uptimeSeconds: Math.floor((performance.now() - this.startedAt) / 1000),
        capabilities: [ARCHIVE_CAPABILITY,'seat-location-v1','personal-history-v1','room-lifecycle-v1','promises-disabled','storyteller-v1', ACTIVITY_HALL_CAPABILITY,
          COO_SELF_TABLE_CAPABILITY,
          ...(this.images ? [STORY_IMAGE_CAPABILITY] : []),
          ...(this.divinationAvailable ? [DIVINATION_CAPABILITY] : [])],
        ...(this.identityAuthority ? { globalIdentity: { authority: this.authorityUrl(), audience: this.audienceUrl() } } : {}),
        guestJoin: this.allowGuestJoin,
        offlineReleaseHours: this.offlineReleaseMs / 3_600_000,
        cooOfflineReleaseHours: this.cooOfflineReleaseMs / 3_600_000,
        hall: (await this.ensureHall()).id,
        rooms: (await listRooms(this.db, { kind: 'room' })).length,
        seats: room ? (await activeSeats(this.db, room.id)).filter((seat) => seat.kind !== 'observer').length : 0,
        // 能力发现：客户端按这些字段决定用哪套接口。
        tablesV2: true,
        durableActions: true,
        roomInvitesV1: true,
        maxTablesPerRoom: 10,
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/v1/parent/archive') {
      res.setHeader('cache-control', 'private, no-store');
      this.requireWebPost(req);
      const body = await readJson(req);
      const session = await this.parentSession(req);
      const child = session.account.cooId;
      if (body.accountId !== session.account.id) throw new HttpError(403, '家长身份已切换');
      if (this.closing) { json(res, 503, { error: '会馆正在关闭' }); return; }
      const result = await this.archiveRelay.request(child, body.query, res);
      if (res.destroyed) return;
      const current = await this.parentSession(req);
      if (current.sessionId !== session.sessionId || current.account.cooId !== child) throw new HttpError(403, '家长身份已切换');
      json(res, 200, result);
      return;
    }
    if (url.pathname.startsWith('/v1/parent/')) {
      if (await serveParentRoute(req, res, url, method, this.parentRouteContext())) return;
    }
    // 先同步选择路由，避免等无关的异步处理器时丢失已经开始上传的请求体。
    const group = url.pathname.split('/')[2];
    if (group === 'me' || group === 'mail') {
      if (await serveMeRoute(req, res, url, method, this)) return;
    } else if (group === 'dm' || group === 'people') {
      if (await serveDmRoute(req, res, url, method, this)) return;
    } else if (['hall', 'table-entry', 'invite', 'join', 'player', 'global', 'owner'].includes(group)) {
      if (await serveHallRoute(req, res, url, method, this, webSeat, webSession?.guest_room_id)) return;
    }
    const route = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/(join|leave|switch|room|table|games|gifts|history|action|mail|stream|replay|table-log)$/);
    if (route) {
      const roomId = route[1];
      const action = route[2];
      await this.roomRoute(req, res, url, roomId, action, method);
      return;
    }
    if ((group === 'rooms' || group === 'invitations') && await serveRoomsRoute(req, res, url, method, this)) return;
    const alias = url.pathname.match(/^\/v1\/(room|table|games|history|action|mail|stream|replay)$/);
    if (alias) {
      await this.roomRoute(req, res, url, this.defaultRoomId, alias[1], method);
      return;
    }

    throw new HttpError(404, '没有这个地址');
  }

  // routes/dm
  private checkDmRate = checkDmRate;
  peopleLookupActor = peopleLookupActor;

  // routes/room-actions
  roomRoute = roomRoute;

  // routes/me
  mailPage = mailPage;

  // routes/auth
  checkParentKeyRate = checkParentKeyRate;
  checkOwnerKeyVerifyRate = checkOwnerKeyVerifyRate;
  parentCookie = parentCookie;
  clearParentCookie = clearParentCookie;
  parentSession = parentSession;

  // routes/hall
  resolveInviteTarget = resolveInviteTarget;
  enterPlayerRoom = enterPlayerRoom;
  ensurePlayerCoo = ensurePlayerCoo;
  defaultPlayerName = defaultPlayerName;

  /** 每小时按各类数据的保留期清理一次。 */
  async pruneEvents(now: number): Promise<void> {
    await this.story.prune(now);
    await this.images?.store.sweep(() => this.story.imageReferences()).catch(error => console.warn('parlor: 清理插图失败', error));
    await pruneGatewayData(this.db, now);
  }

  // routes/hall
  checkInviteRate = checkInviteRate;

  // routes/web
  private serveWeb = serveWeb;
  serveOriginFile = serveOriginFile;
  sendWeb = sendWeb;
}

/** 模块间共用同一个实例，调用方只看原有公开接口。 */
export type WorldServerContext = WorldServer;
type PublicWorldServer = Pick<WorldServer,
  'url' | 'dbHandle' | 'listen' | 'close' | 'hallId' | 'cachedHostCount' | 'evictIdleHosts' |
  'pokeClock' | 'runLifecycle' | 'releaseEndedWebSeats' | 'releaseOfflineSeats'
>;
const PublicWorldServer: { create(options?: WorldServerOptions): Promise<PublicWorldServer> } = WorldServer;
export { PublicWorldServer as WorldServer };
