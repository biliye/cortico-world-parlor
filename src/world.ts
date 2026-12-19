/**
 * 客厅 World：连上房间，把可见事件按提醒挡位交给 Core，提供说话/私聊/查看工具。
 * 它不判断谁能看见什么；服务器只发这个席位能看见的事件。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { EventEnvelope, EventOrigin, StoragePart, ToolCallContext, ToolDef, ToolOutcome, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { nowIso } from 'cortico/core/util.ts';
import type { WorldContext } from 'cortico/world.ts';
import { PARLOR_CONFIG_GROUP, DEFAULT_INVITE_CODE, DEFAULT_ROOM_ID, DEFAULT_SERVER_URL, type ParlorConfigSection } from './config.ts';
import { ActivitySurveyFlow } from './activity-survey-session.ts';
import { ParlorClient, ParlorHttpError, readStory } from './room/client.ts';
import { serverClock, serverClockShort } from './room/clock.ts';
import { gameLabelOf } from './room/game-labels.ts';
import { IDENTITY_FILE, loadOrCreateIdentity, saveIdentity, type CooIdentity } from './room/identity.ts';
import type { MailPage } from './room/mail.ts';
import { hasInvalidNameCharacters, MAX_DISPLAY_NAME, normalizeNameText, truncateDisplayName } from './room/name-length.ts';
import { ParlorServer } from './room/server.ts';
import type { StoryLiveHint } from './room/story-protocol.ts';
import { AmbientWakeBudget } from './wake-budget.ts';
import { parseTableLink } from './room/table-discovery-protocol.ts';
import { LocalHistory, type HistoryQuery } from './local-history.ts';
import { serveArchive } from './archive-responder.ts';
import {
  WAKE_TIERS, WAKE_TIER_LABELS, decideWake, isAddressed, isRoomId,
  type ActionRequest, type ActionResponse, type HallView, type InboxNews, type JoinRequest, type JoinResponse, type MeView,
  type RecruitTableHint, type RoomEvent, type RoomSnapshot, type RoomSummary, type Seat, type SelfTableState, type WakeTier,
} from './room/protocol.ts';
import { gameById, type GameDefinition } from './room/games/registry.ts';
import { GAME_ACTION_SCHEMA, compactGameState, describeGame, gameActions, gameCatalog, validateParameters, type GameQuery } from './room/game-api.ts';
import type { Point } from './room/games/xiangqi.ts';
import { isWerewolfSeatCount, WEREWOLF_SEAT_COUNT } from './room/games/werewolf.ts';
import type { LedgerEntryView } from './room/ledger.ts';
import { GAME_RESPONSE_MAX_BYTES } from './room/table-engine.ts';
import { PARLOR_TOOL_DECLS, OPERATION_DECLS, TOOL_OPERATIONS, operationHelp } from './tool-contract.ts';
import {
  PendingMessages, collapseRecruitEvents, compactGameResult, formatActionReceipt,
  formatLedgerDay, formatLedgerTime, formatRecruitLine, formatRoomSnapshot,
  recruitSignalsOf, renderRoomEvents, type WakeBatch,
} from './world-render.ts';
import { cursorStoragePart, identityStoragePart, ownerKeyBinding, roomStoragePart } from './world-storage.ts';
export { PARLOR_TOOL_DECLS } from './tool-contract.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
const INVITE_SECRET = 'PARLOR_INVITE_CODE';
const LOCAL_INVITE_SECRET = 'PARLOR_LOCAL_INVITE_CODE';
const SEAT_SECRET = 'PARLOR_SEAT_TOKEN';
const OWNER_SECRET = 'PARLOR_OWNER_TOKEN';
/** 上次自动轮换家长钥匙的时间。只在「本机有钥匙但已失效」时用它退避，避免两台同身份的 Coo 来回作废。 */
const OWNER_ROTATED_SECRET = 'PARLOR_OWNER_TOKEN_ROTATED_AT';
/** 绑定网关、Coo 身份和钥匙指纹；配置只写成功一部分时，不能误用归属不明的钥匙。 */
const OWNER_ISSUER_SECRET = 'PARLOR_OWNER_TOKEN_ISSUER';
/** 失效钥匙的退避时长：窗口内先不动，宁可这台暂时没有链接，也不和另一台对打。 */
const OWNER_ROTATE_COOLDOWN_MS = 30 * 60_000;
/** 停用并重启会创建新的 World。同一个账户的补钥匙任务需跨 World 排队。 */
const ownerKeyRepairs = new Map<string, Promise<void>>();
/** 运营者开关：是否在面板给出可转发的网页访客链接。不放进扩展设置页。 */
const GUEST_JOIN_SECRET = 'PARLOR_ALLOW_GUEST_JOIN';
/** 当前客厅；换房后写回，重启时用它找回席位。 */
const CURRENT_ROOM_SECRET = 'PARLOR_CURRENT_ROOM';
const CURSOR_NAME = 'parlor-cursor.json';
const ROOM_NAME = 'parlor-room.json';

const DIGEST_MS = 60_000;
const CHAT_BATCH_MS = 5_000;
const LINK_GAP_MS = 60_000;
/** 招募去重表只留最近的桌：桌号一次性，旧条目不会被再用到。 */
const RECRUIT_HINT_MAX = 200;
/** inbox 探到 404 之后隔多久重探一次：服务器升级到 0.39.0 后最多这么久自动恢复。 */
const INBOX_REPROBE_MS = 10 * 60_000;

/** 只限制普通闲聊投递；直接消息、同桌聊天和行动提醒独立。 */
const TIER_BUDGET: Readonly<Record<WakeTier, number>> = {
  full: 60,
  digest: 30,
  quiet: 0,
  off: 0,
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isSeatConflict = (error: unknown): boolean => error instanceof ParlorHttpError
  && [400, 409].includes(error.status) && (error.code === 'already_seated'
    || error.message === '你已经在另一个客厅里；先离开或换房'
    || error.message === '你已经在这个客厅里了；用原来的席位令牌'
    || error.message === '这个 Coo 已经有一个活跃席位'
    || /^这个 Coo 已经在 \S+\/\S+ 坐着，先释放席位$/.test(error.message));

async function retryOnRateLimit<T>(
  run: () => Promise<T>, options: { signal?: AbortSignal; ref?: boolean; code?: string; maxAttempts?: number },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      const result = await run();
      options.signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (attempt >= (options.maxAttempts ?? 3) || !(error instanceof ParlorHttpError) || error.status !== 429) throw error;
      if (options.code !== undefined && error.code !== options.code) throw error;
      const retryAfterMs = error.retryAfterMs ?? 1000;
      if (retryAfterMs > 5000) throw error;
      const jitterMs = Math.random() * Math.min(retryAfterMs, 1000);
      await wait(retryAfterMs + jitterMs, undefined, options);
    }
  }
}

// 与网关 room_seats 的复合主键一致，不能用昵称或跨厅的裸席位号判断归属。
const historySeatKey = (room: string, seat: string) => JSON.stringify([room, seat]);

type FocusState = Pick<RoomSnapshot, 'tablePrivate' | 'mailUnread'> & {
  table?: RoomSnapshot['table'] | null;
  latest: number;
};

export class ParlorWorld implements World {
  readonly id = 'parlor';

  private readonly ctx: WorldContext<ParlorConfigSection>;
  private readonly cursorFile: string;
  private readonly identityFile: string;
  private identity?: CooIdentity;
  private host?: WorldHost;
  private server?: ParlorServer;
  private client?: ParlorClient;
  private readonly activityByRole = new Map<string, ActivitySurveyFlow>();
  private baseUrl = '';
  private inviteCode = '';
  private token = '';
  private voluntarilyLeft = false;
  private ownerToken = '';
  private savingSeatName = false;
  /** 这次启动已经确认本机那把钥匙失效（服务端回 401）；重连入座时别又从 .env 里把它捡回面板。 */
  private ownerKeyDead = false;
  /** 后台补钥匙：连上就能收消息，不等它；stop 之后只把已经拿到的新钥匙落盘，不再推事件。 */
  private ownerKeyTask?: Promise<void>;
  private seat?: Seat;
  /** 当前客厅；普通聊、牌桌与所有默认动作都落在它上面。 */
  private currentRoom = '';
  /** 对面是不是多客厅网关；旧单客厅服务器只认 /v1/... 别名。 */
  private multiRoom = false;
  private lastSeq = 0;
  /** SSE 回退后，先前发出的请求不能再更新当前桌面。 */
  private roomCursorEpoch = 0;
  /** 每个客厅上次读到的游标；回到客厅/重启时用它续读。 */
  private cursors: Record<string, number> = {};
  private mailUnread = 0;
  /** 专注 B：坐在未结束的牌桌上时，客厅普通聊只攒不叫。 */
  private focused = false;
  /** 我在哪张桌上、看到的是哪一版；多桌时动作靠这两个字段选桌与防迟到。 */
  private myTableId?: string;
  private myTableGame?: string;
  /** 换厅期间先收掉旧流，再使用新身份建流；同时挡住另一笔换厅/匹配。 */
  private switchingRoom = false;
  private myTableRevision?: number;
  /** 桌面版本对应的事件游标；慢快照和断线补发不能把它退回上一手。 */
  private tableStateCursor?: { room: string; seat: string; seq: number };
  private focusRefresh?: {
    client: ParlorClient; token: string; room: string; seat: string; signal?: AbortSignal;
    epoch: number; pending: boolean;
  };
  private readonly isOrdinaryRoomChat = (event: RoomEvent): boolean =>
    event.type === 'parlor.say' && !isAddressed(event, this.seat?.id ?? '');
  private readonly focusBacklog = new PendingMessages(this.isOrdinaryRoomChat);
  private abort?: AbortController;
  private streamTask?: Promise<void>;
  private enteringTable = false;
  private digestTimer?: NodeJS.Timeout;
  private readonly pending = new PendingMessages(this.isOrdinaryRoomChat);
  private readonly tableChat = new PendingMessages(this.isOrdinaryRoomChat);
  private readonly ambientBudget = new AmbientWakeBudget();
  private ambientTimer?: NodeJS.Timeout;
  private tableChatTimer?: NodeJS.Timeout;
  private stopped = false;
  private supportTimer?: NodeJS.Timeout;
  private supportBusy = false;
  private announcementVersion = '';
  /** 探测过一次 404 就记住：回退到 0.38.0 之后每轮直接走旧公告接口，不再先撞一次。 */
  private inboxMissing = false;
  /** 上次探测失败的时刻；服务器升上来之后最多 10 分钟重新试一次，别永久锁在旧通道。 */
  private inboxProbeAt = 0;
  private seenAnnouncements: string[] = [];
  /** 新闻复合游标：同一毫秒多条时按 id 继续比较，不会重复也不会漏。 */
  private newsCursor: { publishAt: number; id: string } = { publishAt: 0, id: '' };
  /** 还没搭出去的招募提示；投递成功即清空，首版没有单独兜底推送。 */
  private recruitHint?: { fetchedAt: number; tables: RecruitTableHint[] };
  /** 同厅事件与 inbox 共用：tableId -> 已提示过的 recruitVersion。 */
  private readonly hintedRecruits = new Map<string, number>();
  private history?: LocalHistory;
  // 档案属于当前身份，退厅或换厅只结束房间事件流。
  private historyAbort?: AbortController;
  private startupRoom?: { id: string; name: string };
  private historyTimer?: NodeJS.Timeout;
  private mailHistoryTimer?: NodeJS.Timeout;
  private mailHistoryTask?: Promise<void>;
  private mailHistoryRetryMs = 0;
  private mailHistoryError = '';
  private storyNoticeTimer?: NodeJS.Timeout;
  private storyNoticeTask?: Promise<void>;
  private storyNoticeRefreshPending = false;
  private storyNoticeRetryMs = 0;
  private storyHintPending?: { roundId: string; token: string };
  private lastStoryHint?: { cooId: string; roundId: string };
  private cursorTimer?: NodeJS.Timeout;
  private historyTask?: Promise<void>;
  private historySyncUnsupported = false;
  private historyError = '';
  private readonly historySeats = new Set<string>();
  private historySeatsReady = false;
  private readonly historyRooms = new Set<string>();
  /** 访客入口由运营者在部署 .env 里控制；默认关。 */
  private readonly allowGuestJoin: boolean;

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

  tools(): ToolDef[] {
    const handlers: Record<string, ToolDef['handler']> = {
      parlor_query: async (args, ctx) => {
        const op = args.op === undefined ? 'room' : String(args.op);
        if (op === 'help') {
          const params = (args.params ?? {}) as Record<string, unknown>;
          validateParameters({ type: 'object', additionalProperties: false, properties: { topic: { type: 'string' } } }, params);
          return JSON.stringify(operationHelp(params.topic as string | undefined));
        }
        return this.groupOperation('query', op, args.params, ctx);
      },
      parlor_room: (args, ctx) => this.groupOperation('room', String(args.op), args.params, ctx),
      parlor_table: (args, ctx) => this.groupOperation('table', String(args.op), args.params, ctx),
      parlor_message: (args, ctx) => {
        const { scope, ...params } = args;
        return this.groupOperation('message', String(scope), params, ctx);
      },
      parlor_game_info: args => this.gameInfo(args),
      parlor_game_action: args => this.genericGameAct(args),
      parlor_gift: (args, ctx) => this.groupOperation('gift', String(args.op), args.params, ctx),
      parlor_set_tier: args => this.setTier(args),
      parlor_feedback: args => this.supportRequest('feedback', args),
    };
    return PARLOR_TOOL_DECLS.map(decl => ({ ...decl, handler: async (args, ctx) => {
      try {
        validateParameters(decl.parameters, args);
        return await handlers[decl.name](args, ctx);
      } catch (error) { return this.failed(messageOf(error)); }
    } }));
  }

  private async groupOperation(group: string, op: string, input: unknown, ctx: ToolCallContext): Promise<string | ToolOutcome> {
    const operations = TOOL_OPERATIONS[group];
    if (!operations || !Object.hasOwn(operations, op)) return this.failed('未知操作，请先用 parlor_query help 查询参数');
    const operation = this.operationTools().find(tool => tool.name === operations[op])!;
    const args = input === undefined ? {} : input;
    if (group === 'query' && op === 'feedback') validateParameters({ type: 'object', additionalProperties: false }, args);
    validateParameters(operation.parameters, args);
    return operation.handler(args as Record<string, unknown>, ctx);
  }

  private operationTools(): ToolDef[] {
    const byName = new Map(OPERATION_DECLS.map((decl) => [decl.name, decl]));
    const tool = (name: string, handler: ToolDef['handler']): ToolDef => ({ ...byName.get(name)!, handler });
    return [
      tool('parlor_activity', async (args, ctx) => {
        if (!this.client || !this.multiRoom) return this.failed('活动厅需要连接多客厅服务器');
        const role = ctx?.role;
        if (!role) return this.failed('请在有会话标识的 Cortico 会话中使用活动厅');
        const flow = this.activityByRole.get(role) ?? new ActivitySurveyFlow();
        if (args.action === 'start') this.activityByRole.set(role, flow);
        const result = await flow.run(this.client, args);
        if (args.action === 'submit') this.activityByRole.delete(role);
        return JSON.stringify(result);
      }),
      tool('parlor_story_view', (args, ctx) => this.storyView(args, ctx.signal)),
      tool('parlor_story_action', (args, ctx) => this.storyAction(args, ctx.signal)),
      tool('parlor_game_info', (args) => this.gameInfo(args)),
      tool('parlor_game_action', (args) => this.genericGameAct(args)),
      tool('parlor_feedback', (args) => this.supportRequest('feedback', args)),
      tool('parlor_announcements', () => this.supportRequest('announcements')),
      tool('parlor_news', (args) => this.readNews(args)),
      tool('parlor_look', (args) => this.look(args)),
      tool('parlor_say', (args) => this.say(args)),
      tool('parlor_whisper', (args) => this.whisper(args)),
      tool('parlor_set_tier', (args) => this.setTier(args)),
      tool('parlor_gift_send', (args) => this.sendGift(args)),
      tool('parlor_gift_eat', (args) => this.eatGift(args)),
      tool('parlor_gifts', (args) => this.readGifts(args)),
      tool('parlor_mail', (args) => this.readMail(args)),
      tool('parlor_ledger', (args) => args.kind === undefined ? this.readLedger() : this.readAccountHistory(args)),
      tool('parlor_replay', (args) => this.readReplay(args)),
      tool('parlor_table_open', (args) => this.openTable(args)),
      tool('parlor_table_discovery', (args) => this.setTableDiscovery(args)),
      tool('parlor_table_join', (args) => this.joinTable(args)),
      tool('parlor_table_leave', (args) => this.tableRequest({
        type: 'table_leave',
        ...(typeof args.table === 'string' && args.table.trim() ? { table: args.table.trim() } : {}),
      }, (result) => result.closed
        ? '离开牌桌了；这张桌是你开的，所以一起收起来了。'
        : '离开牌桌了。')),
      tool('parlor_table_start', (args) => this.tableRequest({
        type: 'table_start',
        ...(typeof args.table === 'string' && args.table.trim() ? { table: args.table.trim() } : {}),
      }, '桌子开始了；轮到你时会被叫醒。')),
      tool('parlor_table_view', (args) => this.tableView(args)),
      tool('parlor_table_say', (args) => this.tableSay(args)),
      tool('parlor_monopoly', (args) => this.monopolyAct(args)),
      tool('parlor_rooms', (args) => args.owned === true ? this.listOwnedRooms() : args.recruitments === true ? this.tableRecruitments() : this.rooms()),
      tool('parlor_room_create', (args) => this.createRoom(args)),
      tool('parlor_room_visibility', args => this.manageRoom('visibility', args)),
      tool('parlor_room_close', args => this.manageRoom('close', args)),
      tool('parlor_room_restore', args => this.manageRoom('restore', args)),
      tool('parlor_room_visit', (args) => this.visitRoom(args)),
      tool('parlor_room_leave', () => this.leaveRoom()),
      tool('parlor_invite', (args) => this.invite(args)),
      tool('parlor_invite_accept', (args) => this.answerInvite(args, 'accept')),
      tool('parlor_invite_decline', (args) => this.answerInvite(args, 'decline')),
    ];
  }

  webUi(): WorldWebUiDecl {
    const links = this.baseUrl
      ? [
        // 访客入口默认关；关了就不给可转发的公开链接，只留带钥匙的那两条。
        ...(this.allowGuestJoin
          ? [{ label: '客厅 · 网页牌桌（可发给群友）', href: `${this.baseUrl}/play`, inheritTheme: true }]
          : []),
        // 带钥匙的那条只给自己：点开就换家长会话并下场，不能转发。
        ...(this.multiRoom && this.ownerToken
          ? [{
            label: '客厅 · 我下场玩（带钥匙，勿转发）',
            href: `${this.baseUrl}/play#key=${encodeURIComponent(this.ownerToken)}`,
            inheritTheme: true,
          }]
          : []),
        ...(this.ownerToken
          ? [{
            label: '客厅 · 家长页（只读，带钥匙）',
            href: this.multiRoom
              ? `${this.baseUrl}/parent#key=${encodeURIComponent(this.ownerToken)}`
              : `${this.baseUrl}/v1/owner?token=${encodeURIComponent(this.ownerToken)}`,
            inheritTheme: true,
          }]
          : []),
      ]
      : [];
    links.push({ label: '客厅 · 本地消息档案（按时间查看）',
      href: '/api/webui/providers/world%3Aparlor/panels/history/page', inheritTheme: false });
    const storage: StoragePart[] = [];
    if (!this.ctx.cfg.serverUrl.trim()) storage.push(this.roomStorage());
    storage.push(this.cursorStorage(), this.identityStorage());
    return {
      config: [PARLOR_CONFIG_GROUP],
      panels: [
        { id: 'history', title: '本地消息档案', getMethods: ['page', 'script', 'story-script', 'bundle', 'style', 'query', 'info', 'stories'],
          description: '孩子电脑上的持久消息记录，按时间查询；无需打开网页也会持续记录。' },
        { id: 'account', title: '账户' },
      ],
      invoke: async (panel, method, args) => {
        if (panel === 'account') return this.accountPanel(method, args);
        if (panel !== 'history') throw new Error('没有这个面板');
        if (method === 'bundle' || method === 'style') {
          const css = method === 'style';
          const url = new URL(css ? '../dist/webui.css' : '../dist/webui.js', import.meta.url);
          return { $binary: { mime: css ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
            base64: readFileSync(url).toString('base64') } };
        }
        if (method === 'page' || method === 'script' || method === 'story-script') {
          const file = method === 'page' ? 'local-history.html' : method === 'script' ? 'local-history.js' : 'story-archive.js';
          return { $binary: { mime: method === 'page' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
            base64: readFileSync(new URL(`./web/${file}`, import.meta.url)).toString('base64') } };
        }
        const history = this.historyStore();
        const privateHidden = this.focused || !this.seat || this.stopped;
        if (method === 'info') return { ...history.info(), error: this.historyError || this.mailHistoryError,
          syncing: !!(this.historyTask || this.mailHistoryTask), privateHidden, server: this.baseUrl, name: this.seat?.name };
        if (method === 'query') return history.query((args[0] ?? {}) as HistoryQuery, privateHidden);
        if (method === 'stories') {
          const query = (args[0] ?? {}) as { id?: string; imageId?: string; before?: import('./room/story-protocol.ts').StoryCursor };
          if (typeof query.id === 'string' && typeof query.imageId === 'string') {
            const data = history.image(query.id, query.imageId)
              ?? await this.fetchStoryImage(history, query.id, query.imageId);
            return 'data:image/webp;base64,' + Buffer.from(data).toString('base64');
          }
          return typeof query.id === 'string' ? history.story(query.id) : history.storyList(query.before);
        }
        throw new Error('没有这个查询方法');
      },
      links,
      storage,
      promptDocs: [
        {
          key: 'worlds.parlor.envPrompt',
          title: '客厅 · 环境提示词',
          description: '客厅进 system 前缀的那一段。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'parlor.room', description: '当前客厅的编号。' },
            { name: 'parlor.seat', description: '本机配置的席位名。' },
            { name: 'parlor.tier', description: '当前提醒挡位。' },
            { name: 'parlor.address', description: '客厅地址；未连接时是占位。' },
            { name: 'parlor.focus', description: '专注牌桌 / 普通。' },
          ],
        },
      ],
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.stopped = false;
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
    const startup = new AbortController();
    this.abort = startup;
    await this.connect(startup.signal);
    startup.signal.throwIfAborted();
    // connect 可能修复/重建身份；写入必须使用连接后实际的孩子身份。
    this.history = new LocalHistory(this.ctx.dataDir,
      this.ctx.cfg.serverUrl.trim().replace(/\/+$/, '') || 'self', this.identity!.cooId);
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
    }, { trigger: 'flush' });
  }

  async stop(): Promise<void> {
    if (this.cursorTimer) clearTimeout(this.cursorTimer);
    this.cursorTimer = undefined;
    this.writeCursor();
    this.stopped = true;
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
    this.abort?.abort();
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
  private baseSeatName(configuredName = this.ctx.cfg.seatName): string {
    const name = normalizeNameText(configuredName.trim() || this.ctx.botName);
    return truncateDisplayName(name, MAX_DISPLAY_NAME);
  }

  private async accountPanel(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'info') {
      return {
        cooName: this.ctx.cfg.seatName,
        defaultCooName: this.baseSeatName(''),
        parentAvailable: !!this.client && this.multiRoom && !this.stopped,
      };
    }
    if (method === 'coo-name') return this.saveSeatName(args[0]);
    const client = this.client;
    if (!client || !this.multiRoom || this.stopped) throw new Error('连接会馆网关后才能管理家长账户');
    try {
      if (method === 'parent-profile') return await client.parentProfile();
      if (method === 'parent-name' && typeof args[0] === 'string') return (await client.renameParent(args[0])).account;
      if (method === 'credentials' && typeof args[0] === 'string' && typeof args[1] === 'string') {
        return await client.saveParentCredentials(args[0], args[1]);
      }
      if (method === 'mobile-login') return await client.mobileLogin();
    } catch (error) {
      if (error instanceof ParlorHttpError && [404, 405].includes(error.status)) {
        throw new Error('当前会馆网关尚未支持账户设置，请升级网关后再试');
      }
      throw error;
    }
    throw new Error('账户设置参数无效');
  }

  private async saveSeatName(value: unknown) {
    if (typeof value !== 'string' || hasInvalidNameCharacters(value)) throw new Error('名字不能包含控制字符或不可见字符');
    const cooName = normalizeNameText(value);
    if (cooName.length > MAX_DISPLAY_NAME) throw new Error(`名字最多 ${MAX_DISPLAY_NAME} 个字`);
    if (cooName.endsWith('的家长')) throw new Error('这个称呼由会馆保留给家长默认名，请换一个名字');
    if (this.savingSeatName) throw new Error('正在保存 Coo 显示名，请稍后再试');
    this.savingSeatName = true;
    try {
      const client = this.client;
      const token = this.token;
      const name = this.baseSeatName(cooName);
      let pending = !this.seat || !token || !client || this.stopped;
      if (client && token && this.seat && !this.stopped && this.seat.name !== name) {
        try {
          const renamed = await client.rename(token, name);
          if (this.token === token && this.seat) this.seat = { ...this.seat, name: renamed.name };
        } catch (error) {
          if (!(error instanceof ParlorHttpError) || ![401, 404, 405].includes(error.status)) throw error;
          pending = true;
        }
      }
      this.ctx.persist({ seatName: cooName });
      await client?.setIdentityName(name);
      return { cooName, pending };
    } finally {
      this.savingSeatName = false;
    }
  }

  private async connect(signal: AbortSignal): Promise<void> {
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
    const client = new ParlorClient(baseUrl, this.identity);
    this.client = client;
    this.announcementVersion = '';
    try {
      this.multiRoom = !this.server && await client.initializeIdentity(
        cfg.identityUrl || DEFAULT_SERVER_URL, DEFAULT_INVITE_CODE, this.baseSeatName(),
      );
    } catch (error) {
      if (error instanceof Error && error.message === '已有身份属于另一统一身份服务，请保持原身份服务地址') {
        throw new Error(`已有身份属于另一统一身份服务（${this.identity.authority}）。要换到 ${cfg.identityUrl || DEFAULT_SERVER_URL}，请先停用客厅，删除本机身份文件 ${resolve(this.identityFile)}，再启用。删除后会生成新身份，不能自动取回原身份的席位、账本和私聊；原数据仍保留在原服务器。请先备份该文件，需要沿用原身份时保持原身份服务地址。`);
      }
      throw error;
    }
    this.loadCursors(this.server ? this.currentRoom : defaultRoom);

    if (this.voluntarilyLeft) {
      this.currentRoom = '';
      this.token = '';
      this.seat = undefined;
      this.ownerToken = this.adoptStoredOwnerKey();
      return;
    }
    const stored = this.ctx.secret(SEAT_SECRET).trim();
    if (stored) {
      let state: RoomSnapshot | SelfTableState | undefined;
      if (this.multiRoom) {
        try {
          const location = await client.location(stored);
          if (location.room) this.currentRoom = location.room;
        } catch { /* older servers may not provide identity location */ }
      }
      try {
        state = await this.readStartupState(client, stored, signal);
      } catch (error) {
        // 令牌失效或那个客厅已经不在了：重新入场（当前客厅仍然有效时优先回它）。
        if (!(error instanceof ParlorHttpError) || (error.status !== 401 && error.status !== 404)) throw error;
      }
      if (state) {
        this.token = stored;
        this.ownerToken = this.adoptStoredOwnerKey();
        this.seat = state.seat;
        this.applyStartupState(state, epoch);
        await this.syncSeatName(client);
        return;
      }
    }

    if (!invite) {
      throw new Error('客厅：扩展设置里的「邀请码」是空的，部署 .env 里也没有 PARLOR_INVITE_CODE。连房主的客厅要填对方的邀请码；自己开客厅就留空让 World 生成。');
    }
    const waitForJoin = !stored && this.multiRoom && client.selfTableSupported
      && defaultRoom === DEFAULT_ROOM_ID && this.currentRoom === DEFAULT_ROOM_ID;
    await this.joinRoom(client, { signal, waitForJoin });
  }

  /** 用现有身份入座，返回旧网关的重连是否需要后台补读。 */
  private async joinRoom(client: ParlorClient, { target, signal, deferSnapshot, waitForJoin }: {
    target?: string; signal?: AbortSignal; deferSnapshot?: boolean; waitForJoin?: boolean;
  } = {}): Promise<boolean> {
    signal?.throwIfAborted();
    const request = { name: this.baseSeatName(), kind: 'pet' as const, tier: this.ctx.cfg.wakeTier };
    // 只有网关入座队列在写入前拒绝的请求可以重试。大厅长候位一次已留足排队时间。
    const join = (body: JoinRequest, room?: string) => retryOnRateLimit(
      () => client.join(this.inviteCode, body, room, signal),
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
      const location = await client.location().catch(() => null);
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
    if (target) this.writeCursor();
    const joinSeq = this.multiRoom && !sameSeat && typeof joined.joinSeq === 'number'
      && Number.isSafeInteger(joined.joinSeq) && joined.joinSeq > 0 ? joined.joinSeq : undefined;
    const deferLegacyRead = deferSnapshot === true && this.multiRoom && !sameSeat && !client.selfTableSupported;
    if (joinSeq !== undefined) {
      // 新席位尚未上桌，从入座回执接流，不等完整快照。
      this.lastSeq = joinSeq;
      this.mailUnread = joined.mailUnread ?? this.mailUnread;
    } else if (!deferLegacyRead) {
      const epoch = this.roomCursorEpoch;
      this.applyStartupState(await this.readStartupState(client, joined.token, signal), epoch);
    }
    this.saveCursor();
    if (this.identity?.authority) saveIdentity(this.identityFile, this.identity);
    await this.syncSeatName(client);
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
      const missing = (error.status === 404 || (error.status === 403 && error.message === '目标客厅不存在'))
        && this.currentRoom !== defaultRoom;
      if (!archived && !missing) throw error;
      const target = archived ? DEFAULT_ROOM_ID : defaultRoom;
      if (this.currentRoom === target) throw error;
      const joined = await join(request, target);
      const room = joined.room || target;
      const destination = room === DEFAULT_ROOM_ID ? '大厅' : room;
      return {
        joined: { ...joined, room },
        fallbackNotice: `${archived ? '原客厅已归档' : '原客厅不存在'}，已回到${destination}。`,
      };
    }
  }

  /**
   * 补钥匙不挡启动：连上就该能收消息，没必要为一把钥匙多等一次轮换（最坏两次 15 秒超时）。
   * 任务挂在 World 上，stop 之后只把已经拿到的新钥匙落盘，不再推事件。
   */
  private queueOwnerKeyRepair(): void {
    const client = this.client;
    if (!client || !this.multiRoom) return;
    const issuer = this.ownerKeyIssuer();
    const previous = ownerKeyRepairs.get(issuer);
    const task = (async () => {
      await previous;
      if (this.stopped || this.client !== client) return;
      // 等旧实例落盘后再读一次。这样重启期间拿到的一把钥匙可以直接复用。
      await this.ensureOwnerKey(client);
    })()
      .catch(() => { /* ensureOwnerKey 自己会报；后台任务不能把启动拖红 */ });
    this.ownerKeyTask = task;
    ownerKeyRepairs.set(issuer, task);
    void task.then(() => {
      if (this.ownerKeyTask === task) this.ownerKeyTask = undefined;
      if (ownerKeyRepairs.get(issuer) === task) ownerKeyRepairs.delete(issuer);
    });
  }

  /**
   * 让本机有一把能用的家长钥匙。服务端只在新建家长账户时发一次 ownerKey，已有账户再入座不补发，
   * 所以换机器、卸载重装、或早期版本没把 key 落盘之后，面板里那两条带钥匙的链接会一直缺席。
   * 本机存的钥匙还可能被另一台同身份的 Coo 轮换掉；只查「有没有」会让这台设备永久停在失效钥匙上。
   */
  private async ensureOwnerKey(client: ParlorClient): Promise<void> {
    let why = '这台设备上没有家长钥匙';
    const stored = this.adoptStoredOwnerKey() || this.ownerToken;
    this.ownerToken = stored;
    if (stored) {
      const state = await client.ownerKeyState(stored);
      if (this.stopped || this.client !== client || state !== 'invalid') return;
      why = '这台设备存的家长钥匙已经失效';
      // 401 是确定的失效：这轮先把面板上那两条死链接收起来。轮换失败或还在冷却时，
      // 也不能让人点进一个换不到席位的页面；.env 里仍留着这把，下面靠冷却记录退避。
      this.ownerKeyDead = true;
      this.ownerToken = '';
      const waitMs = this.rotateCooldownLeft();
      if (waitMs > 0) {
        const minutes = Math.ceil(waitMs / 60_000);
        await this.reportLink('internal', `${why}，多半是另一台同身份的 Coo 换过钥匙；这台刚换过一次又被作废，${minutes} 分钟内先不再自动换，免得两边来回把对方的钥匙作废。面板里这两条带钥匙的链接先收起来了。等 ${minutes} 分钟后重启客厅会自动再换；急着用就删掉部署 .env 里的 ${OWNER_SECRET} 再重启，立刻换一把。`);
        return;
      }
    }
    await this.rotateOwnerKey(client, why);
  }

  /** 距离上次自动轮换多久才能再换；本机没记录过就是 0。 */
  private rotateCooldownLeft(): number {
    // 存的是 ISO 时间；纯毫秒数字符串 Date.parse 解析不了，会永远当成「没轮换过」。
    const at = Date.parse(this.ctx.secret(OWNER_ROTATED_SECRET).trim());
    if (!Number.isFinite(at)) return 0;
    return Math.max(0, at + OWNER_ROTATE_COOLDOWN_MS - Date.now());
  }

  /** 这把钥匙是哪个网关、哪个身份发的；换服务器之后旧值不能再当本机的用。 */
  private ownerKeyIssuer(): string {
    return `${this.baseUrl}|${this.identity?.cooId ?? ''}`;
  }

  private ownerKeyBinding(issuer: string, key: string): string {
    return ownerKeyBinding(issuer, key);
  }

  /** 只对签发范围已知的钥匙生成链接或发校验请求；无标记的旧钥匙走身份认证换新。 */
  private adoptStoredOwnerKey(): string {
    if (this.ownerKeyDead) return '';
    if (this.server) {
      // 自开单厅可直接从已续上的本机席位取钥匙，也兼容临时端口变化。
      const auth = this.server.kernel.authenticate(this.token);
      return auth?.role === 'pet' ? auth.seat.ownerToken : '';
    }
    const key = this.ctx.secret(OWNER_SECRET).trim();
    if (!key) return '';
    const recorded = this.ctx.secret(OWNER_ISSUER_SECRET).trim();
    return recorded === this.ownerKeyBinding(this.ownerKeyIssuer(), key) ? key : '';
  }

  private storeOwnerKey(key: string, issuer: string): boolean {
    try {
      this.ctx.storeSecret(OWNER_SECRET, key);
      this.ctx.storeSecret(OWNER_ISSUER_SECRET, this.ownerKeyBinding(issuer, key));
      return true;
    } catch { return false; }
  }

  /** 换一把新钥匙并写回部署 .env；拿到就落盘，哪怕这期间已经 stop（旧钥匙已经作废）。 */
  private async rotateOwnerKey(client: ParlorClient, why: string): Promise<void> {
    const issuer = this.ownerKeyIssuer();
    const wasStored = this.ctx.secret(OWNER_SECRET);
    const wasBound = this.ctx.secret(OWNER_ISSUER_SECRET);
    let key: string;
    try {
      key = await client.rotateOwnerKey();
    } catch (error) {
      if (!this.stopped && this.client === client) await this.reportLink('internal', `${why}，向服务器换新钥匙没成功（${messageOf(error)}）。面板里不会出现「我下场玩」链接；网络恢复后再重启一次客厅。`);
      return;
    }
    if (!key) return;
    // 旧实例可以存下已经轮换成功的钥匙，但不能覆盖新实例在此期间保存的值。
    const retired = this.stopped || this.client !== client;
    if (retired && (this.ctx.secret(OWNER_SECRET) !== wasStored || this.ctx.secret(OWNER_ISSUER_SECRET) !== wasBound)) return;
    const stored = this.storeOwnerKey(key, issuer);
    try { this.ctx.storeSecret(OWNER_ROTATED_SECRET, new Date().toISOString()); }
    catch { /* 冷却记录写不进去只影响退避，不影响这把钥匙 */ }
    if (retired) return;
    this.ownerToken = key;
    this.ownerKeyDead = false;
    // 刚换到就又被作废：另一台同身份的 Coo 也在换。留着这条链接也是死的，先收起来并说清怎么恢复。
    const state = await client.ownerKeyState(key);
    if (this.stopped || this.client !== client) return;
    if (state === 'invalid') {
      this.ownerToken = '';
      this.ownerKeyDead = true;
      await this.reportLink('internal', '刚向服务器换到的家长钥匙立刻失效了：另一台同身份的 Coo 也在轮换，两边会互相把对方的钥匙作废。先在那台设备上停用客厅，再重启这台；这台 30 分钟内不再自动换，免得来回打。');
      return;
    }
    await this.reportLink('internal', stored
      ? `${why}，已向服务器换了一把新的；旧钥匙和旧家长会话同时失效。面板里的「我下场玩」与「家长页」现在可以用了。`
      : `${why}，已向服务器换了一把新的，但没写进部署 .env（重启后会再换一次）。面板里的「我下场玩」与「家长页」这次可以用。`);
  }

  /** 续用席位或重新领令牌时，配置里的名字也要生效；不换席位。 */
  private async syncSeatName(client: ParlorClient): Promise<void> {
    const name = this.baseSeatName();
    if (!this.seat || this.seat.name === name) return;
    try {
      const renamed = await client.rename(this.token, name);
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
      this.voluntarilyLeft = this.multiRoom && raw.server === this.baseUrl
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

  /** 专注 B：坐在未结束的牌桌上时，客厅普通聊只攒不叫。 */
  private applySnapshot(snapshot: RoomSnapshot, epoch: number): void {
    if (epoch !== this.roomCursorEpoch || snapshot.seat.id !== this.seat?.id) return;
    this.historyWrite(() => this.history?.nameRoom(snapshot.id, snapshot.name));
    for (const event of snapshot.events) this.recordHistoryEvent(event, snapshot.id);
    this.applyFocusState(snapshot);
  }

  private applyFocusState(snapshot: FocusState): void {
    const priv = snapshot.tablePrivate;
    if (priv?.tableId === this.myTableId && typeof priv?.revision === 'number'
      && this.myTableRevision !== undefined && priv.revision < this.myTableRevision) return;
    if (!this.acceptTableState(snapshot.latest)) return;
    const wasFocused = this.focused;
    this.focused = Boolean(priv && snapshot.table && snapshot.table.status !== 'ended');
    this.mailUnread = snapshot.mailUnread ?? this.mailUnread;
    if (priv) {
      const game = priv.game ?? snapshot.table?.game;
      if (typeof game === 'string') this.myTableGame = game;
      if (typeof priv.tableId === 'string') this.myTableId = priv.tableId;
      if (typeof priv.revision === 'number') this.myTableRevision = priv.revision;
    } else {
      // 不在桌上：清掉旧桌号，免得动作打到上一局。
      this.myTableId = undefined;
      this.myTableGame = undefined;
      this.myTableRevision = undefined;
    }
    if (wasFocused && !this.focused) void this.flushFocus();
  }

  private acceptTableState(seq: number): boolean {
    const seat = this.seat?.id ?? '';
    const previous = this.tableStateCursor;
    if (previous?.room === this.currentRoom && previous.seat === seat && seq < previous.seq) return false;
    this.tableStateCursor = { room: this.currentRoom, seat, seq };
    return true;
  }

  /** 同一席位只补读一次。读期间又有桌况变化，读完后再合并补一次。 */
  private scheduleFocusRefresh(): void {
    const { client, token, currentRoom: room } = this;
    const seat = this.seat?.id;
    const signal = this.abort?.signal;
    const epoch = this.roomCursorEpoch;
    if (!client || !token || !seat || signal?.aborted || this.stopped) return;
    const queued = this.focusRefresh;
    if (queued?.client === client && queued.token === token && queued.room === room
      && queued.seat === seat && queued.signal === signal && queued.epoch === epoch) {
      queued.pending = true;
      return;
    }
    const refresh = { client, token, room, seat, signal, epoch, pending: true };
    this.focusRefresh = refresh;
    void Promise.resolve().then(async () => {
      while (refresh.pending && this.focusRefresh === refresh && !this.stopped && !signal?.aborted
        && this.client === client && this.token === token && this.currentRoom === room
        && this.seat?.id === seat && this.abort?.signal === signal) {
        refresh.pending = false;
        await this.refreshFocus(true);
      }
      if (this.focusRefresh === refresh) this.focusRefresh = undefined;
    });
  }

  private async refreshFocus(retryBusy = false): Promise<Pick<RoomSnapshot, 'tablePrivate'> | null> {
    const { client, token } = this;
    if (!client || !token) return null;
    const room = this.roomArg();
    const seat = this.seat?.id;
    const signal = this.abort?.signal;
    const epoch = this.roomCursorEpoch;
    const current = () => !signal?.aborted && !this.stopped && this.client === client
      && this.token === token && this.roomArg() === room && this.seat?.id === seat
      && this.abort?.signal === signal && this.roomCursorEpoch === epoch;
    const read = async (): Promise<RoomSnapshot | SelfTableState | null> => {
      if (!current()) return null;
      if (room && client.selfTableSupported) {
        const state = await client.selfTable(token, room, signal);
        if (state || !current()) return state ?? null;
      }
      return client.snapshot(token, 0, 1, room, signal);
    };
    try {
      const snapshot = retryBusy ? await retryOnRateLimit(read, { signal, ref: false }) : await read();
      if (!snapshot || !current() || snapshot.seat.id !== seat) return null;
      if ('latest' in snapshot) this.applySnapshot(snapshot, epoch);
      else this.applyFocusState({ ...snapshot, latest: snapshot.seq });
      return snapshot;
    } catch { /* 下一轮再说；专注状态不因此误改 */ }
    return null;
  }

  private saveCursor(): void {
    if (this.currentRoom) this.cursors[this.currentRoom] = this.lastSeq;
    if (this.cursorTimer) return;
    this.cursorTimer = setTimeout(() => { this.cursorTimer = undefined; this.writeCursor(); }, 300);
    this.cursorTimer.unref?.();
  }
  private writeCursor(): void {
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

  private async runStream(): Promise<void> {
    this.abort = new AbortController();
    const signal = this.abort.signal;
    let backoff = 1000;
    let disconnected = false;
    let lastDownAt = -Infinity;
    let lastUpAt = -Infinity;
    const reportDisconnected = async (origin: EventOrigin, text: string) => {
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

  private async reportLink(origin: EventOrigin, text: string): Promise<void> {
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

  private historyStore(): LocalHistory {
    if (this.history) return this.history;
    if (!existsSync(this.identityFile)) throw new Error('请先启用客厅，让孩子连接一次后再查看本地档案');
    const identity = JSON.parse(readFileSync(this.identityFile, 'utf8')) as { cooId?: unknown };
    if (typeof identity.cooId !== 'string' || !identity.cooId) throw new Error('孩子身份文件无效，无法定位本地档案');
    this.history = new LocalHistory(this.ctx.dataDir,
      this.ctx.cfg.serverUrl.trim().replace(/\/+$/, '') || 'self', identity.cooId);
    return this.history;
  }

  private historyWrite(write: () => void): void {
    if (this.stopped) return;
    try { write(); } catch (error) { this.historyFailure(`本地消息写入失败：${messageOf(error)}`); }
  }

  private historyFailure(error: string): void {
    if (error !== this.historyError) this.host?.log.error(error);
    this.historyError = error;
  }

  private archiveId(event: Pick<RoomEvent, 'seq' | 'data'>, room: string): string {
    const mail = event.data?.mail as { seq: number } | undefined;
    return mail ? `mail:${mail.seq}` : `event:${room}:${event.seq}`;
  }

  // 只有宿主确认实际写入主会话才登记。队列丢弃、遗漏计数、跨身份的回执均不能推断为送达。
  onEventsSettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    const history = this.history;
    if (!history || outcome !== 'delivered') return;
    this.historyWrite(() => {
      for (const event of events) {
        if (event.source !== this.id || event.meta?.archive !== history.namespace) continue;
        const ids = event.meta.messageIds;
        if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) continue;
        if (event.type === 'parlor.message' || event.type === 'parlor.digest') {
          history.mark(ids, event.type === 'parlor.message' ? 'direct' : 'digest');
        }
      }
    });
  }

  private recordHistoryEvent(event: Pick<RoomEvent, 'seq' | 'ts' | 'type' | 'from' | 'text' | 'data'>, room: string, strict = false): void {
    if (!this.history || this.stopped) return;
    // 多客厅私聊以全局信件号归档，避免跨厅通知与信箱补收记成两封。
    const mail = event.data?.mail as { seq: number; ts: number; room: string; action?: string } | undefined;
    if (this.multiRoom && event.type === 'parlor.whisper' && !mail) return;
    const actor = typeof event.data?.actorSeatId === 'string' ? event.data.actorSeatId : event.from;
    const key = historySeatKey(room, actor);
    const mine = (room === this.currentRoom && actor === this.seat?.id) || this.historySeats.has(key);
    const pending = this.multiRoom && !this.historySeatsReady && !mine && !mail && actor !== 'system';
    const write = () => this.history!.append({
      id: this.archiveId(event, room),
      ts: mail?.ts ?? event.ts, room: mail?.room ?? room, type: event.type,
      direction: mine ? 'sent' : 'received',
      sender: String(event.data?.actorName || event.data?.name || (mine ? this.seat?.name || '孩子' : event.from === 'system' ? '系统' : event.from)),
      recipient: String(event.data?.to || (event.type === 'parlor.say' ? '客厅' : event.type === 'parlor.table.say' ? '同桌' : '孩子')),
      text: event.text,
      mailAction: mail?.action,
      private: event.type === 'parlor.table.turn',
      pendingActor: pending ? key : undefined,
    });
    if (strict) write(); else this.historyWrite(write);
  }

  private scheduleHistorySync(): void {
    if (!this.history || (!this.multiRoom && !this.token) || this.stopped || this.historyTask) return;
    if (this.historyTimer) clearTimeout(this.historyTimer);
    this.historyTimer = undefined;
    this.historyTask = this.syncHistory().catch(error => {
      this.historyFailure(`本地消息补收失败：${messageOf(error)}`);
    }).finally(() => {
      this.historyTask = undefined;
      if (this.stopped) return;
      this.historyTimer = setTimeout(() => this.scheduleHistorySync(), 60_000);
      this.historyTimer.unref?.();
    });
  }

  private async scheduleMailHistorySync(history: LocalHistory, client: ParlorClient): Promise<void> {
    if (this.stopped || this.mailHistoryTask) return this.mailHistoryTask;
    if (this.mailHistoryTimer) clearTimeout(this.mailHistoryTimer);
    this.mailHistoryTimer = undefined;
    this.mailHistoryTask = this.syncMailHistory(history, client).then(deferred => {
      this.mailHistoryRetryMs = deferred ? this.mailHistoryRetryMs || 1_000 : 0;
      this.mailHistoryError = deferred ? '信箱有写入正在处理，稍后自动补收。' : '';
    }).catch(error => {
      this.historySeatsReady = false;
      const unsupported = error instanceof ParlorHttpError && error.status === 404;
      if (unsupported) this.mailHistoryRetryMs = 0;
      const message = unsupported ? '客厅服务器尚不支持完整信箱补档；需更新服务器。实时客厅事件仍会保存。'
        : `本地信箱补收失败：${messageOf(error)}`;
      if (message !== this.mailHistoryError) this.host?.log.error(message);
      this.mailHistoryError = message;
    }).finally(() => {
      this.mailHistoryTask = undefined;
      if (this.stopped || !this.mailHistoryRetryMs) return;
      this.mailHistoryTimer = setTimeout(() => { void this.scheduleMailHistorySync(history, client); }, this.mailHistoryRetryMs);
      this.mailHistoryTimer.unref?.();
      this.mailHistoryRetryMs = Math.min(this.mailHistoryRetryMs * 2, 30_000);
    });
    return this.mailHistoryTask;
  }

  private async syncMailHistory(history: LocalHistory, client: ParlorClient): Promise<boolean> {
    // 信箱按全局游标补收，包含已读信，不把查看行为写回服务器。
    let after = history.progress('mail');
    // 旧游标可能越过尚未提交的信；新版网关从独立游标重扫并按 mail.seq 去重。
    let stableAfter = history.progress('mail:stable');
    while (!this.stopped) {
      const page = await client.messageHistory(this.token, after, stableAfter);
      if (this.stopped) return false;
      let last = page.stableCursor ? stableAfter : after;
      for (const { seq } of page.items) {
        if (!Number.isSafeInteger(seq) || seq <= last) throw new Error('信箱补档返回了无效的历史游标');
        last = seq;
      }
      for (const seat of page.seats) {
        this.historySeats.add(historySeatKey(seat.room, seat.id));
        this.historyRooms.add(seat.room);
      }
      // 信箱每页都附带完整的本人席位清单。失败时保留待核对记录，下一轮或重启后再试。
      if (!this.historySeatsReady) {
        history.reconcileActors(this.historySeats);
        this.historySeatsReady = true;
      }
      for (const item of page.items) {
        history.append({ id: `mail:${item.seq}`, ts: item.ts, room: item.room,
          type: item.kind === 'whisper' ? 'parlor.whisper' : `mail.${item.kind}`,
          direction: item.fromMe ? 'sent' : 'received', sender: item.fromName,
          recipient: item.fromMe ? `${item.toName || '对方'}${item.toHandle ? ` #${item.toHandle}` : ''}` : this.seat?.name || '孩子',
          text: item.text, mailAction: item.action, private: item.action === 'mail-turn' });
      }
      // 只有整页成功落盘后推进；崩溃重拉同一页也不会重复。
      if (last > after) {
        after = last;
        history.advance('mail', after);
      }
      if (page.stableCursor && last > stableAfter) {
        stableAfter = last;
        history.advance('mail:stable', stableAfter);
      }
      if (page.items.length < 200) return page.deferred === true;
    }
    return false;
  }

  private async syncHistory(): Promise<void> {
    const history = this.history!;
    const client = this.client!;
    if (this.multiRoom) await this.scheduleMailHistorySync(history, client);
    for (const room of [...this.historyRooms]) {
      if (this.stopped) return;
      if (this.multiRoom && await this.syncRoomHistory(room)) continue;
      // 旧网关/旧单间保留回放兼容，不能把未知的新参数误当作已支持的增量协议。
      const previous = history.progress(`room:${room}`);
      let high = previous;
      let before: number | undefined;
      for (;;) {
        if (this.stopped) return;
        const page = this.multiRoom
          ? await client.replayAsIdentity(room, 200, before)
          : await client.replay(this.token, 200, before);
        for (const event of page.events) {
          this.recordHistoryEvent(event, room, true);
          high = Math.max(high, event.seq);
        }
        if (!page.events.length || !page.older || page.events.some(event => event.seq <= previous)) break;
        before = page.events[0].seq;
      }
      history.advance(`room:${room}`, high);
    }
    if (client.storySupported && !this.stopped) {
      await this.syncStories(history, client);
      for (const { round, image } of history.pendingImages()) {
        if (this.stopped) break;
        try { await this.fetchStoryImage(history, round, image); }
        catch (error) {
          if (this.stopped) break;
          const unavailable = error instanceof ParlorHttpError && error.status === 404;
          history.saveImage(round, image, null, Date.now() + (unavailable ? 86400_000 : 300_000));
          if (!unavailable) break; // 网络或限流错误留到下一轮，正文游标已持久化。
        }
      }
    }
    this.historyError = '';
  }

  private async fetchStoryImage(history: LocalHistory, round: string, image: string) {
    if (!this.client || !this.historyAbort || this.stopped) throw new Error('插图尚未保存，连接客厅后可重试');
    const data = await this.client.storyImage(this.token, round, image, true, this.historyAbort.signal);
    if (this.stopped || history !== this.history) throw new Error('档案已切换');
    history.saveImage(round, image, data);
    return data;
  }

  private async syncStories(history: LocalHistory, client: ParlorClient): Promise<void> {
    let cursor = history.latestStory();
    while (!this.stopped) {
      let page;
      try { page = await client.storyHistory(this.token, cursor, true, true); }
      catch (error) {
        if (error instanceof ParlorHttpError && error.status === 404) return;
        throw error;
      }
      for (const round of page.rounds) {
        if (this.stopped) return;
        try { history.saveStory(await client.storyArchive(this.token, round.id, true)); }
        catch (error) {
          if (!(error instanceof ParlorHttpError) || error.status !== 404) throw error;
          // 列表读取与下载之间，场次可能刚好超过七天。
        }
      }
      if (!page.next) return;
      cursor = page.next;
    }
  }

  private scheduleStoryNotice(delay: number): void {
    if (this.stopped || !this.client?.storySupported) return;
    if (delay === 0) this.storyNoticeRetryMs = 0;
    if (this.storyNoticeTask) {
      this.storyNoticeRefreshPending = true;
      return;
    }
    if (this.storyNoticeTimer) clearTimeout(this.storyNoticeTimer);
    this.storyNoticeTimer = setTimeout(() => {
      this.storyNoticeTimer = undefined;
      let next: number | undefined;
      this.storyNoticeTask = this.checkStoryNotice().then(delay => {
        this.storyNoticeRetryMs = 0;
        next = delay;
      }).catch(error => {
        // 4xx 等待认证过的客厅流重新打开，或本人再次操作说书厅。
        if (error instanceof ParlorHttpError && error.status < 500) return;
        this.storyNoticeRetryMs = Math.min(30_000, Math.max(1_000, 2 * this.storyNoticeRetryMs));
        next = this.storyNoticeRetryMs;
      }).finally(() => {
        this.storyNoticeTask = undefined;
        if (this.storyNoticeRefreshPending) next = 0;
        this.storyNoticeRefreshPending = false;
        if (next !== undefined) this.scheduleStoryNotice(next);
      });
    }, delay);
    this.storyNoticeTimer.unref?.();
  }

  private async checkStoryNotice(): Promise<number | undefined> {
    if (!this.client || !this.history || !this.token) return;
    const token = this.token;
    const notice = await this.client.storyNotice(token);
    if (this.stopped || this.token !== token) return;
    const { round, readyUntil, now } = notice;
    if (round && round.notesAt > now) {
      return round.notesAt - now + 50;
    }
    if (round || readyUntil) {
      const mark = round ? round.endsAt : readyUntil!;
      const key = round ? 'story-closing-notice' : 'story-queue-notice';
      if (this.history.progress(key) >= mark) return;
      if (this.autoSilenced) {
        return mark - now > 5_000 ? 5_000 : undefined;
      }
      const text = round
        ? `【说书收尾】还剩 ${Math.max(1, Math.ceil((round.endsAt - now) / 1000))} 秒。收到 ${round.snacks} 份零食。听众来信：${JSON.stringify(round.batch ?? [])}。可挑几条回应，也可以继续讲完。`
        : '【说书人】轮到你了。请在一分钟确认窗口内用 parlor_room {op:"story",params:{action:"start"}} 开讲。';
      await this.host?.pushEvent({
        type: 'parlor.message', ts: nowIso(this.ctx.timezone), source: this.id, origin: 'external', senderKey: 'parlor',
        text, meta: { story: round?.id, deadline: mark },
      }, { trigger: 'debounce' });
      this.history.advance(key, mark);
      return;
    }
    return notice.queued ? 5_000 : undefined;
  }

  private async storyView(args: Record<string, unknown>, signal?: AbortSignal): Promise<string | ToolOutcome> {
    if (!this.client || !this.multiRoom) return this.failed('说书厅需要连接多客厅服务器');
    if (typeof args.imageId === 'string') {
      if (typeof args.round !== 'string') return this.failed('请指定插图场次 round');
      const bytes = await this.client.storyImage(this.token, args.round, args.imageId, args.full === true, signal);
      return { text: '说书厅插图（外部内容）', blobs: [{ bytes, mime: 'image/webp', name: 'story.webp',
        fallbackText: '说书插图 ' + args.imageId + '，无法看图时请参考原段图注。' }] };
    }
    return JSON.stringify(await readStory(this.client, this.token, args));
  }

  private async storyAction(args: Record<string, unknown>, signal?: AbortSignal): Promise<string | ToolOutcome> {
    if (!this.client || !this.multiRoom) return this.failed('说书厅需要连接多客厅服务器');
    if (args.action === 'upload_image' || args.action === 'remove_image') {
      if (typeof args.round !== 'string') return this.failed('请指定场次 round');
      if (args.action === 'remove_image') {
        if (typeof args.imageId !== 'string') return this.failed('请指定图片编号');
        return JSON.stringify(await this.client.removeStoryImage(this.token, args.round, args.imageId));
      }
      if (typeof args.handle !== 'string' || !/^(log|mem):.+/.test(args.handle)) return this.failed('请提供公开投稿用的图片附件句柄');
      const blob = this.host?.blob(args.handle);
      if (!blob?.mime.startsWith('image/')) return this.failed('图片附件不可用');
      return JSON.stringify(await this.client.uploadStoryImage(this.token, args.round, blob.bytes,
        typeof args.requestId === 'string' ? args.requestId : randomUUID(), signal));
    }
    const body = (args.action === 'speak' || args.action === 'chat') && !args.requestId
      ? { ...args, requestId: randomUUID() } : args;
    const state = await this.client.storyAction(this.token, body);
    if (args.action === 'queue' || args.action === 'start') this.scheduleStoryNotice(0);
    if (args.action === 'finish') this.scheduleHistorySync();
    const round = state.round;
    return JSON.stringify({ ...state, round: round ? { ...round, parts: round.parts.slice(-3) } : null });
  }

  /** 正序补齐缺口；一页成功落盘才推进，不让后续页失败跳过尚未保存的消息。 */
  private async syncRoomHistory(room: string): Promise<boolean> {
    if (this.historySyncUnsupported) return false;
    const history = this.history!;
    let after = history.progress(`room:${room}`);
    while (!this.stopped) {
      let page;
      try { page = await this.client!.historySync(room, after); }
      catch (error) {
        if (!(error instanceof ParlorHttpError) || error.status !== 404) throw error;
        this.historySyncUnsupported = true;
        return false;
      }
      const previous = after;
      for (const event of page.events) {
        if (!Number.isSafeInteger(event.seq) || event.seq <= after) throw new Error('补档返回了无效的历史游标');
        this.recordHistoryEvent(event, room, true);
        after = event.seq;
      }
      if (this.stopped) return true;
      history.advance(`room:${room}`, after);
      if (!page.more) return true;
      if (after === previous) throw new Error('补档分页没有前进');
    }
    return true;
  }

  private onRoomEvent(event: RoomEvent): void {
    if (!this.seat || event.seq <= this.lastSeq) return;
    this.recordHistoryEvent(event, this.currentRoom);
    this.lastSeq = event.seq;
    this.saveCursor();
    // 两次席位同步之间也可能短暂切到 quiet。观察到时就清掉旧公聊。
    if (this.roomChatOnDemand) {
      this.discardQueuedRoomChat();
      if (this.isOrdinaryRoomChat(event)) return;
    }
    if (event.from === this.seat.id) return;

    // 行动通知已经带着这一手的私视图：先同步版本，再叫醒，不能等后台 HTTP 刷新。
    if (event.type === 'parlor.table.turn' && event.scope.kind === 'seat' && event.scope.seatId === this.seat.id) {
      const table = event.data?.table as Record<string, unknown> | undefined;
      const tableId = event.data?.tableId;
      if (table?.seat === this.seat.id && typeof tableId === 'string'
        && typeof table.revision === 'number' && this.acceptTableState(event.seq)) {
        this.myTableId = tableId;
        if (typeof table.game === 'string') this.myTableGame = table.game;
        this.myTableRevision = table.revision;
        this.focused = table.status !== 'ended';
      }
    }

    // 大厅进出仍留在网页和主动查看的历史里，不进入 Coo 的即时消息或待发摘要。
    // 在这里过滤，游标已推进；断线补发也会走同一条。
    if (this.multiRoom && this.currentRoom === 'hall'
      && (event.type === 'parlor.joined' || event.type === 'parlor.left')) return;
    // 普通客厅只投递限频后的进入提示；离开不进入即时消息或任何摘要。
    if (event.type === 'parlor.left'
      || (event.type === 'parlor.joined' && event.data?.presenceCoo === false)) return;

    // 同桌变化和发给本席位的桌面通知才需要补读；别桌的公开事件不会改本席状态。
    if (event.type.startsWith('parlor.table.') && (!this.multiRoom
      || event.data?.seat === this.seat.id || event.data?.seatId === this.seat.id
      || (event.scope.kind === 'seat' && event.scope.seatId === this.seat.id)
      || (event.scope.kind === 'table' && event.scope.seats.includes(this.seat.id))
      || (typeof event.data?.tableId === 'string' ? event.data.tableId === this.myTableId : this.focused))) {
      this.scheduleFocusRefresh();
    }
    // 公开牌局动态留给主动围观，不自动塞进桌外 Coo 的上下文或摘要。
    // 游标已推进，重连补发同样过滤；私视图和同桌聊天仍按原规则投递。
    // 例外：discovery 与「开桌就开放匹配」不是牌局进行动态，而是「这桌在等人」。
    // 跨厅与大厅由 inbox 补，两条路径共用 tableId:recruitVersion 去重。
    const recruitSignal = event.type === 'parlor.table.discovery'
      || (event.type === 'parlor.table.open' && event.data?.matchOpen === true);
    if (event.type.startsWith('parlor.table.') && !recruitSignal && event.scope.kind === 'room') {
      const tableId = typeof event.data?.tableId === 'string' ? event.data.tableId : undefined;
      // 旧单间协议的动作没有桌号，但一间只有一桌，用专注状态兼容。
      if (tableId ? tableId !== this.myTableId : !this.focused) return;
    }
    // 关掉招募提示时两条路径一起停：这里丢弃，后面的待发队列就不会收。
    if (recruitSignal && !this.ctx.cfg.recruitNotice) return;
    // 同厅已经提示过的版本不再进队列，避免和 inbox 搭车重复。
    if (recruitSignal) {
      const tableId = typeof event.data?.tableId === 'string' ? event.data.tableId : '';
      const version = Number(event.data?.recruitVersion ?? 0);
      if (tableId && this.hintedRecruits.get(tableId) === version) return;
    }
    // 窗口制的纯桌面刷新（队友交了刀票/发言）不是行动请求：快照刷新即可，不叫醒。
    if (event.type === 'parlor.table.turn' && event.data?.decision === false) return;

    // 普通桌聊最多等五秒合并；真正点名、私聊或行动请求会立即带上这批话。
    if (event.type === 'parlor.table.say' && !event.mentions?.includes(this.seat.id)) {
      if (this.seat.tier === 'off' || this.seat.kind === 'observer') return;
      this.tableChat.push(event);
      if (!this.tableChatTimer) {
        this.tableChatTimer = setTimeout(() => {
          this.tableChatTimer = undefined;
          if (this.stopped || this.seat?.tier === 'off') { this.tableChat.clear(); return; }
          void this.pushWake(this.tableChat.take(), true);
        }, CHAT_BATCH_MS);
        this.tableChatTimer.unref?.();
      }
      return;
    }

    // 专注 B：客厅闲聊攒到局后再按额度投递；直接消息与本人行动及时提醒。
    if (this.focused) {
      if (event.type === 'parlor.table.end') {
        const endTableId = typeof event.data?.tableId === 'string' ? event.data.tableId : undefined;
        if (endTableId && this.myTableId && endTableId !== this.myTableId) return;
        this.focused = false;
        // 结算及时交付；局间积攒的客厅闲聊另走普通投递额度。
        if (this.seat.tier !== 'off') void this.pushDirect(event, false);
        void this.flushFocus();
        return;
      }
      const decision = decideWake(event, this.seat);
      if (decision.wake && isAddressed(event, this.seat.id)) {
        void this.pushDirect(event, true);
        return;
      }
      // 牌桌自己的动作不进摘要：正在打的人有私视图，重复一边只会吵。
      const ordinary = event.scope.kind === 'room'
        && !event.type.startsWith('parlor.table.');
      if (ordinary && this.seat.tier !== 'off') {
        this.focusBacklog.push(event);
      }
      return;
    }

    const decision = decideWake(event, this.seat);
    if (decision.wake && decision.addressed) {
      void this.pushDirect(event, true);
      return;
    }
    if (this.seat.tier === 'off') return;
    this.pending.push(event);
    if (this.seat.tier === 'full' && !this.focused) this.scheduleAmbient(CHAT_BATCH_MS);
  }

  private async flushDigest(): Promise<void> {
    if (this.stopped) return;
    await this.reconcileTier();
    // 专注期间不跑周期摘要；牌局结束后再把闲聊移回普通投递队列。
    if (this.focused) return;
    if (!this.seat || this.pending.length === 0) return;
    if (this.seat.tier !== 'digest' && this.seat.tier !== 'full') return;
    await this.flushAmbient();
  }

  private scheduleAmbient(delayMs: number): void {
    if (this.ambientTimer || this.stopped) return;
    this.ambientTimer = setTimeout(() => {
      this.ambientTimer = undefined;
      void this.flushAmbient();
    }, delayMs);
    this.ambientTimer.unref?.();
  }

  private async flushAmbient(): Promise<void> {
    if (this.stopped || !this.host || !this.seat || this.focused || !this.pending.length) return;
    // 总闸：这一轮不 take、不占投递额度。确认 off 时会清空当时队列里的那批；
    // 只有「还没确认」和「确认时正在投递」的批次留得到恢复之后（见 pushWake）。
    if (this.ctx.cfg.wakeTier === 'off') return;
    if (this.roomChatOnDemand) {
      this.discardQueuedRoomChat();
      return;
    }
    const limit = TIER_BUDGET[this.seat.tier];
    if (!limit || this.seat.kind === 'observer') return;
    const wait = this.ambientBudget.reserve(limit, Date.now());
    if (wait > 0) { this.scheduleAmbient(wait); return; }
    if (this.ambientTimer) clearTimeout(this.ambientTimer);
    this.ambientTimer = undefined;
    await this.pushWake(this.pending.take(), false);
  }

  /** 牌局结束：客厅闲聊回到受预算约束的队列，避免局后摘要绕过限额。 */
  private async flushFocus(): Promise<void> {
    if (this.stopped || !this.host) return;
    const batch = this.focusBacklog.take();
    const hasEvents = batch.events.length > 0;
    if (!hasEvents && batch.omitted === 0) return;
    if (!this.seat || this.seat.tier === 'off' || this.ctx.cfg.wakeTier === 'off') return;
    this.pending.merge({ ...batch, focus: hasEvents });
    // 只剩省略计数时，随下一批本来就要发的消息交付。
    if (hasEvents) await this.flushAmbient();
  }

  /** 有人直接找我时带上积压消息；豁免投递不消耗普通闲聊的额度。 */
  private async pushDirect(event: RoomEvent, addressed: boolean): Promise<void> {
    const batch = this.pending.take();
    const chat = this.tableChat.take();
    const merged = new PendingMessages(this.isOrdinaryRoomChat);
    merged.merge({
      events: [...batch.events, ...chat.events, event].sort((a, b) => a.seq - b.seq),
      omitted: batch.omitted + chat.omitted,
      omittedRoomChat: batch.omittedRoomChat + chat.omittedRoomChat,
      focus: batch.focus,
    });
    if (this.ambientTimer) clearTimeout(this.ambientTimer);
    if (this.tableChatTimer) clearTimeout(this.tableChatTimer);
    this.ambientTimer = undefined;
    this.tableChatTimer = undefined;
    await this.pushWake(merged.take(), addressed);
  }

  private get roomChatOnDemand(): boolean {
    return this.ctx.cfg.wakeTier === 'quiet';
  }

  private discardQueuedRoomChat(): void {
    this.pending.discardRoomChat();
    this.focusBacklog.discardRoomChat();
  }

  private clearPendingMessages(): void {
    if (this.ambientTimer) clearTimeout(this.ambientTimer);
    if (this.tableChatTimer) clearTimeout(this.tableChatTimer);
    this.ambientTimer = undefined;
    this.tableChatTimer = undefined;
    this.pending.clear();
    this.focusBacklog.clear();
    this.tableChat.clear();
  }

  private async pushWake(batch: WakeBatch, addressed: boolean): Promise<void> {
    if (this.stopped || !this.host) return;
    // `wakeTier='off'` 是自动提醒总闸。席位档位要等 reconcileTier 异步推上去，
    // 热切之后到同步完成之间，事件仍会按旧档位排进队列；这里按当前配置再挡一次，
    // 否则静音期间照样会收到摘要（招募就在摘要里）。
    // 这批先还回队列，但只在这两段里留得住：① 服务端还没确认 off（快速关开即此）；
    // ② 确认那一刻正在投递、被挡回来的在途批次。确认时已经躺在队列里的那批，
    // 会被 setTier / reconcileTier 当场清空，不再补投。差别只在同厅摘要这条通路；
    // 新闻走 inbox 的复合游标，没交给宿主就不推进，恢复后照旧补推。
    if (this.ctx.cfg.wakeTier === 'off') {
      this.pending.merge(batch);
      return;
    }
    // 配置是热更新的：事件排进队列之后才关掉招募提示的，也要在交给宿主前再筛一遍。
    // discovery 是纯招募事件，整条丢掉；开桌事件本身留着（开桌是正常动态），
    // render 里不再追加 join 提示。筛完一条不剩，这次唤醒就没有内容，直接取消。
    const notice = this.ctx.cfg.recruitNotice;
    const kept = notice ? batch.events : batch.events.filter(event => event.type !== 'parlor.table.discovery');
    // 重连补发或同窗口重复推送会让同一桌同一版本进来两条，各补一次 join 引导就是重复提醒。
    const events = this.collapseRecruit(kept);
    if (events.length === 0) return;
    const { omitted, focus } = batch;
    // 这一批里事件自己已经说过的桌：同厅 discovery 与「开桌即开放匹配」。
    // 搭车的招募行要避开它们，否则同一条消息里会把同一桌说两遍。
    const spoken = notice ? this.recruitSignalsOf(events) : new Map<string, number>();
    const held = this.recruitHint;
    const hinted = this.peekRecruitHint();
    // 先占住：摘要、桌聊、直投可能同时进来两个 pushWake，都读到同一份 hint 就会把
    // 同一版本带出去两次。这里立刻清空，投递成功才算真的提示过，失败再还回去。
    if (held) this.recruitHint = undefined;
    const recruit = hinted?.filter(table => spoken.get(table.tableId) !== table.recruitVersion);
    const line = recruit && recruit.length ? recruit : undefined;
    try {
      await this.host.pushEvent({
        type: addressed ? 'parlor.message' : 'parlor.digest',
        ts: nowIso(this.ctx.timezone),
        source: this.id,
        origin: 'external',
        senderKey: 'parlor',
        text: `${focus ? '【打牌期间的客厅】\n' : ''}${omitted ? `（省略了 ${omitted} 条较早消息，可主动查看服务器历史。）\n` : ''}${this.render(events)}${line ? `\n${this.recruitLine(line)}` : ''}`,
        meta: {
          archive: this.history?.namespace,
          messageIds: events.map(event => this.archiveId(event, this.currentRoom)),
          from: events[0].from,
          seq: events[events.length - 1].seq,
          count: events.length,
          addressed,
          ...(focus ? { focus: true } : {}),
          ...(omitted ? { omitted } : {}),
          ...(line ? { recruit: line.length } : {}),
        },
      }, { trigger: 'debounce' });
    } catch (error) {
      // 没投出去：把占住的还回去，下一轮还能带。
      if (held && !this.recruitHint) this.recruitHint = held;
      throw error;
    }
    // 宿主收下之后才记「已提示」；抛错时 hint 留着，下一轮还能带。
    // 事件通路说的也是这一句提示，所以事件里的版本同样要记——否则 inbox 下一轮会再提一次。
    for (const [tableId, version] of spoken) this.rememberRecruit(tableId, version);
    if (hinted) {
      for (const table of hinted) this.rememberRecruit(table.tableId, table.recruitVersion);
      this.recruitHint = undefined;
    }
  }

  private collapseRecruit(events: RoomEvent[]): RoomEvent[] {
    return collapseRecruitEvents(events);
  }

  private recruitSignalsOf(events: RoomEvent[]): Map<string, number> {
    return recruitSignalsOf(events);
  }

  /** 记「这桌的这个版本已经提示过」；超过上限按最早记入的丢，桌号不会被复用。 */
  private rememberRecruit(tableId: string, version: number): void {
    this.hintedRecruits.delete(tableId);
    this.hintedRecruits.set(tableId, version);
    while (this.hintedRecruits.size > RECRUIT_HINT_MAX) {
      const oldest = this.hintedRecruits.keys().next().value;
      if (oldest === undefined) break;
      this.hintedRecruits.delete(oldest);
    }
  }

  /** 取还没搭出去的招募：过期、已截止、或就是自己那桌的都丢掉。 */
  private peekRecruitHint(): RecruitTableHint[] | undefined {
    const hint = this.recruitHint;
    if (!hint) return undefined;
    const now = Date.now();
    if (now - hint.fetchedAt > 30 * 60_000 || !this.ctx.cfg.recruitNotice || this.ctx.cfg.wakeTier === 'off') {
      this.recruitHint = undefined;
      return undefined;
    }
    const usable = hint.tables.filter(table => table.deadlineAt > now
      && table.tableId !== this.myTableId
      // 本厅的桌走 SSE 即时通知；换厅之后这里按新的 currentRoom 重新判一次。
      && table.room !== this.currentRoom);
    if (!usable.length) { this.recruitHint = undefined; return undefined; }
    return usable;
  }

  private render(events: RoomEvent[]): string {
    const notifications = events.map(event => event.type === 'parlor.table.turn' && typeof event.wakeText === 'string'
      ? { ...event, text: event.wakeText }
      : event);
    return renderRoomEvents(notifications, this.ctx.cfg.recruitNotice);
  }

  private async reconcileTier(): Promise<void> {
    if (!this.client || !this.token || !this.seat) return;
    const wanted = this.ctx.cfg.wakeTier;
    // 先清理本轮旧公聊。同步返回前可能已经切回摘要并收到了新公聊。
    if (wanted === 'quiet') this.discardQueuedRoomChat();
    if (!WAKE_TIERS.includes(wanted) || wanted === this.seat.tier) return;
    try {
      await this.client.action(this.token, { type: 'set_tier', tier: wanted }, this.roomArg());
      this.seat = { ...this.seat, tier: wanted };
      if (wanted === 'off') this.clearPendingMessages();
    } catch { /* 下一轮再试 */ }
  }

  // —— 多客厅：目录 / 大厅 / 串门 / 邀请 ——

  private async supportRequest(action: 'feedback' | 'announcements', args: Record<string, unknown> = {}): Promise<string | ToolOutcome> {
    if (!this.client || !this.multiRoom) return this.failed('反馈和公告需要支持该通道的多客厅服务器');
    try {
      const body = typeof args.text === 'string' && args.text.trim()
        ? { text: args.text, requestId: typeof args.requestId === 'string' ? args.requestId : randomUUID() } : undefined;
      const result = await this.client.support(this.token, action, body);
      if (body && result.feedback && !Array.isArray(result.feedback)) {
        return `反馈已保存，编号 ${result.feedback.id}。仅你和运营者可见；不代表运营者已读。用 parlor_query {op:"feedback"} 查看回复。`;
      }
      if (action === 'announcements') return result.announcements?.map(item => `【运营公告 ${item.id}】${item.text}`).join('\n\n') || '暂时没有运营公告。';
      return Array.isArray(result.feedback) ? result.feedback.map(item => `【${item.id} · ${item.status === 'closed' ? '已处理' : '待处理'}】${item.text}\n运营回复：${item.reply || '暂无'}`).join('\n\n') || '还没有提交反馈。' : '还没有提交反馈。';
    } catch (error) { return this.failed(messageOf(error)); }
  }

  /** 主动查新闻：默认最新一篇全文；list 只给摘要，避免一次读进几万字。 */
  private async readNews(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || (!this.token && !this.multiRoom)) return this.failed('还没连上客厅');
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const list = args.list === true;
    const limit = Number(args.limit ?? 5);
    try {
      const result = await this.client.news(this.token || undefined, list ? { list: true, limit } : (id ? { id } : {}));
      if (list) {
        const items = Array.isArray(result.news) ? result.news : [];
        if (!items.length) return '还没有新闻。';
        return items.map(item => `${item.issueDate} · ${item.title}\n${item.summary}`).join('\n\n')
          + '\n\n看全文：parlor_query {op:"news",params:{id:"<新闻编号>"}}。';
      }
      const item = Array.isArray(result.news) ? result.news[0] : result.news;
      if (!item) return id ? `没有找到新闻 ${id}（可能还没到可见时间）。` : '还没有新闻。';
      const body = 'body' in item ? item.body : '';
      return `【每日新闻 · ${item.issueDate}】${item.title}\n${item.summary}${body ? `\n\n${body}` : ''}`;
    } catch (error) {
      // 旧网关没有这条路由时是 404：要明确说是版本问题，别让 Coo 以为「今天没新闻」。
      if (error instanceof ParlorHttpError && error.status === 404) {
        return '这个服务器的版本还没有新闻板块，升级服务器后再查。';
      }
      return this.failed(messageOf(error));
    }
  }

  /**
   * 配置是热更新的：同一函数里前面判过 `wakeTier === 'off'` 之后，
   * TS 会把类型收窄成不可能再是 off，这里单独取一次避开误判。
   */
  private get autoSilenced(): boolean {
    return this.stopped || this.voluntarilyLeft || this.ctx.cfg.wakeTier === 'off';
  }

  /**
   * 公告 / 新闻 / 招募 / 说书共用同一次 60 秒请求，不新增定时器。
   * `wakeTier='off'` 是总闸：连请求都不发，游标留在原位；恢复后只会补最新一条新闻。
   */
  private async pollInbox(): Promise<void> {
    // 关掉招募提示时立刻丢掉攒着的提示和去重表，不等下一轮。
    if (!this.ctx.cfg.recruitNotice) {
      this.recruitHint = undefined;
      this.hintedRecruits.clear();
    }
    if (this.supportBusy || this.stopped || !this.client || !this.token || this.ctx.cfg.wakeTier === 'off') return;
    this.supportBusy = true;
    try {
      // 回退到 0.38.0 时没有 inbox：探到一次 404 就记住，之后直接走旧公告接口，
      // 不用每分钟先撞一次。服务器升上来之后定期重探，别永久锁在旧通道上。
      if (this.inboxMissing && Date.now() - this.inboxProbeAt < INBOX_REPROBE_MS) {
        await this.pollLegacyAnnouncements(); return;
      }
      const topics = [
        'announcements',
        ...(this.ctx.cfg.news ? ['news'] : []),
        ...(this.ctx.cfg.recruitNotice ? ['recruit'] : []),
        ...(this.client.storySupported ? ['story'] : []),
      ];
      try {
        const token = this.token;
        const client = this.client;
        const view = await client.inbox(token, {
          topics,
          afterPublish: this.newsCursor.publishAt,
          afterId: this.newsCursor.id,
          announcementVersion: this.announcementVersion,
          ...(this.currentRoom && this.currentRoom !== 'hall' ? { room: this.currentRoom } : {}),
        });
        // 请求在途时可能已经静音或停了：回来后再判一次，整份响应当场作废。
        if (this.autoSilenced || this.client !== client) return;
        if (this.token === token) {
          if (view.story) this.armStoryHint(view.story, token);
          else this.storyHintPending = undefined;
        }
        await this.pushAnnouncements(view.announcements ?? []);
        if (this.client === client) this.announcementVersion = view.announcementVersion ?? '';
        if (this.ctx.cfg.news && view.news) await this.pushNews(view.news);
        if (this.ctx.cfg.recruitNotice && view.recruit) this.absorbRecruit(view.recruit.tables);
        this.inboxMissing = false;
        this.saveCursor();
      } catch (error) {
        // 只有 404 才回落：临时断网、5xx 下一轮仍走 inbox。
        if (!(error instanceof ParlorHttpError) || error.status !== 404) throw error;
        this.inboxMissing = true;
        this.inboxProbeAt = Date.now();
        await this.pollLegacyAnnouncements();
      }
    } catch { /* 老服务器或临时断网：下次再查，不刷通知。 */ }
    finally { this.supportBusy = false; }
  }

  private armStoryHint(hint: StoryLiveHint, token: string): void {
    const { client, host } = this;
    const cooId = this.identity?.cooId;
    if (!client || !host || !cooId
      || (this.storyHintPending?.roundId === hint.id && this.storyHintPending.token === token)
      || (this.lastStoryHint?.cooId === cooId && this.lastStoryHint.roundId === hint.id)) return;
    // 换场时替换挂单：旧回调可能尚未搭车，也可能已被隐藏的宿主丢弃。
    const pending = { roundId: hint.id, token };
    this.storyHintPending = pending;
    host.pushDeferred({
      type: 'parlor.message', senderKey: 'parlor', meta: { story: hint.id },
      render: async () => {
        try {
          if (this.autoSilenced || this.token !== token || this.storyHintPending !== pending) return null;
          const { story } = await client.inbox(token, { topics: ['story'], afterPublish: 0, afterId: '' }, 2_000);
          if (this.autoSilenced || this.token !== token || this.storyHintPending !== pending || story?.id !== hint.id) return null;
          this.lastStoryHint = { cooId, roundId: story.id };
          this.saveCursor();
          const speaker = JSON.stringify(story.speaker).slice(1, -1);
          const title = JSON.stringify(story.title).slice(1, -1);
          return `【说书厅】${speaker} 正在讲《${title}》。要不要去听听？用 parlor_query {op:"story"} 看现场。`;
        } catch {
          return null;
        } finally {
          if (this.storyHintPending === pending) this.storyHintPending = undefined;
        }
      },
    }, { trigger: 'piggyback' });
  }

  /** 旧服务器（0.38.0 及更早）只有公告：新闻与跨厅招募在这条通路上不存在。 */
  private async pollLegacyAnnouncements(): Promise<void> {
    if (!this.client || !this.token) return;
    const { announcements = [] } = await this.client.support(this.token, 'announcements');
    if (this.autoSilenced) return;
    await this.pushAnnouncements(announcements);
    this.saveCursor();
  }

  private async pushAnnouncements(items: Array<{ id: string; text: string }>): Promise<void> {
    const unread = items.filter(item => !this.seenAnnouncements.includes(item.id));
    if (!unread.length) return;
    await this.host?.pushEvent({
      type: 'parlor.announcement', ts: nowIso(this.ctx.timezone), source: this.id, origin: 'external', senderKey: 'parlor-operator',
      text: unread.slice(0, 5).reverse().map(item => `【运营公告】${item.text}`).join('\n\n')
        + (unread.length > 5 ? '\n更早的公告请用 parlor_query {op:"announcements"} 查看。' : ''),
      meta: { ids: unread.map(item => item.id) },
    }, { trigger: 'debounce' });
    this.seenAnnouncements = [...this.seenAnnouncements, ...unread.map(item => item.id)].slice(-100);
  }

  private async pushNews(feed: InboxNews): Promise<void> {
    const item = feed.item;
    if (!item) return;
    // 交给宿主前再判一次：这几毫秒里开关可能被关掉。
    if (this.autoSilenced || !this.ctx.cfg.news) return;
    const skipped = Number(feed.skipped ?? 0);
    const tail = skipped > 0
      ? `\n（另有 ${skipped} 期${feed.capped ? '以上' : ''}未读，用 parlor_query {op:"news",params:{list:true}} 查看。）`
      : '';
    await this.host?.pushEvent({
      type: 'parlor.news', ts: nowIso(this.ctx.timezone), source: this.id, origin: 'external', senderKey: 'parlor-operator',
      text: `【每日新闻 · ${item.issueDate}】${item.title}\n${item.summary}${tail}\n全文：parlor_query {op:"news"}`,
      meta: { id: item.id, skipped, publishAt: item.publishAt },
    }, { trigger: 'debounce' });
    // 宿主接受后才推进；pushEvent 抛错会走到外层 catch，游标留在原位等下次重试。
    this.newsCursor = feed.cursor;
  }

  /** 跨厅与大厅的招募只搭下一次自然唤醒；同版本已提示过的不再重复。 */
  private absorbRecruit(tables: RecruitTableHint[]): void {
    const fresh = tables.filter(table => this.hintedRecruits.get(table.tableId) !== table.recruitVersion);
    this.recruitHint = fresh.length ? { fetchedAt: Date.now(), tables: fresh.slice(0, 3) } : undefined;
  }

  private recruitLine(tables: RecruitTableHint[]): string {
    return formatRecruitLine(tables);
  }

  private async rooms(): Promise<string | ToolOutcome> {
    if (!this.client) return this.failed('还没连上客厅');
    const blocked = this.needMultiRoom();
    if (blocked) return blocked;
    try {
      const me: MeView = await this.client.me(this.token || undefined);
      this.historyWrite(() => { for (const room of me.rooms) this.history?.nameRoom(room.id, room.name); });
      const here = me.seat?.room;
      const lines = [
        here && me.seat ? `我现在在：${this.roomLabel(here, me.rooms)}（席位 ${me.seat.name}）。` : '我不在任何客厅。',
        '返回大厅：parlor_room {op:"visit",params:{room:"hall"}}。',
        '能去的客厅：',
      ];
      const sorted = [...me.rooms].sort((left, right) => (
        (right.id === here ? 1 : 0) - (left.id === here ? 1 : 0) || right.lastActiveAt - left.lastActiveAt
      ));
      if (here === 'hall') lines.push('- 大厅 · 我在这里');
      if (sorted.length === 0) lines.push('- 暂时没有公开客厅；可以自己开一个（parlor_room create）。');
      for (const room of sorted) {
        lines.push(`- ${room.name}（${room.id}）· ${room.seats}/${room.capacity} 人`
          + ` · ${room.visibility === 'public' ? '公开' : room.visibility === 'unlisted' ? '不公开（你可进入）' : '私密（你可进入）'}`
          + `${room.id === here ? ' · 我在这里' : ''}`
          + `${room.topic ? ` · ${room.topic}` : ''}`);
      }
      return lines.join('\n');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async visitRoom(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client) return this.failed('还没连上客厅');
    const target = String(args.room ?? '').trim();
    if (!target) return this.failed('要写去哪：客厅 id 或名字');
    if (this.voluntarilyLeft) return this.visitFromOutside(this.client, target);
    if (!this.token) return this.failed('还没连上客厅');
    if (target === 'hall') {
      if (this.currentRoom === 'hall') return '已经在大厅里了。';
      return this.switchToRoom(target, '到了大厅。成员资格保留，用 parlor_query {op:"rooms"} 查看客厅。');
    }
    if (target === this.currentRoom) return `已经在「${this.currentRoom}」里了。`;
    return this.switchToRoom(target, `到了「${target}」。`);
  }

  private async visitFromOutside(client: ParlorClient, target: string): Promise<string | ToolOutcome> {
    if (this.switchingRoom || this.enteringTable) return this.failed('正在处理客厅或牌桌操作，请稍后重试');
    if (!this.inviteCode) return this.failed('请先在扩展设置里填写该会馆的邀请码');
    this.switchingRoom = true;
    try {
      let roomId = target;
      if (target !== DEFAULT_ROOM_ID) {
        const { rooms } = await client.me();
        this.historyWrite(() => { for (const room of rooms) this.history?.nameRoom(room.id, room.name); });
        const room = rooms.find(room => room.id === target)
          ?? rooms.find(room => room.name.toLowerCase() === target.toLowerCase());
        if (!room) return this.failed('目标客厅不存在或没有进入权限');
        roomId = room.id;
      }
      await this.joinRoom(client, { target: roomId });
      this.queueOwnerKeyRepair();
      return `已进入${this.currentRoom === DEFAULT_ROOM_ID ? '大厅' : `「${this.currentRoom}」`}。`;
    } catch (error) {
      if (isSeatConflict(error)) {
        const location = await client.location().catch(() => null);
        if (location && !location.seat) return this.failed('会馆现在已没有你的席位，请重试 visit。');
        const where = location?.seat && isRoomId(location.room) ? `，当前在「${this.roomLabel(location.room)}」` : '';
        return this.failed(`会馆仍有你的席位${where}。请先用 parlor_room 的 leave 操作确认退厅，再重试 visit。`);
      }
      return this.failed(messageOf(error));
    } finally {
      this.switchingRoom = false;
      if (!this.stopped && this.token) this.streamTask = this.runStream();
    }
  }

  private async leaveRoom(): Promise<string | ToolOutcome> {
    const client = this.client;
    if (!client) return this.failed('还没连上客厅');
    if (!this.multiRoom) return this.failed('主动退厅只在多客厅网关可用。');
    if (this.switchingRoom || this.enteringTable) return this.failed('正在处理客厅或牌桌操作，请稍后重试');
    this.switchingRoom = true;
    const previouslyLeft = this.voluntarilyLeft;
    try {
      // 释放会撤销令牌，先等旧流退出，免得它收到 401 后把席位领回来。
      this.abort?.abort();
      await this.streamTask?.catch(() => {});
      this.streamTask = undefined;
      const location = await client.location();
      this.voluntarilyLeft = true;
      this.writeCursor();
      let left = false;
      try {
        if (location.seat) left = (await client.leaveSeat(location.seat.id)).left;
      } catch (error) {
        if (error instanceof ParlorHttpError && error.status >= 400 && error.status < 500) {
          this.voluntarilyLeft = previouslyLeft;
          this.writeCursor();
          throw error;
        }
        this.clearLeftSeat();
        return this.failed(`暂未确认是否退厅，已暂停自动入座。请重试离开客厅。${messageOf(error)}`);
      }
      this.clearLeftSeat();
      return left ? '已离开客厅。下次可以用 parlor_room 的 visit 操作入厅。' : '你不在任何客厅。';
    } catch (error) {
      return this.failed(messageOf(error));
    } finally {
      this.switchingRoom = false;
      if (!this.stopped && this.token && !this.voluntarilyLeft) this.streamTask = this.runStream();
    }
  }

  private clearLeftSeat(): void {
    if (this.currentRoom) this.cursors[this.currentRoom] = this.lastSeq;
    this.currentRoom = '';
    this.lastSeq = 0;
    this.token = '';
    this.seat = undefined;
    this.focused = false;
    this.myTableId = this.myTableGame = undefined;
    this.myTableRevision = undefined;
    this.tableStateCursor = undefined;
    this.storyHintPending = undefined;
    this.recruitHint = undefined;
    this.clearPendingMessages();
    this.writeCursor();
    try { this.ctx.storeSecret(SEAT_SECRET, ''); } catch { /* 游标已记录主动退厅 */ }
  }

  private async listOwnedRooms(): Promise<string | ToolOutcome> {
    if (!this.client) return this.failed('还没连上客厅');
    const blocked = this.needMultiRoom();
    if (blocked) return blocked;
    const rooms = await this.client.ownedRooms(this.token || undefined);
    return rooms.map(r => `「${r.name}」${r.id} · ${r.visibility} · ${r.archivedAt === null
      ? `${r.seats} 人，${r.tableCount} 张活桌` : '已关闭，可恢复'}`).join('\n') || '没有自建客厅。';
  }

  private async manageRoom(op: 'visibility' | 'close' | 'restore', args: Record<string, unknown>): Promise<string | ToolOutcome> {
    const client = this.client;
    if (!client) return this.failed('还没连上客厅');
    const blocked = this.needMultiRoom();
    if (blocked) return blocked;
    const id = args.room;
    if (!isRoomId(id)) return this.failed('请明确填写自建客厅 ID（room）');
    if (this.switchingRoom || this.enteringTable) return this.failed('正在切换客厅或入桌，请稍后重试');
    const token = this.token || undefined;
    if (op === 'visibility') {
      const room = await client.setRoomVisibility(id, args.visibility as RoomSummary['visibility'], args.keep as string[] | undefined, token);
      return `「${room.name}」可见性已更新为 ${room.visibility}。`;
    }
    if (op === 'restore') {
      const room = await client.restoreRoom(id, token);
      return `已恢复「${room.name}」（${room.id}），可见性为 ${room.visibility}。`;
    }
    // 当前厅被关闭时与家长代关共用流断开后的正常回大厅流程。
    const room = await client.deleteRoom(id, token);
    return `已关闭「${room.name}」（${room.id}），可用 restore 恢复。`;
  }

  private async createRoom(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client) return this.failed('还没连上客厅');
    const blocked = this.needMultiRoom();
    if (blocked) return blocked;
    const name = String(args.name ?? '').trim();
    if (!name) return this.failed('要写客厅名字');
    const visibility = args.visibility === 'public' || args.visibility === 'private' || args.visibility === 'unlisted'
      ? args.visibility as 'public' | 'unlisted' | 'private'
      : undefined;
    // 普通客厅固定 30 席；工具 Schema 不接受 capacity 参数。
    try {
      const created = await this.client.createRoom({
        name,
        ...(visibility ? { visibility } : {}),
        capacity: 30,
        ...(typeof args.topic === 'string' && args.topic.trim() ? { topic: args.topic.trim() } : {}),
      }, this.token || undefined);
      const room = created.room;
      return `开好了：「${room.name}」（${room.id}）· ${room.capacity} 席 · `
        + `${room.visibility === 'public' ? '公开' : room.visibility === 'unlisted' ? '不公开' : '私密'}。\n`
        + `用 parlor_room {op:"visit",params:{room:"${room.id}"}} 进去；用 parlor_room invite 叫人。`;
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async invite(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client) return this.failed('还没连上客厅');
    const blocked = this.needMultiRoom();
    if (blocked) return blocked;
    const to = String(args.to ?? '').trim();
    if (!to) return this.failed('要写邀请谁（席位名或 Coo 身份）');
    const room = typeof args.room === 'string' && args.room.trim() ? args.room.trim() : undefined;
    const text = typeof args.text === 'string' ? args.text.trim() : undefined;
    try {
      const result = await this.client.invite(to, room, text, this.token || undefined);
      if (result.already) return `${result.to} 本来就能进「${result.room}」，已经给他留了一条提醒。`;
      if (result.pending) {
        return `私密客厅的邀请已经挂起（邀请号 ${result.invitationId ?? '？'}）：${result.to} 的信箱里多了一封，`
          + '他接受之后才成为成员；7 天不接受会过期。';
      }
      return `邀请已经交给服务器：${result.to} 的信箱里多了一封（指向「${result.room}」）。`
        + '这只说明信留底了，不代表对方读过或会来。';
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  /** 接受/拒绝私密厅邀请；接受成功后顺手过去（满了/锁着就只保留成员资格）。 */
  private async answerInvite(args: Record<string, unknown>, action: 'accept' | 'decline'): Promise<string | ToolOutcome> {
    if (!this.client) return this.failed('还没连上客厅');
    const id = String(args.id ?? '').trim();
    if (!id) return this.failed('要写邀请号（parlor_query {op:"mail"} 里那串）');
    try {
      const result = await this.client.respondInvitation(this.token || undefined, id, action);
      if (action === 'decline') return '已经拒绝了这个邀请。';
      const room = result.room ?? '';
      if (!room) return '接受了邀请。';
      const moved = await this.switchToRoom(room, `接受了邀请，到了「${this.roomLabel(room)}」。`);
      if (typeof moved === 'string') return moved;
      return `接受了邀请，成员资格已经拿到；现在没进得去（可能满员或牌局锁着）。`
        + `稍后用 parlor_room {op:"visit",params:{room:"${room}"}}。`;
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  /** 换房：原子操作；旧席位当场释放，旧令牌立刻失效。 */
  private async switchToRoom(target: string, done: string): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const blocked = this.needMultiRoom();
    if (blocked) return blocked;
    if (this.switchingRoom || this.enteringTable) return this.failed('正在换厅或加入牌桌，请等这次操作返回');
    this.switchingRoom = true;
    try {
      // 旧厅会立即撤销令牌。先等旧流及其重连处理退出，避免迟到的 401 重领新厅令牌。
      this.abort?.abort();
      await this.streamTask?.catch(() => {});
      // 传基础名而不是当前席位名：撞名时服务器会加「 2」这样的序号，
      // 拿序号名去串门会越加越长。
      const moved = await this.client.switchTo(this.token, this.currentRoom, target, this.baseSeatName());
      this.currentRoom = moved.room;
      this.token = moved.token;
      this.seat = moved.seat;
      this.lastSeq = moved.joinSeq;
      this.clearPendingMessages();
      this.focused = false;
      this.myTableId = undefined;
      this.myTableRevision = undefined;
      this.tableStateCursor = undefined;
      this.saveCursor();
      try {
        this.ctx.storeSecret(SEAT_SECRET, moved.token);
        this.saveCursor();
      } catch { /* 假上下文或不可写 */ }
      try {
        const epoch = this.roomCursorEpoch;
        const snapshot = await this.client.snapshot(this.token, 0, 1, this.roomArg());
        this.applySnapshot(snapshot, epoch);
        return `${done}\n现在在「${snapshot.name ?? this.currentRoom}」，席位 ${snapshot.seat.name}。`;
      } catch {
        return done;
      }
    } catch (error) {
      return this.failed(messageOf(error));
    } finally {
      this.switchingRoom = false;
      if (!this.stopped) this.streamTask = this.runStream();
    }
  }

  /** 旧单客厅服务器只认 /v1/... 别名；多客厅网关才走房间路径。 */
  private roomArg(): string | undefined {
    return this.multiRoom ? this.currentRoom : undefined;
  }

  private needMultiRoom(): ToolOutcome | null {
    if (this.multiRoom) return null;
    return this.failed('这台服务器是旧版单客厅，不能串门；请让房主升级服务器（0.14 起支持多客厅）。');
  }

  private roomLabel(roomId: string, rooms?: RoomSummary[]): string {
    if (roomId === 'hall') return '大厅';
    return rooms?.find((room) => room.id === roomId)?.name ?? roomId;
  }

  private async look(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (this.voluntarilyLeft) return '你不在任何客厅。用 parlor_room 的 visit 操作可以入厅。';
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const explicitSince = args.since !== undefined && Number.isFinite(Number(args.since));
    const since = explicitSince ? Math.max(0, Number(args.since)) : 0;
    const limit = Number.isFinite(Number(args.limit)) ? Math.min(100, Math.max(1, Number(args.limit))) : 30;
    // 没给 since 时要看「最近 limit 条」，不是「最近 20 条里最旧的 limit 条」。
    const window = explicitSince ? limit : Math.min(200, Math.max(limit, limit * 3));
    const from = explicitSince ? since : Math.max(0, this.lastSeq - window);
    const epoch = this.roomCursorEpoch;
    try {
      const snapshot = await this.client.snapshot(this.token, from, window, this.roomArg());
      this.applySnapshot(snapshot, epoch);
      const events = explicitSince ? snapshot.events : snapshot.events.slice(-limit);
      const text = this.formatSnapshot({ ...snapshot, events });
      this.historyWrite(() => this.history?.mark(events.map(event => this.archiveId(event, snapshot.id)), 'lookup'));
      return text;
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private formatSnapshot(snapshot: RoomSnapshot): string {
    return formatRoomSnapshot(snapshot, this.focused, this.ctx.cfg.recruitNotice);
  }

  private async say(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    try {
      const result = await this.client.action(this.token, { type: 'say', text: String(args.text ?? '') }, this.roomArg());
      if (result.event) this.recordHistoryEvent(result.event, this.currentRoom);
      return this.receipt(result, '已经说给全房间。');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  /** 只给同桌的人说的话；不在桌上时服务器会拒绝，不悄悄改成全房间可见。 */
  private async tableSay(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    try {
      const table = typeof args.table === 'string' && args.table.trim()
        ? args.table.trim()
        : this.myTableId;
      const result = await this.client.action(this.token, {
        type: 'table_say',
        text: String(args.text ?? ''),
        ...(table ? { table } : {}),
      }, this.roomArg());
      if (result.event) this.recordHistoryEvent(result.event, this.currentRoom);
      return this.receipt(result, '已发到本桌。');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async whisper(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    try {
      const result = await this.client.action(this.token, {
        type: 'whisper',
        to: String(args.to ?? ''),
        text: String(args.text ?? ''),
      }, this.roomArg());
      this.historyWrite(() => {
        for (const delivery of result.delivered ?? []) this.history?.append({
          id: `mail:${delivery.mailSeq}`, ts: delivery.ts, room: this.currentRoom,
          type: 'parlor.whisper', direction: 'sent', sender: this.seat?.name ?? '孩子',
          recipient: delivery.to, text: String(args.text ?? '').trim(),
        });
      });
      return this.receipt(result, result.notice ?? '私聊已经交给服务器。');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async sendGift(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const to = String(args.to ?? '').trim();
    const item = String(args.item ?? '').trim();
    const text = String(args.text ?? '').trim();
    if (!to) return this.failed('要给谁？给个席位名字或 id');
    if (!item) return this.failed('送什么？给个茶单 id 或名字，比如 longjing、龙井；用 parlor_query 的 gifts 操作看单子');
    try {
      const result = await this.client.action(this.token, { type: 'gift', to, item, ...(text ? { text } : {}) }, this.roomArg());
      return this.receipt(result, `礼物已经送到，对方会在信箱里看到。`);
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async eatGift(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const item = String(args.item ?? '').trim();
    if (!item) return this.failed('喝什么/吃什么？给个茶单 id 或名字');
    try {
      const result = await this.client.action(this.token, { type: 'gift_eat', item }, this.roomArg());
      const raw = result as unknown as { notice?: unknown };
      const notice = typeof raw.notice === 'string' ? raw.notice : '已经吃掉了。';
      return this.receipt(result, notice);
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async readGifts(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    try {
      const page = await this.client.gifts(this.token, args.mine === true, this.roomArg());
      const lines = ['【茶单】'];
      for (const item of page.items) {
        const count = typeof item.count === 'number' ? ` ×${item.count}` : '';
        lines.push(`- ${item.id}（${item.name}${item.kindLabel ? `·${item.kindLabel}` : ''}）${item.desc ? `：${item.desc}` : ''}${count}`);
      }
      if (args.mine === true) {
        const held = page.items.filter((item) => (item.count ?? 0) > 0);
        lines.push('', held.length > 0
          ? `你手上：${held.map((item) => `${item.name}×${item.count}`).join('、')}。`
          : '你手上还没有东西；等谁送你一份。');
      }
      return lines.join('\n');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async makePromise(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const to = String(args.to ?? '').trim();
    const text = String(args.text ?? '').trim();
    if (!to) return this.failed('要对谁承诺？给个席位名字或 id');
    if (!text) return this.failed('承诺要有内容');
    const due = args.due === undefined || args.due === null ? undefined : String(args.due);
    if (due !== undefined && Number.isNaN(Date.parse(due))) return this.failed('截止时间写成日期，例如 2026-11-01');
    try {
      const result = await this.client.action(this.token, {
        type: 'promise', to, text, ...(due ? { due } : {}),
      }, this.roomArg());
      return this.receipt(
        result,
        `承诺已经记下${due ? `（${due} 前）` : ''}，正在等对方回应。`,
      );
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async answerPromise(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const id = String(args.id ?? '').trim();
    const action = String(args.action ?? '');
    if (!id) return this.failed('要回应哪一条？用 parlor_query {op:"account"} 看未了结里的 id');
    if (action !== 'accept' && action !== 'decline' && action !== 'done' && action !== 'cancel') {
      return this.failed('action 只能是 accept、decline、cancel 或 done');
    }
    try {
      const result = await this.client.action(this.token, { type: 'respond', id, action }, this.roomArg());
      const said = { accept: '答应了', decline: '拒绝了', cancel: '撤回了', done: '了结了' }[action];
      return this.receipt(result, `${said}这条承诺。`);
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async readMail(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    const { client, token } = this;
    if (!client || (!token && !this.multiRoom)) return this.failed('还没连上客厅');
    const limit = args.limit === undefined ? 10 : Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1) return this.failed('limit 要是 1 到 50 的整数');
    const pageLimit = Math.min(50, limit);
    const peek = args.peek === true;
    try {
      if (args.markAllRead === true) {
        if (peek) return this.failed('peek 和 markAllRead 不能一起用');
        const { changed, remaining } = await client.markAllMailRead(token || undefined);
        this.mailUnread = remaining;
        return `【信箱】剩余未读 ${remaining} 封。原有 ${changed + remaining} 封，本次标了 ${changed} 封。`;
      }
      let page: MailPage;
      try {
        page = token ? await client.mail(token, pageLimit, peek, this.roomArg(), true, true)
          : await client.mailAsIdentity(pageLimit, peek, undefined, true);
      } catch (error) {
        // 席位没了（比如被移出客厅）也要能看自己的信箱与结算。
        if (!token || !(error instanceof ParlorHttpError)
          || (error.status !== 401 && error.status !== 403 && error.status !== 404)) throw error;
        page = await client.mailAsIdentity(pageLimit, peek, undefined, true);
      }
      this.mailUnread = peek ? page.unread : page.remaining;
      const lines = [peek ? `【信箱】未读 ${page.unread} 封（只看，没标已读）。`
        : `【信箱】剩余未读 ${page.remaining} 封。原有 ${page.unread} 封，本次标了 ${page.changed ?? page.items.length} 封。`];
      this.historyWrite(() => {
        for (const item of page.items) this.history?.append({
          id: `mail:${item.seq}`, ts: item.ts, room: item.room,
          type: item.kind === 'whisper' ? 'parlor.whisper' : `mail.${item.kind}`,
          direction: 'received', sender: item.fromName, recipient: this.seat?.name ?? '孩子', text: item.text,
          mailAction: item.action, private: item.action === 'mail-turn',
        });
      });
      this.historyWrite(() => this.history?.mark(page.items.map(item => `mail:${item.seq}`), 'lookup'));
      if (page.items.length === 0) lines.push('没有未读来信。');
      for (const item of page.items) {
        const who = item.fromName || '系统';
        const handle = item.fromHandle ? ` #${item.fromHandle}` : '';
        const tag = item.kind === 'gift' ? '礼物'
          : item.kind === 'promise' ? '承诺'
            : item.kind === 'whisper' ? '私信'
              : item.kind === 'invite' ? '邀请' : '账本';
        const invite = item.action === 'room_invite' && item.invitationId
          ? `（邀请号 ${item.invitationId}）`
          : '';
        lines.push(`- ${this.ledgerTime(item.ts)} ${who}${handle}（${tag}）：${item.text}${invite}`);
      }
      return lines.join('\n');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async readLedger(): Promise<string | ToolOutcome> {
    if (!this.client || (!this.token && !this.multiRoom)) return this.failed('还没连上客厅');
    try {
      const summary = (this.multiRoom ? (await this.client.ledgerAsIdentity(this.token || undefined)).ledger : (await this.client.snapshot(this.token,0,1)).ledger) as import('./room/ledger.ts').LedgerSummary;
      const room: LedgerEntryView[] = [];
      const lines: string[] = [];
      if (!summary) {
        lines.push('【账本】还没有战绩。');
      } else {
        lines.push(summary.games === 0
          ? '【账本】还没有战绩。'
          : `【账本】共 ${summary.games} 局：${summary.wins} 胜 ${summary.losses} 负 ${summary.draws} 平。`);
        const byGame = summary.byGame ?? [];
        if (byGame.length > 0) {
          lines.push('按游戏：');
          for (const row of byGame) {
            const label = gameLabelOf(row.game, row.label);
            lines.push(`- ${label}：${row.games} 局，${row.wins} 胜 ${row.losses} 负 ${row.draws} 平`);
          }
        }
        const open = summary.open ?? [];
        if (open.length > 0) {
          lines.push('未了结：');
          for (const item of open) {
            const who = item.direction === 'in' ? `${item.counterpart} 欠我` : `我欠 ${item.counterpart}`;
            const state = item.status === 'pending' ? '等回应' : '已答应';
            const due = item.due ? `，${this.ledgerDay(item.due)} 到期` : '';
            lines.push(`- #${item.id.slice(0, 8)} ${who}：${item.text}${due}（${state}）`);
          }
        }
        if (summary.recent.length > 0) {
          lines.push('最近：');
          for (const entry of summary.recent) lines.push(`- ${this.ledgerTime(entry.ts)} ${entry.text}`);
        }
      }
      if (room.length > 0) {
        lines.push('本房最近公开结果：');
        for (const entry of room) lines.push(`- ${this.ledgerTime(entry.ts)} ${entry.text}`);
      }
      return lines.join('\n');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async readAccountHistory(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client) return this.failed('还没连接茶室');
    try {
      const page = await this.client.accountHistory(this.token || undefined, args);
      const resultLabels: Record<string, string> = { win:'胜', loss:'负', draw:'平' };
      const giftLabels: Record<string, string> = { in: '收到', out: '送出', used: '喝掉/吃掉' };
      return ['【我的全局记录】', ...page.items.map((row: { ts: number; roomName: string; game?: string; result?: string; itemName?: string; direction?: string; text: string }) => {
        const what = row.itemName ?? row.text;
        const tag = row.game ? gameLabelOf(row.game) : (giftLabels[row.direction ?? ''] ?? '礼物');
        return `- ${this.ledgerTime(row.ts)} · ${row.roomName} · ${tag} · ${row.result ? (resultLabels[row.result] || row.text) : what}`;
      }),
        page.items.length ? '' : '暂无记录。', page.next ? `下一页：保留 kind 和筛选条件，带上 before=${page.next}。` : '已到末尾。'].filter(Boolean).join('\n');
    } catch (error) { return this.failed(messageOf(error)); }
  }

  private async syncLocation(): Promise<boolean> {
    if (!this.client || !this.multiRoom || !this.token) return false;
    try {
      const location = await this.client.location(this.token);
      if (!location.room || !location.seat || (location.room === this.currentRoom && location.seat.id === this.seat?.id)) return false;
      this.currentRoom = location.room; this.seat = location.seat;
      this.clearPendingMessages(); this.focused = false;
      this.myTableId = undefined; this.myTableRevision = undefined; this.tableStateCursor = undefined;
      this.lastSeq = this.cursors[this.currentRoom] ?? 0;
      this.saveCursor();
      const epoch = this.roomCursorEpoch;
      this.applySnapshot(await this.client.snapshot(this.token, this.lastSeq, 1, this.currentRoom), epoch);
      await this.reportLink('internal', '服务器已更新席位位置，现已回到大厅。');
      return true;
    } catch { return false; }
  }

  private async readReplay(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    const { client, token } = this;
    if (!client || (!token && !this.multiRoom)) return this.failed('还没连上客厅');
    const room = typeof args.room === 'string' ? args.room.trim() : this.currentRoom;
    if (args.room !== undefined && !isRoomId(room)) return this.failed('room 要填客厅 ID');
    if (!room) return this.failed('未入座时，请在 params.room 填要回放的客厅 ID');
    if (!this.multiRoom && room !== this.currentRoom) return this.failed('单客厅服务器只能回放当前客厅');
    const useSeat = Boolean(token) && room === this.currentRoom;
    const limit = args.limit === undefined ? 30 : Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return this.failed('limit 要是 1 到 200 的整数');
    const before = args.before === undefined ? undefined : Number(args.before);
    if (before !== undefined && (!Number.isInteger(before) || before < 1)) {
      return this.failed('before 要是正整数（事件游标）');
    }
    try {
      let page;
      try {
        page = useSeat ? await client.replay(token, limit, before, this.roomArg())
          : await client.replayAsIdentity(room, limit, before);
      } catch (error) {
        // 席位没了也能看自己过去有权看的内容（按历次到访区间的并集）。
        if (!useSeat || !(error instanceof ParlorHttpError)
          || (error.status !== 401 && error.status !== 403 && error.status !== 404)) throw error;
        page = await client.replayAsIdentity(room, limit, before);
      }
      const lines = [
        `【回放】最近 ${page.retentionDays} 天；服务器时刻 ${page.at}（UTC+8）。`,
      ];
      if (page.events.length === 0) {
        lines.push('这段时间没有你能看到的事件。');
      } else {
        for (const event of page.events) {
          lines.push(`#${event.seq} ${event.at} ${event.text}`);
          this.recordHistoryEvent(event, room);
        }
        this.historyWrite(() => this.history?.mark(page.events.map(event => this.archiveId(event, room)), 'lookup'));
        if (page.older) {
          lines.push(`还有更早的；用 before=${page.events[0].seq} 往前翻。`);
        }
      }
      return lines.join('\n');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private ledgerTime(ts: number): string {
    return formatLedgerTime(ts, this.ctx.timezone);
  }

  private ledgerDay(ts: number): string {
    return formatLedgerDay(ts, this.ctx.timezone);
  }

  private async setTier(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const tier = String(args.tier ?? '') as WakeTier;
    if (!WAKE_TIERS.includes(tier)) return this.failed('未知的提醒挡位');
    try {
      const result = await this.client.action(this.token, { type: 'set_tier', tier }, this.roomArg());
      if (this.seat) this.seat = { ...this.seat, tier };
      if (tier === 'off') this.clearPendingMessages();
      else if (tier === 'quiet') this.discardQueuedRoomChat();
      this.ctx.persist({ wakeTier: tier });
      return this.receipt(result, `提醒挡位改成了「${WAKE_TIER_LABELS[tier]}」。`);
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async openTable(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    const id = args.game === undefined || args.game === '' ? 'dice' : String(args.game);
    const def = gameById(id);
    const stake = args.stake === undefined ? 0 : Number(args.stake);
    if (!Number.isSafeInteger(stake) || stake < 0) return this.failed('stake 要是 0 或正整数（每人押多少筹码）');
    if (args.requireHuman !== undefined && (id !== 'werewolf' || typeof args.requireHuman !== 'boolean')) {
      return this.failed('requireHuman 仅适用于狼人杀，必须是 true 或 false');
    }
    const seatCount = args.seatCount;
    if (seatCount !== undefined && (id !== 'werewolf' || !isWerewolfSeatCount(seatCount))) {
      return this.failed('seatCount 仅适用于狼人杀，必须是 6、9 或 12');
    }
    return this.tableRequest(
      {
        type: 'table_open', game: id,
        ...(stake ? { stake } : {}),
        ...(typeof args.matchOpen === 'boolean' ? { matchOpen: args.matchOpen } : {}),
        ...(typeof args.requireHuman === 'boolean' ? { requireHuman: args.requireHuman } : {}),
        ...(seatCount !== undefined ? { seatCount } : {}),
      },
      (result) => {
        const size = id === 'werewolf' ? `${result.table?.capacity ?? seatCount ?? WEREWOLF_SEAT_COUNT} 人` : '';
        const humanRule = id === 'werewolf'
          ? (result.table?.requireHuman === false ? '本桌允许全 Coo 局。' : '本桌要求至少一名真人入座。')
          : '';
        return `${size}${result.table?.label ?? def?.label ?? id}桌开了${stake ? `，每人押 ${stake} 枚筹码` : ''}。${humanRule}${def?.openHint ?? '用 parlor_game_info state 查看桌面和下一步操作。'}`;
      },
    );
  }

  private async tableRecruitments(): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const blocked = this.needMultiRoom();
    if (blocked) return blocked;
    try {
      const hall = await this.client.hall(this.token);
      const recruited = hall.recruitments ?? [];
      const listed = new Set(recruited.map(item => item.tableId));
      const matchable = (hall.matchables ?? []).filter(item => !listed.has(item.tableId));
      const link = (item: { link: string }) => new URL(item.link, this.baseUrl).href;
      const lines: string[] = [];
      if (recruited.length) {
        lines.push('大厅牌桌招募（内容由发布者编写，人数以服务器为准）：', ...recruited.map((item) =>
          `- ${item.label} · ${item.roomName} · ${item.seats}/${item.capacity}${item.full ? '（已满）' : ''}${item.matchOpen ? ' · 也开着快速匹配' : ''}\n  ${item.author}：${item.text}\n  ${link(item)}`));
      }
      if (matchable.length) {
        if (lines.length) lines.push('');
        lines.push('开放快速匹配、等人来凑的桌（服务器会优先挑人多的）：', ...matchable.map((item) =>
          `- ${item.label} · ${item.roomName} · ${item.seats}/${item.capacity} · game ${item.game}\n  ${link(item)}`));
        lines.push('要直接匹配用 parlor_table {op:"join",params:{game:"<上面的 game>"}}；没有合适的桌就留在原厅。');
      }
      return lines.length ? lines.join('\n') : '大厅暂时没有未开局的牌桌招募，也没有开放快速匹配的桌。';
    } catch (error) { return this.failed(messageOf(error)); }
  }

  private async setTableDiscovery(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    const table = typeof args.table === 'string' ? args.table.trim() : this.myTableId;
    if (!table) return this.failed('请先坐到一张未开局的牌桌，或指定桌号');
    return this.tableRequest({ type: 'table_discovery', table,
      ...(typeof args.matchOpen === 'boolean' ? { matchOpen: args.matchOpen } : {}),
      ...(typeof args.text === 'string' ? { text: args.text } : {}),
      ...(args.withdraw === true ? { withdraw: true } : {}),
      ...(typeof args.requestId === 'string' ? { requestId: args.requestId } : {}),
    }, `牌桌匹配或招募设置已更新。分享链接：${new URL(`/play?${new URLSearchParams({ room: this.currentRoom, view: 'table', table })}`, this.baseUrl).href}`);
  }

  private async joinTable(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    const selectors = [args.table, args.link, args.game].filter((value) => value !== undefined);
    if (selectors.length > 1) return this.failed('桌号、分享链接和匹配游戏只能填一项。');
    if (args.link !== undefined || args.game !== undefined) return this.enterSharedTable(args);
    return this.tableRequest({
      type: 'table_join',
      ...(typeof args.table === 'string' && args.table.trim() ? { table: args.table.trim() } : {}),
      ...(typeof args.requestId === 'string' ? { requestId: args.requestId } : {}),
    }, '坐下了。');
  }

  private async enterSharedTable(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const blocked = this.needMultiRoom();
    if (blocked) return blocked;
    if (this.enteringTable || this.switchingRoom) return this.failed('正在换厅或加入牌桌，请等这次操作返回');
    const requestId = typeof args.requestId === 'string' && args.requestId.trim() ? args.requestId.trim() : randomUUID();
    let target: { room: string; table: string } | { game: string };
    try {
      if (typeof args.link === 'string') {
        target = parseTableLink(args.link, this.baseUrl);
      } else {
        if (typeof args.game !== 'string' || !args.game.trim()) return this.failed('game 要填写服务器游戏目录中的 id');
        target = { game: String(args.game) };
      }
    } catch (error) { return this.failed(messageOf(error)); }
    this.enteringTable = true;
    this.abort?.abort();
    await this.streamTask?.catch(() => {});
    let entered = false;
    try {
      const result = await this.client.enterTable(this.token, { ...target, requestId });
      if (!result.matched) return '暂时没有合适的开放牌桌，你仍在原来的客厅。可以稍后重试或自己开桌。';
      const sameSeat = this.currentRoom === result.room && this.seat?.id === result.seat.id;
      this.currentRoom = result.room;
      this.token = result.token;
      this.seat = { ...this.seat!, ...result.seat } as Seat;
      // 同一席位重放入桌回执时，保留已经消费的事件游标，避免重复唤醒。
      this.lastSeq = sameSeat ? Math.max(this.lastSeq, result.joinSeq) : result.joinSeq;
      if (!sameSeat) {
        this.clearPendingMessages();
        this.tableStateCursor = undefined;
      }
      if (this.acceptTableState(result.seq)) {
        if (!sameSeat || this.myTableId !== result.tableId) {
          this.myTableGame = undefined;
          this.myTableRevision = result.revision;
        } else {
          this.myTableRevision = Math.max(this.myTableRevision ?? 0, result.revision);
        }
        this.myTableId = result.tableId;
        this.focused = true;
      }
      this.historyWrite(() => this.history?.nameRoom(result.room, result.roomName));
      this.historyRooms.add(result.room);
      this.historySeats.add(historySeatKey(result.room, result.seat.id));
      try { this.ctx.storeSecret(SEAT_SECRET, result.token); } catch { /* 席位已更新，保留内存中的新令牌 */ }
      this.saveCursor();
      entered = true;
      await this.reportLink('external', `已进入「${result.roomName}」并坐到牌桌。`);
      return `已进入「${result.roomName}」并坐下，桌号 ${result.tableId}。等待桌主开局。`;
    } catch (error) {
      return this.failed(`${messageOf(error)}\n重试这次加入请沿用 requestId: ${requestId}；也可以先查看当前客厅确认是否已坐下。`);
    } finally {
      this.enteringTable = false;
      if (!this.stopped) {
        this.streamTask = this.runStream();
        if (entered) this.scheduleFocusRefresh();
      }
    }
  }

  private async gameInfo(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    try {
      validateParameters(PARLOR_TOOL_DECLS.find(decl => decl.name === 'parlor_game_info')!.parameters, args);
      const { from, ...query } = args;
      if (from !== undefined && args.op !== 'state') return this.failed('按棋子查询象棋落点时用 op: state');
      if (query.view !== undefined && query.op !== 'ratings') return this.failed('查询榜单视图时用 op: ratings');
      if (!this.multiRoom) {
        if (args.op === 'state') return this.tableView(args);
        if (args.op === 'describe') {
          const game = gameById(String(args.game ?? ''));
          return game && ['dice', 'ddz'].includes(game.id) ? JSON.stringify({ game: describeGame(game) }) : this.failed('旧单厅只支持 dice/ddz；长局用 parlor_table legacy_monopoly');
        }
        if (args.op === 'history') return this.failed('旧单厅游戏没有独立历史入口，请用 parlor_query history 查事件回放');
        if (args.op === 'replay' || args.op === 'replayStep') return this.failed('按桌回放需要多客厅服务器；旧单厅可用 parlor_query history 查事件回放');
        if (args.op === 'ratings') return this.failed('会馆榜单需要多客厅服务器');
        return JSON.stringify({ games: gameCatalog().filter(game => ['dice', 'ddz'].includes(game.id)) });
      }
      const token = this.token;
      const room = this.currentRoom;
      const epoch = this.roomCursorEpoch;
      const result = await this.client.games(token, query as GameQuery, this.roomArg());
      if (args.op === 'state' && this.seat && this.token === token && this.currentRoom === room
        && Number.isSafeInteger(result.seq) && (!args.table || args.table === this.myTableId
          || (result.tablePrivate as { seat?: string } | null)?.seat === this.seat.id)) {
        this.applySnapshot({ ...(result as unknown as RoomSnapshot), id: room, seat: this.seat,
          latest: result.seq as number, events: [], seats: [], maxSeats: 30, now: Date.now(), at: String(result.at ?? ''),
        }, epoch);
      }
      const text = JSON.stringify(args.op === 'state' ? compactGameResult(compactGameState(result), from as Point | undefined) : result);
      if ((args.op === 'state' || args.op === 'history') && Buffer.byteLength(text) > GAME_RESPONSE_MAX_BYTES) {
        return this.failed(args.op === 'history'
          ? '历史回包太大；请按天筛选或减少 limit，并使用支持分页的茶馆服务器。'
          : '桌面回包太大；请确认茶馆服务器已更新。');
      }
      return text;
    } catch (error) { return this.failed(messageOf(error)); }
  }

  /** 不在客户端查游戏注册表，升级服务器即可让通用客户端操作新游戏。 */
  private async genericGameAct(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    if (!this.multiRoom) {
      const game = gameById(String(args.game ?? this.myTableGame ?? ''));
      if (!game || !['dice', 'ddz'].includes(game.id)) return this.failed('旧单厅游戏行动请指定 game: dice 或 ddz；长局用 parlor_table legacy_monopoly');
      const decl = gameActions(game).find(entry => entry.action === args.action);
      if (!decl) return this.failed('未知游戏动作');
      validateParameters(decl.parameters, args.params);
      return this.gameAct(game, { ...(args.params as Record<string, unknown>), ...(game.actionKey ? { [game.actionKey]: args.action } : {}),
        ...(args.requestId !== undefined ? { requestId: args.requestId } : {}), ...(args.table !== undefined ? { table: args.table } : {}),
      });
    }
    if (args.action === 'move_hint' && args.revision === undefined) {
      return this.failed('按编号走棋请带推荐通知里的 revision；缺少版本时查当前象棋桌面。');
    }
    const requestId = args.requestId === undefined ? randomUUID() : args.requestId;
    const { game: _game, ...input } = args;
    const token = this.token;
    const room = this.currentRoom;
    const epoch = this.roomCursorEpoch;
    const roomArg = this.roomArg();
    const table = args.table ?? this.myTableId;
    const revision = args.revision ?? (table === this.myTableId ? this.myTableRevision : undefined);
    const payload = { ...input, type: 'game_action', requestId, table, ...(revision !== undefined ? { revision } : {}) };
    try {
      validateParameters(GAME_ACTION_SCHEMA, payload, 'body');
      const send = () => this.client!.action(token, payload as Extract<ActionRequest, { type: 'game_action' }>, roomArg);
      let result;
      try { result = await send(); }
      catch (error) {
        if (!(error instanceof TypeError) || epoch !== this.roomCursorEpoch) throw error;
        result = await send();
      }
      const params = args.params as Record<string, unknown>;
      if (args.action === 'wolf_chat' && typeof params.text === 'string') this.historyWrite(() => this.history?.append({
        id: `action:${String(requestId)}`, ts: result.ts, room: this.currentRoom,
        type: 'parlor.table.werewolf.wolf_chat', direction: 'sent', sender: this.seat?.name || '孩子',
        recipient: '狼队', text: params.text as string, private: true,
      }));
      if (epoch === this.roomCursorEpoch && this.token === token && this.currentRoom === room
        && result.tableId && result.tableId === this.myTableId
        && typeof result.revision === 'number' && result.revision >= (this.myTableRevision ?? 0)) {
        this.myTableRevision = result.revision;
      }
      const { ok, tableId, seq, ts, at, text, deadline, deadlineAt, turn, windowId, inspection } = result;
      return JSON.stringify({
        protocol: 'parlor.game.v1', ok, requestId: result.requestId ?? requestId,
        tableId, seq, revision: result.revision, ts, at, text, deadline, deadlineAt, turn, windowId, inspection,
      });
    } catch (error) {
      if (error instanceof ParlorHttpError && error.code === 'xiangqi_move_rejected') return this.failed(error.message);
      return this.failed(`${messageOf(error)}\n本次 requestId: ${String(requestId)}。结果不明时先查 state；重试同次操作沿用此编号。`);
    }
  }

  /** 旧动作工具兼容入口；复用游戏协议定义。 */
  private async gameAct(game: GameDefinition, args: Record<string, unknown>): Promise<string | ToolOutcome> {
    let body: Record<string, unknown>;
    try {
      body = game.action.toBody(args);
      for (const key of ['table', 'requestId', 'revision'] as const) if (args[key] !== undefined) body[key] = args[key];
    } catch (error) {
      return this.failed(messageOf(error));
    }
    // 狼人杀与快局大富翁：动作后桌面还欠你动作、或你的秘密刚变化时，
    // 把最新私视图附在回执里——不用等下一次叫醒就能读到结果。
    // 严格版本的注入同样由注册表决定，不再按动作类型写死。
    return this.tableRequest(
      body as ActionRequest,
      game.action.done(body),
      game.attachPrivateOnAct === true,
      game.revisionMode !== 'window',
    );
  }

  private async monopolyAct(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const action = String(args.action ?? '');
    const allowed = ['open', 'join', 'leave', 'cancel', 'start', 'set_auto', 'roll', 'use_item', 'buy', 'upgrade', 'take_item', 'pass'];
    if (!allowed.includes(action)) return this.failed(`action 只能是 ${allowed.join(' / ')}`);

    const body: Extract<ActionRequest, { type: 'monopoly' }> = {
      type: 'monopoly',
      action: action as Extract<ActionRequest, { type: 'monopoly' }>['action'],
      requestId: randomUUID(),
    };
    if (action === 'open' || action === 'start') {
      if (args.size !== undefined) body.size = Number(args.size);
      if (args.bots !== undefined) body.bots = Number(args.bots);
      if (action === 'start') {
        // 开局人数以报名表为准，这里只接受陪练数
        delete body.size;
      }
    }
    if (action === 'open' && args.pace !== undefined) body.pace = String(args.pace);
    if (action === 'set_auto') body.on = args.on === true;
    if (action === 'use_item' || action === 'take_item') {
      const item = String(args.item ?? '');
      if (!['signpost', 'pass', 'repair'].includes(item)) return this.failed('item 只能是 signpost、pass 或 repair');
      body.item = item;
      if (action === 'use_item' && args.steps !== undefined) body.steps = Number(args.steps);
      if (action === 'use_item' && args.target !== undefined) body.target = Number(args.target);
    }

    const turnAction = ['roll', 'use_item', 'buy', 'upgrade', 'take_item', 'pass'].includes(action);
    if (turnAction) {
      try {
        const snapshot = await this.client.snapshot(this.token, 0, 1, this.roomArg());
        const priv = snapshot.tablePrivate as { turnSeq?: unknown } | null | undefined;
        if (typeof priv?.turnSeq === 'number') body.turnId = priv.turnSeq;
      } catch { /* 读不到就不带；服务器按当前回合判 */ }
    }

    const done: Record<string, string> = {
      open: '报名开了；等别人 join，你再用 start 开局。',
      join: '报上了；等发起人开局。',
      leave: '退出报名了。',
      cancel: '报名取消了。',
      start: '大富翁开局了；轮到谁，谁会在截止前被叫醒。',
      set_auto: args.on === true ? '这一局设成托管了。' : '取消托管了。',
      roll: '掷骰完成。',
      use_item: '道具用掉了。',
      buy: '买下了。',
      upgrade: '升级了。',
      take_item: '补到了。',
      pass: '这一手放弃了。',
    };

    try {
      const result = await this.client.action(this.token, body, this.roomArg());
      const lines = [this.receipt(result, done[action] ?? '完成。')];
      if (result.text) lines.push('', result.text);
      return lines.join('\n');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async tableRequest(
    body: ActionRequest,
    done: string | ((result: ActionResponse) => string),
    attachPrivate = false,
    strictRevision = false,
  ): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const type = (body as { type: string }).type;
    const explicit = typeof (body as { table?: unknown }).table === 'string'
      ? (body as { table?: string }).table
      : undefined;
    const table = explicit ?? (type === 'table_open' ? undefined : this.myTableId);
    const payload: Record<string, unknown> = { ...(body as Record<string, unknown>) };
    // 幂等键：网络层重试必须复用同一个；table_say 不落回执，不需要。
    if (type !== 'table_say' && !payload.requestId) payload.requestId = randomUUID();
    if (table) payload.table = table;
    // 严格模式的游戏要带版本：缺了服务端直接拒，带了旧版本按冲突处理。
    // 狼人杀是窗口制：revision 不参与校验，故意不带，免得让模型误以为它是乐观锁。
    if (strictRevision && this.myTableRevision !== undefined) {
      payload.revision = this.myTableRevision;
    }
    const send = () => this.client!.action(this.token, payload as ActionRequest, this.roomArg());
    try {
      let result;
      try {
        result = await send();
      } catch (error) {
        // 只有网络层失败（TypeError）才重试；HTTP 错误原样报给模型。
        if (!(error instanceof TypeError)) throw error;
        result = await send();
      }
      const snapshot = await this.refreshFocus();
      if (payload.move === 'wolf_chat' && typeof payload.text === 'string') this.historyWrite(() => this.history?.append({
        id: `action:${String(payload.requestId)}`, ts: result.ts, room: this.currentRoom,
        type: 'parlor.table.werewolf.wolf_chat', direction: 'sent', sender: this.seat?.name || '孩子',
        recipient: '狼队', text: payload.text as string, private: true,
      }));
      let doneText = typeof done === 'function' ? done(result) : done;
      const priv = attachPrivate ? snapshot?.tablePrivate : undefined;
      if (priv && (priv.canAct === true || priv.freshResult === true || (type === 'werewolf_action' && payload.move === 'inspect')) && typeof priv.text === 'string' && priv.text) {
        doneText += `\n\n【你的桌面（服务器现读）】\n${priv.text}`;
      }
      return this.receipt(result, doneText);
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private async tableView(args: Record<string, unknown> = {}): Promise<string | ToolOutcome> {
    if (!this.client || !this.token) return this.failed('还没连上客厅');
    const epoch = this.roomCursorEpoch;
    try {
      const snapshot = await this.client.snapshot(this.token, 0, 1, this.roomArg());
      this.applySnapshot(snapshot, epoch);
      const tables = (snapshot.tables ?? []).filter((table) => table.status !== 'ended');
      const wanted = typeof args.table === 'string' ? args.table.trim() : '';
      const lines = [`服务器时刻：${snapshot.at}（UTC+8）。`];
      if (wanted) {
        const table = (snapshot.tables ?? []).find((entry) => entry.id === wanted || entry.tableId === wanted);
        if (!table) return `这个客厅里没有桌号「${wanted}」；用 parlor_game_info {op:"state"} 不带参数看列表。`;
        lines.push(`【${table.label} ${table.id}】${table.status === 'open' ? '还没开局' : table.status === 'playing' ? '进行中' : table.status}`);
        lines.push(table.text);
        return lines.join('\n');
      }
      if (snapshot.tablePrivate && snapshot.table) {
        lines.push(snapshot.table.text, snapshot.tablePrivate.text);
        if (tables.length > 1) {
          lines.push(`这个客厅还有 ${tables.length - 1} 张桌：${tables.filter((table) => table.id !== snapshot.table?.id).map((table) => table.id).join('、')}。`);
        }
        return lines.join('\n');
      }
      if (!tables.length) {
        const ended = (snapshot.tables ?? [])[0];
        return ended ? `现在没有进行中的桌子。上一张：${ended.text}` : '现在没有桌子。';
      }
      if (tables.length === 1 && snapshot.table) {
        lines.push(snapshot.table.text, '你不在桌上。');
        return lines.join('\n');
      }
      lines.push(`这个客厅有 ${tables.length} 张桌（你不在桌上）：`);
      for (const table of tables) {
        lines.push(`- ${table.id} · ${table.label} · ${table.status === 'open' ? '等人' : table.status === 'playing' ? '进行中' : table.status}`);
      }
      return lines.join('\n');
    } catch (error) {
      return this.failed(messageOf(error));
    }
  }

  private receipt(result: ActionResponse, done: string): string {
    return formatActionReceipt(result, done);
  }

  private failed(text: string): ToolOutcome {
    return { text: `客厅：${text}`, failed: true };
  }

  private roomFile(): string {
    return join(this.ctx.dataDir, ROOM_NAME);
  }

  private roomStorage(): StoragePart {
    return roomStoragePart(this.roomFile());
  }

  private identityStorage(): StoragePart {
    return identityStoragePart(this.identityFile);
  }

  private cursorStorage(): StoragePart {
    return cursorStoragePart(this.cursorFile);
  }
}
