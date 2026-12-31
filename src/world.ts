import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { EventOrigin, StoragePart, ToolOutcome, World, WorldHost, WorldLamp } from 'cortico/core/types.ts';
import { nowIso } from 'cortico/core/util.ts';
import type { WorldContext } from 'cortico/world.ts';
import { DEFAULT_INVITE_CODE, DEFAULT_ROOM_ID, DEFAULT_SERVER_URL, type ParlorConfigSection } from './config.ts';
import { ActivitySurveyFlow } from './client/activity-survey-session.ts';
import { ParlorClient, ParlorHttpError } from './client/client.ts';
import { messageOf } from './protocol/error-message.ts';
import { identityOrigin } from './protocol/identity-protocol.ts';
import { Startup, once, type StartupCall } from './world/startup.ts';
import { IDENTITY_FILE, loadOrCreateIdentity, saveIdentity, type CooIdentity } from './client/identity.ts';
import { MAX_DISPLAY_NAME, normalizeNameText, truncateDisplayName } from './protocol/name-length.ts';
import { ParlorServer } from './local-server/server.ts';
import { AmbientWakeBudget } from './wake-budget.ts';
import { LocalHistory } from './local-history.ts';
import { serveArchive } from './archive-responder.ts';
import {
  PRIVATE_ROOM_ENTRY_DENIED, WAKE_TIERS, isAddressed, isRoomId, type ActionResponse, type JoinRequest, type JoinResponse,
  type RecruitTableHint, type RoomEvent, type RoomSnapshot, type Seat, type SelfTableState,
} from './protocol/protocol.ts';
import { PendingMessages, formatActionReceipt } from './world-render.ts';
import { cursorStoragePart, identityStoragePart, roomStoragePart } from './world-storage.ts';
import {
  INVITE_SECRET, LOCAL_INVITE_SECRET, SEAT_SECRET, GUEST_JOIN_SECRET, CURRENT_ROOM_SECRET,
  CURSOR_NAME, ROOM_NAME, DIGEST_MS, LINK_GAP_MS, isSeatConflict, retryOnRateLimit, historySeatKey,
} from './world/support.ts';
import {
  tools, groupOperation, operationTools, supportRequest, readNews, look, formatSnapshot, say,
  tableSay, whisper, sendGift, eatGift, readGifts, readMail, readLedger,
  readAccountHistory, syncLocation, readReplay, ledgerTime, ledgerDay, setTier,
} from './world/tools.ts';
import { webUi, accountPanel, saveSeatName } from './world/webui.ts';
import {
  queueOwnerKeyRepair, ensureOwnerKey, rotateCooldownLeft, ownerKeyIssuer, ownerKeyBinding,
  adoptStoredOwnerKey, storeOwnerKey, rotateOwnerKey,
} from './world/owner-key.ts';
import {
  applySnapshot, applyFocusState, acceptTableState, scheduleFocusRefresh, refreshFocus,
  onRoomEvent, flushDigest, scheduleAmbient, flushAmbient, flushFocus, pushDirect,
  discardQueuedRoomChat, clearPendingMessages, pushWake, collapseRecruit, recruitSignalsOf,
  rememberRecruit, peekRecruitHint, render, reconcileTier, pollInbox, armStoryHint,
  pollLegacyAnnouncements, pushAnnouncements, pushNews, absorbRecruit, recruitLine,
} from './world/wake-pipeline.ts';
import {
  historyStore, historyWrite, historyFailure, archiveId, onEventsSettled, recordHistoryEvent,
  scheduleHistorySync, scheduleMailHistorySync, syncMailHistory, syncHistory, fetchStoryImage,
  syncStories, scheduleStoryNotice, checkStoryNotice, storyView, storyAction, syncRoomHistory,
} from './world/history-sync.ts';
import {
  rooms, visitRoom, visitFromOutside, leaveRoom, clearLeftSeat, listOwnedRooms, manageRoom,
  createRoom, invite, answerInvite, switchToRoom, roomArg, needMultiRoom, roomLabel,
} from './world/room-tools.ts';
import {
  openTable, tableRecruitments, setTableDiscovery, joinTable, enterSharedTable, gameInfo,
  genericGameAct, gameAct, tableRequest, tableView,
} from './world/table-tools.ts';

export { PARLOR_TOOL_DECLS } from './tool-contract.ts';

class ParlorWorld implements World {
  readonly id = 'parlor';

  readonly ctx: WorldContext<ParlorConfigSection>;
  private readonly cursorFile: string;
  readonly identityFile: string;
  identity?: CooIdentity;
  host?: WorldHost;
  server?: ParlorServer;
  client?: ParlorClient;
  readonly activityByRole = new Map<string, ActivitySurveyFlow>();
  baseUrl = '';
  inviteCode = '';
  token = '';
  voluntarilyLeft = false;
  ownerToken = '';
  savingSeatName = false;
  /** 这次启动已经确认本机那把钥匙失效（服务端回 401）；重连入座时别又从 .env 里把它捡回面板。 */
  ownerKeyDead = false;
  /** 后台补钥匙：连上就能收消息，不等它；stop 之后只把已经拿到的新钥匙落盘，不再推事件。 */
  ownerKeyTask?: Promise<void>;
  seat?: Seat;
  /** 当前客厅；普通聊、牌桌与所有默认动作都落在它上面。 */
  currentRoom = '';
  /** 对面是不是多客厅网关；旧单客厅服务器只认 /v1/... 别名。 */
  multiRoom = false;
  lastSeq = 0;
  /** SSE 回退后，先前发出的请求不能再更新当前桌面。 */
  roomCursorEpoch = 0;
  /** 每个客厅上次读到的游标；回到客厅/重启时用它续读。 */
  cursors: Record<string, number> = {};
  mailUnread = 0;
  /** 专注 B：坐在未结束的牌桌上时，客厅普通聊只攒不叫。 */
  focused = false;
  /** 我在哪张桌上、看到的是哪一版；多桌时动作靠这两个字段选桌与防迟到。 */
  myTableId?: string;
  myTableGame?: string;
  /** 换厅期间先收掉旧流，再使用新身份建流；同时挡住另一笔换厅/匹配。 */
  switchingRoom = false;
  myTableRevision?: number;
  /** 桌面版本对应的事件游标；慢快照和断线补发不能把它退回上一手。 */
  tableStateCursor?: { room: string; seat: string; seq: number };
  focusRefresh?: {
    client: ParlorClient; token: string; room: string; seat: string; signal?: AbortSignal;
    epoch: number; pending: boolean;
  };
  readonly isOrdinaryRoomChat = (event: RoomEvent): boolean =>
    event.type === 'parlor.say' && !isAddressed(event, this.seat?.id ?? '');
  readonly focusBacklog = new PendingMessages(this.isOrdinaryRoomChat);
  abort?: AbortController;
  private startup?: Startup;
  private startupError = '';
  private connected = false;
  private streamOffline = false;
  get connectionProblem(): string {
    if (this.stopped) return '茶室已停用';
    if (this.startupError) return this.startupError;
    if (this.connected) return '';
    return this.startup?.hint || '';
  }

  get connectionLamp(): WorldLamp {
    const reconnecting = this.streamOffline && !this.voluntarilyLeft;
    const state = this.stopped || !this.startup ? 'offline'
      : this.startupError ? 'error'
      : !this.connected || reconnecting ? 'loading' : 'online';
    const hint = this.connectionProblem || (!this.startup ? '未连接' : reconnecting ? '消息连接已断开，正在重连' : '已连接');
    return { label: '茶室', state, hint };
  }
  streamTask?: Promise<void>;
  enteringTable = false;
  private digestTimer?: NodeJS.Timeout;
  readonly pending = new PendingMessages(this.isOrdinaryRoomChat);
  readonly tableChat = new PendingMessages(this.isOrdinaryRoomChat);
  readonly ambientBudget = new AmbientWakeBudget();
  ambientTimer?: NodeJS.Timeout;
  tableChatTimer?: NodeJS.Timeout;
  stopped = false;
  private supportTimer?: NodeJS.Timeout;
  supportBusy = false;
  announcementVersion = '';
  /** 探测过一次 404 就记住：回退到 0.38.0 之后每轮直接走旧公告接口，不再先撞一次。 */
  inboxMissing = false;
  /** 上次探测失败的时刻；服务器升上来之后最多 10 分钟重新试一次，别永久锁在旧通道。 */
  inboxProbeAt = 0;
  seenAnnouncements: string[] = [];
  /** 新闻复合游标：同一毫秒多条时按 id 继续比较，不会重复也不会漏。 */
  newsCursor: { publishAt: number; id: string } = { publishAt: 0, id: '' };
  /** 还没搭出去的招募提示；投递成功即清空，首版没有单独兜底推送。 */
  recruitHint?: { fetchedAt: number; tables: RecruitTableHint[] };
  /** 同桌按已投递版本去重。跨桌只折叠确实发过加入或招募提示的桌。 */
  readonly hintedRecruits = new Map<string, { version: number; advertised: boolean }>();
  readonly closedRecruitTables = new Set<string>();
  history?: LocalHistory;
  // 档案属于当前身份，退厅或换厅只结束房间事件流。
  historyAbort?: AbortController;
  private startupRoom?: { id: string; name: string };
  historyTimer?: NodeJS.Timeout;
  mailHistoryTimer?: NodeJS.Timeout;
  mailHistoryTask?: Promise<void>;
  mailHistoryRetryMs = 0;
  mailHistoryError = '';
  storyNoticeTimer?: NodeJS.Timeout;
  storyNoticeTask?: Promise<void>;
  storyNoticeRefreshPending = false;
  storyNoticeRetryMs = 0;
  storyHintPending?: { roundId: string; token: string };
  lastStoryHint?: { cooId: string; roundId: string };
  private cursorTimer?: NodeJS.Timeout;
  historyTask?: Promise<void>;
  historySyncUnsupported = false;
  historyError = '';
  readonly historySeats = new Set<string>();
  historySeatsReady = false;
  readonly historyRooms = new Set<string>();
  /** 访客入口由运营者在部署 .env 里控制；默认关。 */
  readonly allowGuestJoin: boolean;

  constructor(ctx: WorldContext<ParlorConfigSection>) {
    this.ctx = ctx;
    this.cursorFile = join(ctx.dataDir, CURSOR_NAME);
    this.identityFile = join(ctx.dataDir, IDENTITY_FILE);
    const flag = ctx.secret(GUEST_JOIN_SECRET).trim().toLowerCase();
    this.allowGuestJoin = ['1', 'true', 'yes', 'on'].includes(flag);
  }

  envPromptVars(): Record<string, string> {
    const cfg = this.ctx.cfg;
    const room = this.currentRoom || cfg.room || DEFAULT_ROOM_ID;
    const tier = this.seat?.tier;
    return {
      'parlor.room': this.voluntarilyLeft ? '未入座' : isRoomId(room) ? room : '请查询当前客厅',
      // 服务器返回的实际显示名走外部事件或查询结果，不进 system 前缀。
      'parlor.seat': this.baseSeatName(),
      'parlor.tier': tier && WAKE_TIERS.includes(tier) ? tier : cfg.wakeTier,
      'parlor.address': this.baseUrl || '（未连接）',
      'parlor.focus': this.focused ? '专注牌桌' : '普通',
    };
  }

  // tools
  tools: OmitThisParameter<typeof tools> = tools;
  groupOperation = groupOperation;
  operationTools = operationTools;

  // webui
  webUi: OmitThisParameter<typeof webUi> = webUi;

  async start(host: WorldHost): Promise<void> {
    this.stopped = false;
    this.connected = false;
    this.streamOffline = false;
    this.startupError = '';
    this.ownerKeyDead = false;
    this.host = host;
    this.historyAbort?.abort();
    this.historyAbort = undefined;
    this.startupRoom = undefined;
    this.history?.close(); this.history = undefined;
    this.historySeatsReady = false;
    this.historySeats.clear(); this.historyRooms.clear(); this.historyError = '';
    this.historySyncUnsupported = false;
    this.mailHistoryRetryMs = 0;
    this.mailHistoryError = '';
    const startup = this.startup = new Startup(!!this.ctx.cfg.serverUrl.trim());
    await startup.start(async () => {
      await this.connect(startup);
      startup.signal.throwIfAborted();
      await this.activate(host);
    }, error => {
      this.startupError = `茶室连接失败，已停止重试。请检查设置并重新启用。\n${messageOf(error)}`;
      void this.reportLink('internal', this.startupError);
    });
  }

  private async activate(host: WorldHost): Promise<void> {
    // connect 可能修复/重建身份；写入必须使用连接后实际的孩子身份。
    this.history?.close();
    this.history = new LocalHistory(this.ctx.dataDir,
      this.ctx.cfg.serverUrl.trim().replace(/\/+$/, '') || 'self', this.identity!.cooId);
    this.connected = true;
    this.historyAbort = new AbortController();
    if (this.ctx.cfg.parentArchive === true && this.multiRoom && this.client?.archiveSupported) {
      const url = new URL(this.baseUrl);
      if (url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        void serveArchive(this.client, this.history, this.historyAbort.signal);
      }
    }
    this.saveStartupRoom();
    if (this.seat) this.historySeats.add(historySeatKey(this.currentRoom, this.seat.id));
    if (this.currentRoom) this.historyRooms.add(this.currentRoom);
    this.scheduleHistorySync();
    this.digestTimer = setInterval(() => { void this.flushDigest(); }, DIGEST_MS);
    this.digestTimer.unref?.();
    if (this.token) this.streamTask = this.runStream();
    // 补钥匙放后台：复用席位时连上就能收消息，不该为一把钥匙多等一次轮换。
    this.queueOwnerKeyRepair();
    if (this.multiRoom) {
      this.supportTimer = setInterval(() => { void this.pollInbox(); }, 60_000);
      this.supportTimer.unref?.();
      void this.pollInbox();
    }
    await host.pushEvent({
      type: 'parlor.started',
      ts: nowIso(this.ctx.timezone),
      source: this.id,
      origin: 'external',
      senderKey: this.id,
      text: this.voluntarilyLeft ? '会馆已连接，当前没有入座。要进厅请用 parlor_room 的 visit 操作。'
        : `客厅已连接。席位：${this.seat?.name ?? '未知'}${this.seat?.handle ? ` #${this.seat.handle}` : ''}${this.focused ? '（正在牌桌上：客厅闲聊只攒摘要）' : ''}。${this.mailUnread > 0 ? `信箱里有 ${this.mailUnread} 封未读，用 parlor_query {op:"mail"} 看。` : ''}`,
      meta: { room: this.currentRoom, seat: this.seat?.id, address: this.baseUrl },
    }, { trigger: 'flush' }).catch(() => {
      // 通知失败不会改变连接状态，也不能让已启动的消息流脱离宿主管理。
      host.log.warn('茶室已连接，启动通知写入失败');
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.startup?.cancel();
    this.abort?.abort();
    await this.startup?.task?.catch(() => {});
    if (this.cursorTimer) clearTimeout(this.cursorTimer);
    this.cursorTimer = undefined;
    if (this.connected) this.writeCursor();
    this.historyAbort?.abort();
    this.activityByRole.clear();
    this.storyHintPending = undefined;
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = undefined;
    if (this.mailHistoryTimer) clearTimeout(this.mailHistoryTimer);
    this.mailHistoryTimer = undefined;
    if (this.storyNoticeTimer) clearTimeout(this.storyNoticeTimer);
    this.storyNoticeTimer = undefined;
    if (this.supportTimer) clearInterval(this.supportTimer);
    this.supportTimer = undefined;
    this.clearPendingMessages();
    if (this.digestTimer) clearInterval(this.digestTimer);
    this.digestTimer = undefined;
    await this.streamTask?.catch(() => {});
    this.streamTask = undefined;
    // 补钥匙多半已经结束；没结束就最多等一秒——它拿到钥匙还要写回 .env，别在写一半时退出。
    if (this.ownerKeyTask) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.ownerKeyTask,
        new Promise<void>((done) => { timer = setTimeout(done, 1_000); }),
      ]);
      if (timer) clearTimeout(timer);
    }
    await Promise.all([this.historyTask, this.mailHistoryTask]);
    await this.storyNoticeTask;
    this.history?.close();
    await this.server?.close();
    this.server = undefined;
  }

  /** 入座用的名字：配置的席位名，留空用 bot 显示名。撞名加序号由服务器做。 */
  baseSeatName(configuredName = this.ctx.cfg.seatName): string {
    const name = normalizeNameText(configuredName.trim() || this.ctx.botName);
    return truncateDisplayName(name, MAX_DISPLAY_NAME);
  }

  // webui
  accountPanel = accountPanel;
  saveSeatName = saveSeatName;

  private async connect({ signal, call }: Startup): Promise<void> {
    const epoch = this.roomCursorEpoch;
    const cfg = this.ctx.cfg;
    const defaultRoom = cfg.room || DEFAULT_ROOM_ID;
    this.currentRoom = this.ctx.secret(CURRENT_ROOM_SECRET).trim() || defaultRoom;
    let baseUrl = cfg.serverUrl.trim().replace(/\/+$/, '');
    const configured = cfg.inviteCode.trim();
    const fromEnv = this.ctx.secret(INVITE_SECRET).trim();
    const customInvite = configured === DEFAULT_INVITE_CODE ? '' : configured;
    const publicGateway = URL.canParse(baseUrl) && new URL(baseUrl).href === `${DEFAULT_SERVER_URL}/`;
    let invite = customInvite || (publicGateway ? DEFAULT_INVITE_CODE : fromEnv || configured);

    if (!baseUrl) {
      const dataFile = this.roomFile();
      const localInvite = this.ctx.secret(LOCAL_INVITE_SECRET).trim();
      const savedInvite = [fromEnv, localInvite].find(code => code && code !== DEFAULT_INVITE_CODE);
      invite = customInvite || savedInvite || randomBytes(9).toString('base64url');
      // 单间服务器没有「大厅」这种东西（大厅是多客厅网关的目录，网页会按大厅画）；
      // 配置还是默认值时就叫 lobby，免得自己开的客厅在网页上显示成大厅。
      if (this.currentRoom === DEFAULT_ROOM_ID) this.currentRoom = 'lobby';
      if (!customInvite && !savedInvite) {
        try { this.ctx.storeSecret(LOCAL_INVITE_SECRET, invite); } catch { /* 假上下文或不可写 */ }
      }
      this.server = new ParlorServer({
        id: this.currentRoom,
        inviteCode: invite,
        maxSeats: cfg.maxSeats,
        dataFile,
        host: cfg.host,
        port: cfg.port,
      });
      const address = await this.server.listen();
      baseUrl = address.url;
    }

    this.baseUrl = baseUrl;
    this.inviteCode = invite;
    this.identity = loadOrCreateIdentity(this.identityFile);
    this.loadCursors(this.server ? this.currentRoom : defaultRoom);
    const stored = this.ctx.secret(SEAT_SECRET).trim();
    const missingInvite = '客厅：扩展设置里的「邀请码」是空的，部署 .env 里也没有 PARLOR_INVITE_CODE。连房主的客厅要填对方的邀请码；自己开客厅就留空让 World 生成。';
    if (!invite && !stored && !this.voluntarilyLeft) throw new Error(missingInvite);
    const client = new ParlorClient(baseUrl, this.identity);
    this.client = client;
    this.announcementVersion = '';
    try {
      const authority = this.server ? '' : identityOrigin(cfg.identityUrl || DEFAULT_SERVER_URL);
      if (!this.server) {
        identityOrigin(baseUrl);
        if (this.identity.authority && this.identity.authority !== authority) {
          throw new Error('已有身份属于另一统一身份服务，请保持原身份服务地址');
        }
      }
      this.multiRoom = !this.server && await call(() => client.initializeIdentity(
        authority, DEFAULT_INVITE_CODE, this.baseSeatName(), signal,
      ));
    } catch (error) {
      if (error instanceof Error && error.message === '已有身份属于另一统一身份服务，请保持原身份服务地址') {
        throw new Error(`已有身份属于另一统一身份服务（${this.identity.authority}）。要换到 ${cfg.identityUrl || DEFAULT_SERVER_URL}，请先停用客厅，删除本机身份文件 ${resolve(this.identityFile)}，再启用。删除后会生成新身份，不能自动取回原身份的席位、账本和私聊；原数据仍保留在原服务器。请先备份该文件，需要沿用原身份时保持原身份服务地址。`);
      }
      throw error;
    }
    this.voluntarilyLeft &&= this.multiRoom;
    if (this.voluntarilyLeft) {
      this.currentRoom = '';
      this.token = '';
      this.seat = undefined;
      this.ownerToken = this.adoptStoredOwnerKey();
      return;
    }
    if (stored) {
      let state: RoomSnapshot | SelfTableState | undefined;
      if (this.multiRoom) {
        try {
          const location = await call(() => client.location(stored, signal));
          if (location.room) this.currentRoom = location.room;
        } catch (error) {
          // 失效令牌仍走原来的快照检查与重新入场，旧网关可能没有定位接口。
          if (!(error instanceof ParlorHttpError) || ![401, 404, 405].includes(error.status)) throw error;
        }
      }
      try {
        state = await call(() => this.readStartupState(client, stored, signal));
      } catch (error) {
        // 令牌失效或那个客厅已经不在了：重新入场（当前客厅仍然有效时优先回它）。
        if (!(error instanceof ParlorHttpError) || (error.status !== 401 && error.status !== 404)) throw error;
      }
      if (state) {
        this.token = stored;
        this.seat = state.seat;
        try {
          await call(() => this.syncSeatName(client, signal));
          this.ownerToken = this.adoptStoredOwnerKey();
          this.applyStartupState(state, epoch);
          return;
        } catch (error) {
          // 改名退避期间旧席可能已被离线清理。仅旧令牌允许回到下面的正常入场流程一次。
          if (!this.multiRoom || !(error instanceof ParlorHttpError)
            || error.status !== 401 || error.message !== '席位令牌无效或已经离开') throw error;
          this.token = '';
          this.seat = undefined;
          const location = await call(() => client.location(undefined, signal));
          if (isRoomId(location.room)) this.currentRoom = location.room;
        }
      }
    }

    if (!invite) throw new Error(missingInvite);
    const waitForJoin = !stored && this.multiRoom && client.selfTableSupported
      && defaultRoom === DEFAULT_ROOM_ID && this.currentRoom === DEFAULT_ROOM_ID;
    await this.joinRoom(client, { signal, waitForJoin, call });
  }

  /** 用现有身份入座，返回旧网关的重连是否需要后台补读。 */
  async joinRoom(client: ParlorClient, { target, signal, deferSnapshot, waitForJoin, call = once }: {
    call?: StartupCall;
    target?: string; signal?: AbortSignal; deferSnapshot?: boolean; waitForJoin?: boolean;
  } = {}): Promise<boolean> {
    signal?.throwIfAborted();
    const request = { name: this.baseSeatName(), kind: 'pet' as const, tier: this.ctx.cfg.wakeTier };
    // 同一笔入座的队列限流次数跨网络重试累计。单厅不能定位，不重发结果未知的写请求。
    const join = (body: JoinRequest, room?: string) => retryOnRateLimit(
      () => call(async retrying => {
        if (retrying && !body.resumeSeatId) {
          const location = await client.locationBeforeJoinRetry(signal).catch(error => {
            // 定位失败不是入座被拒。保留 cause 供首连识别瞬时故障，不让 404 触发换厅。
            signal?.throwIfAborted();
            throw new Error(`暂时无法确认入座结果，已保留原客厅。定位失败：${messageOf(error)}`, { cause: error });
          });
          signal?.throwIfAborted();
          if (location?.seat && isRoomId(location.room)) {
            body = { ...request, resumeSeatId: location.seat.id };
            room = location.room;
          }
        }
        return client.join(this.inviteCode, body, room, signal);
      }, this.multiRoom ? 'retry' : 'once'),
      { signal, code: 'rate_limited', maxAttempts: body.waitForJoin ? 3 : 8 },
    );
    let joined: JoinResponse;
    let fallbackNotice: string | undefined;
    let recovered = false;
    try {
      if (target) joined = await join({ ...request, visit: true }, target);
      else ({ joined, fallbackNotice } = await this.joinConfiguredRoom(join, request, waitForJoin));
    } catch (error) {
      if (target || !this.multiRoom || !(error instanceof ParlorHttpError)) throw error;
      const missing = [403, 404].includes(error.status) && error.message === '目标客厅不存在';
      if (!isSeatConflict(error) && !missing) throw error;
      const location = await call(() => client.location(undefined, signal)).catch(() => null);
      signal?.throwIfAborted();
      if (!location || !isRoomId(location.room) || !location.seat?.id) throw error;
      joined = await join({ ...request, resumeSeatId: location.seat.id }, location.room);
      // 旧网关仍可迁厅，只在回包确认厅和席位都相同时报告找回原席。
      recovered = joined.room === location.room && joined.seat.id === location.seat.id;
      this.clearPendingMessages();
      this.focused = false;
    }
    const room = joined.room || this.currentRoom;
    const sameSeat = room === this.currentRoom && joined.seat.id === this.seat?.id;
    if (!sameSeat) {
      this.clearPendingMessages();
      this.focused = false;
      this.myTableId = this.myTableGame = undefined;
      this.myTableRevision = undefined;
      this.tableStateCursor = undefined;
      // 网关会按新席位的可见区间过滤补发，旧厅游标可能比整个目的厅的序号都大。
      if (this.multiRoom) this.lastSeq = 0;
    }
    this.currentRoom = room;
    this.token = joined.token;
    this.voluntarilyLeft = false;
    // 新网关首次建家长账户时给一次 ownerKey；旧服务器给的是每厅 ownerToken。
    // 已有账户再入座时，只使用已确认归属的钥匙。
    const issued = (joined.ownerKey ?? joined.ownerToken ?? '').trim();
    this.ownerToken = issued || this.adoptStoredOwnerKey();
    this.seat = joined.seat;
    if (issued) this.storeOwnerKey(issued, this.ownerKeyIssuer());
    try {
      this.ctx.storeSecret(SEAT_SECRET, joined.token);
    } catch { /* 假上下文或不可写 */ }
    if (target || fallbackNotice) this.writeCursor();
    const joinSeq = this.multiRoom && !sameSeat && typeof joined.joinSeq === 'number'
      && Number.isSafeInteger(joined.joinSeq) && joined.joinSeq > 0 ? joined.joinSeq : undefined;
    const deferLegacyRead = deferSnapshot === true && this.multiRoom && !sameSeat && !client.selfTableSupported;
    if (joinSeq !== undefined) {
      // 新席位尚未上桌，从入座回执接流，不等完整快照。
      this.lastSeq = joinSeq;
      this.mailUnread = joined.mailUnread ?? this.mailUnread;
    } else if (!deferLegacyRead) {
      const epoch = this.roomCursorEpoch;
      this.applyStartupState(await call(() => this.readStartupState(client, joined.token, signal)), epoch);
    }
    this.saveCursor();
    if (this.identity?.authority) saveIdentity(this.identityFile, this.identity);
    await call(() => this.syncSeatName(client, signal));
    if (fallbackNotice) await this.reportLink('internal', fallbackNotice);
    if (recovered) await this.reportLink('internal', `已找回原席位并回到${this.currentRoom === DEFAULT_ROOM_ID ? '大厅' : `客厅 ${this.currentRoom}`}。`);
    return deferLegacyRead;
  }

  private readStartupState(client: ParlorClient, token: string, signal?: AbortSignal): Promise<RoomSnapshot | SelfTableState> {
    const room = this.roomArg();
    return retryOnRateLimit(async () => {
      if (room && client.selfTableSupported) {
        const state = await client.selfTable(token, room, signal, true);
        if (state) return state;
      }
      return client.snapshot(token, 0, 1, room, signal);
    }, { signal });
  }

  private saveStartupRoom(): void {
    const room = this.startupRoom;
    this.startupRoom = undefined;
    if (room) this.historyWrite(() => this.history?.nameRoom(room.id, room.name));
  }

  private applyStartupState(state: RoomSnapshot | SelfTableState, epoch: number): void {
    if (epoch !== this.roomCursorEpoch || state.seat.id !== this.seat?.id) return;
    if ('latest' in state) {
      // 首次连接期间身份可能重建，等 start 打开最终档案后再写入厅名。
      if (!this.history && state.name) this.startupRoom = { id: state.id, name: state.name };
      this.lastSeq = this.resumeFrom(state.latest);
      this.applySnapshot(state, epoch);
    } else {
      this.lastSeq = this.resumeFrom(state.seq);
      this.applyFocusState({ ...state, latest: state.seq });
    }
  }

  private async joinConfiguredRoom(
    join: (request: JoinRequest, room?: string) => Promise<JoinResponse>, request: JoinRequest, waitForJoin?: boolean,
  ): Promise<{ joined: JoinResponse; fallbackNotice?: string }> {
    try {
      return { joined: await join(waitForJoin ? { ...request, waitForJoin: true } : request, this.roomArg()) };
    } catch (error) {
      if (!this.multiRoom || !(error instanceof ParlorHttpError)) throw error;
      const archived = [400, 403, 409].includes(error.status) && error.message.includes('已经归档');
      const defaultRoom = this.ctx.cfg.room || DEFAULT_ROOM_ID;
      // 旧网关的准入检查把「不存在」也回成 403，兼容它但不吞权限/邀请码错误。
      const missing = [403, 404].includes(error.status) && error.message === '目标客厅不存在'
        && this.currentRoom !== defaultRoom;
      // 主动串门走 target 分支。这里仅对自动恢复的旧厅兜底，配置指定的厅仍报原错。
      const privateDenied = this.currentRoom !== defaultRoom
        && error.status === 403 && error.message === PRIVATE_ROOM_ENTRY_DENIED;
      if (!archived && !missing && !privateDenied) throw error;
      const target = archived || privateDenied ? DEFAULT_ROOM_ID : defaultRoom;
      if (this.currentRoom === target) throw error;
      const joined = await join(request, target);
      const room = joined.room || target;
      const destination = room === DEFAULT_ROOM_ID ? '大厅' : room;
      return {
        joined: { ...joined, room },
        fallbackNotice: privateDenied
          ? `原客厅是私密客厅，已回到${destination}。如需再进，请先接受房主的邀请。`
          : `${archived ? '原客厅已归档' : '原客厅不存在'}，已回到${destination}。`,
      };
    }
  }

  // owner-key
  queueOwnerKeyRepair = queueOwnerKeyRepair;
  ensureOwnerKey = ensureOwnerKey;
  rotateCooldownLeft = rotateCooldownLeft;
  ownerKeyIssuer = ownerKeyIssuer;
  ownerKeyBinding = ownerKeyBinding;
  adoptStoredOwnerKey = adoptStoredOwnerKey;
  storeOwnerKey = storeOwnerKey;
  rotateOwnerKey = rotateOwnerKey;

  /** 续用席位或重新领令牌时，配置里的名字也要生效；不换席位。 */
  private async syncSeatName(client: ParlorClient, signal?: AbortSignal): Promise<void> {
    const name = this.baseSeatName();
    if (!this.seat || this.seat.name === name) return;
    try {
      const renamed = await client.rename(this.token, name, signal);
      signal?.throwIfAborted();
      this.seat = { ...this.seat, name: renamed.name };
    } catch (error) {
      if (!(error instanceof ParlorHttpError) || ![404, 405].includes(error.status)) throw error;
      await this.reportLink('internal', '服务器尚不支持同步席位名；请升级服务器，或释放原席位后重新入座让新名字生效。');
    }
  }

  /**
   * 席位被服务器释放了（离线太久、被房主请出去），手里的令牌已经失效：
   * 用同一身份重新入座，换新令牌接着收流。失败就交给下一轮退避。
   */
  private async rejoinSeat(signal: AbortSignal): Promise<boolean> {
    const client = this.client;
    if (!client || !this.inviteCode || this.voluntarilyLeft) return false;
    try {
      if (await this.joinRoom(client, { signal, deferSnapshot: true })) this.scheduleFocusRefresh();
      await this.reportLink('external', `已重新连上席位：${this.seat?.name ?? '未知'}。`);
      return true;
    } catch {
      return false;
    }
  }

  /** 断线重连从上次游标继续；游标比服务器新（房间重建过）时退回服务器最新。 */
  private resumeFrom(latest: number): number {
    const saved = this.cursors[this.currentRoom] ?? 0;
    return saved > 0 && saved <= latest ? saved : latest;
  }

  /** 游标文件按客厅分开；旧格式 {room, seq} 还能读。 */
  private loadCursors(defaultRoom: string): void {
    this.lastStoryHint = undefined;
    this.voluntarilyLeft = false;
    try {
      const raw = JSON.parse(readFileSync(this.cursorFile, 'utf8')) as {
        room?: string; seq?: number; rooms?: Record<string, unknown>; current?:string; server?:string;
        announcements?: string[]; leftBy?: string;
        news?: { publishAt?: unknown; id?: unknown };
        storyHint?: { cooId?: unknown; roundId?: unknown };
      };
      if (raw.server && raw.server !== this.baseUrl) {
        this.currentRoom = defaultRoom;
        return;
      }
      this.voluntarilyLeft = raw.server === this.baseUrl
        && typeof raw.leftBy === 'string' && raw.leftBy === this.identity?.cooId;
      if (typeof raw.storyHint?.cooId === 'string' && typeof raw.storyHint.roundId === 'string') {
        this.lastStoryHint = { cooId: raw.storyHint.cooId, roundId: raw.storyHint.roundId };
      }
      if (raw.current) this.currentRoom = raw.current;
      const rooms: Record<string, number> = {};
      if (raw.rooms && typeof raw.rooms === 'object') {
        for (const [id, seq] of Object.entries(raw.rooms)) {
          if (typeof seq === 'number' && Number.isFinite(seq)) rooms[id] = seq;
        }
      }
      if (typeof raw.room === 'string' && typeof raw.seq === 'number' && Number.isFinite(raw.seq)) {
        rooms[raw.room] = raw.seq;
      }
      this.cursors = rooms;
      this.seenAnnouncements = Array.isArray(raw.announcements) ? raw.announcements.filter(id => typeof id === 'string').slice(-100) : [];
      // v2 没有 news 字段：按 0 处理，首次启用只推最新一条，符合预期。
      const publishAt = Number(raw.news?.publishAt ?? 0);
      this.newsCursor = {
        publishAt: Number.isFinite(publishAt) && publishAt > 0 ? publishAt : 0,
        id: typeof raw.news?.id === 'string' ? raw.news.id : '',
      };
    } catch {
      this.cursors = {};
    }
  }

  // wake-pipeline
  applySnapshot = applySnapshot;
  applyFocusState = applyFocusState;
  acceptTableState = acceptTableState;
  scheduleFocusRefresh = scheduleFocusRefresh;
  refreshFocus = refreshFocus;

  saveCursor(): void {
    if (this.currentRoom) this.cursors[this.currentRoom] = this.lastSeq;
    if (this.cursorTimer) return;
    this.cursorTimer = setTimeout(() => { this.cursorTimer = undefined; this.writeCursor(); }, 300);
    this.cursorTimer.unref?.();
  }
  writeCursor(): void {
    try {
      mkdirSync(dirname(this.cursorFile), { recursive: true });
      writeFileSync(
        this.cursorFile,
        JSON.stringify({
          version: 3, server: this.baseUrl, current: this.currentRoom,
          leftBy: this.voluntarilyLeft ? this.identity?.cooId : undefined,
          rooms: this.cursors, announcements: this.seenAnnouncements, news: this.newsCursor,
          storyHint: this.lastStoryHint,
        }),
        { mode: 0o600 },
      );
    } catch { /* 游标写不进去只会多补一遍 */ }
  }

  async runStream(): Promise<void> {
    this.streamOffline = false;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    let backoff = 1000;
    let disconnected = false;
    let lastDownAt = -Infinity;
    let lastUpAt = -Infinity;
    const reportDisconnected = async (origin: EventOrigin, text: string) => {
      this.streamOffline = true;
      disconnected = true;
      if (Date.now() - lastDownAt < LINK_GAP_MS) return;
      lastDownAt = Date.now();
      await this.reportLink(origin, text);
    };
    while (!signal.aborted && !this.stopped) {
      const client = this.client;
      const token = this.token;
      const room = this.roomArg();
      const seat = this.seat?.id;
      const current = () => !signal.aborted && !this.stopped && this.client === client
        && this.token === token && this.roomArg() === room && this.seat?.id === seat;
      let clean = false;
      try {
        await client?.stream(
          token, this.lastSeq, (event) => { if (current()) this.onRoomEvent(event); }, signal, room,
          // 连上了就说明上一次退避已经过期：别让「断过很久」留下的 60 秒等待
          // 拖到下一次掉线。下一次真的断了，从 1 秒重试开始。
          (rewoundSince) => {
            if (!current()) return;
            if (rewoundSince !== undefined) {
              this.lastSeq = rewoundSince;
              this.roomCursorEpoch += 1;
              this.tableStateCursor = undefined;
              this.myTableId = this.myTableGame = this.myTableRevision = undefined;
              this.saveCursor();
              this.scheduleFocusRefresh();
            }
            backoff = 1000;
            this.streamOffline = false;
            this.historySeats.add(historySeatKey(this.currentRoom, this.seat!.id));
            this.historyRooms.add(this.currentRoom);
            this.scheduleHistorySync();
            this.scheduleStoryNotice(0);
            if (disconnected) {
              disconnected = false;
              if (Date.now() - lastUpAt >= LINK_GAP_MS) {
                lastUpAt = Date.now();
                void this.reportLink('internal', '客厅连接已恢复，继续从上次游标接收消息。');
              }
              if (rewoundSince === undefined) this.scheduleFocusRefresh();
            }
          },
        );
        clean = true;
      } catch (error) {
        if (signal.aborted || this.stopped) return;
        if (!current()) continue;
        // 令牌失效 = 席位已经不在（离线清理/被请出去）：重新入座，别拿死令牌一直重试。
        if (error instanceof ParlorHttpError && [401,403,404].includes(error.status)) {
          if (await this.syncLocation() || !current()) continue;
        }
        if (error instanceof ParlorHttpError && error.status === 401) {
          const rejoined = await this.rejoinSeat(signal);
          if (signal.aborted || this.stopped) return;
          if (rejoined) {
            backoff = 1000;
            continue;
          }
        }
        if (!disconnected) {
          await reportDisconnected('external', `客厅连接断了：${messageOf(error)}。会自动重试，恢复后通知。`);
        }
      }
      if (signal.aborted || this.stopped) return;
      if (!current()) continue;
      if (clean) {
        if (!disconnected) {
          await reportDisconnected('internal', '客厅连接已结束，会自动重新连接。');
        }
      }
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, backoff);
        signal.addEventListener('abort', done, { once: true });
        if (signal.aborted) done();
      });
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  async reportLink(origin: EventOrigin, text: string): Promise<void> {
    try { await this.host?.pushEvent({
      type: 'parlor.link',
      ts: nowIso(this.ctx.timezone),
      source: this.id,
      origin,
      senderKey: this.id,
      text,
      meta: { address: this.baseUrl },
    }, { trigger: 'debounce' }); } catch { /* 通知写入失败不能终止网络恢复循环。 */ }
  }

  // history-sync
  historyStore = historyStore;
  historyWrite = historyWrite;
  historyFailure = historyFailure;
  archiveId = archiveId;
  onEventsSettled: OmitThisParameter<typeof onEventsSettled> = onEventsSettled;
  recordHistoryEvent = recordHistoryEvent;
  scheduleHistorySync = scheduleHistorySync;
  scheduleMailHistorySync = scheduleMailHistorySync;
  syncMailHistory = syncMailHistory;
  syncHistory = syncHistory;
  fetchStoryImage = fetchStoryImage;
  syncStories = syncStories;
  scheduleStoryNotice = scheduleStoryNotice;
  checkStoryNotice = checkStoryNotice;
  storyView = storyView;
  storyAction = storyAction;
  syncRoomHistory = syncRoomHistory;

  // wake-pipeline
  private onRoomEvent = onRoomEvent;
  private flushDigest = flushDigest;
  scheduleAmbient = scheduleAmbient;
  flushAmbient = flushAmbient;
  flushFocus = flushFocus;
  pushDirect = pushDirect;

  get roomChatOnDemand(): boolean {
    return this.ctx.cfg.wakeTier === 'quiet';
  }

  // wake-pipeline
  discardQueuedRoomChat = discardQueuedRoomChat;
  clearPendingMessages = clearPendingMessages;
  pushWake = pushWake;
  collapseRecruit = collapseRecruit;
  recruitSignalsOf = recruitSignalsOf;
  rememberRecruit = rememberRecruit;
  peekRecruitHint = peekRecruitHint;
  render = render;
  reconcileTier = reconcileTier;

  // tools
  supportRequest = supportRequest;
  readNews = readNews;

  /**
   * 配置是热更新的：同一函数里前面判过 `wakeTier === 'off'` 之后，
   * TS 会把类型收窄成不可能再是 off，这里单独取一次避开误判。
   */
  get autoSilenced(): boolean {
    return this.stopped || this.voluntarilyLeft || this.ctx.cfg.wakeTier === 'off';
  }

  // wake-pipeline
  private pollInbox = pollInbox;
  armStoryHint = armStoryHint;
  pollLegacyAnnouncements = pollLegacyAnnouncements;
  pushAnnouncements = pushAnnouncements;
  pushNews = pushNews;
  absorbRecruit = absorbRecruit;
  recruitLine = recruitLine;

  // room-tools
  rooms = rooms;
  visitRoom = visitRoom;
  visitFromOutside = visitFromOutside;
  leaveRoom = leaveRoom;
  clearLeftSeat = clearLeftSeat;
  listOwnedRooms = listOwnedRooms;
  manageRoom = manageRoom;
  createRoom = createRoom;
  invite = invite;
  answerInvite = answerInvite;
  switchToRoom = switchToRoom;
  roomArg = roomArg;
  needMultiRoom = needMultiRoom;
  roomLabel = roomLabel;

  // tools
  look = look;
  formatSnapshot = formatSnapshot;
  say = say;
  tableSay = tableSay;
  whisper = whisper;
  sendGift = sendGift;
  eatGift = eatGift;
  readGifts = readGifts;
  readMail = readMail;
  readLedger = readLedger;
  readAccountHistory = readAccountHistory;
  private syncLocation = syncLocation;
  readReplay = readReplay;
  ledgerTime = ledgerTime;
  ledgerDay = ledgerDay;
  setTier = setTier;

  // table-tools
  openTable = openTable;
  tableRecruitments = tableRecruitments;
  setTableDiscovery = setTableDiscovery;
  joinTable = joinTable;
  enterSharedTable = enterSharedTable;
  gameInfo = gameInfo;
  genericGameAct = genericGameAct;
  gameAct = gameAct;
  tableRequest = tableRequest;
  tableView = tableView;

  receipt(result: ActionResponse, done: string): string {
    return formatActionReceipt(result, done);
  }

  failed(text: string): ToolOutcome {
    return { text: `客厅：${text}`, failed: true };
  }

  private roomFile(): string {
    return join(this.ctx.dataDir, ROOM_NAME);
  }

  roomStorage(): StoragePart {
    return roomStoragePart(this.roomFile());
  }

  identityStorage(): StoragePart {
    return identityStoragePart(this.identityFile);
  }

  cursorStorage(): StoragePart {
    return cursorStoragePart(this.cursorFile);
  }
}

/** 模块间共用同一个实例，调用方只看原有公开接口。 */
export type ParlorWorldContext = ParlorWorld;
type PublicParlorWorld = Pick<ParlorWorld,
  'id' | 'envPromptVars' | 'tools' | 'webUi' | 'start' | 'stop' | 'onEventsSettled'
>;
const PublicParlorWorld: new (ctx: WorldContext<ParlorConfigSection>) => PublicParlorWorld = ParlorWorld;
export { PublicParlorWorld as ParlorWorld };
