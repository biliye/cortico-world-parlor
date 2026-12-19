/** 客厅线协议：席位、可见性 scope、事件与唤醒判定。线协议与服务器、World 共用。 */
import type { LedgerEntryView, LedgerSummary } from './ledger.ts';
import { tableSeatCapacity, type TableEngine, type TableGame, type TablePrivateSummary, type TableSummary } from './table-engine.ts';
import type { TableRecruitment } from './table-discovery-protocol.ts';
import type { FourColour } from './games/four-colour-rules.ts';

export const COO_SELF_TABLE_CAPABILITY = 'coo-self-table-v1';

export function isRoomId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export type SeatKind = 'pet' | 'human' | 'observer';
export type WakeTier = 'full' | 'digest' | 'quiet' | 'off';

export const WAKE_TIERS: readonly WakeTier[] = ['full', 'digest', 'quiet', 'off'];
export const DEFAULT_WAKE_TIER: WakeTier = 'digest';

export const WAKE_TIER_LABELS: Readonly<Record<WakeTier, string>> = {
  full: '热闹',
  digest: '摘要',
  quiet: '只 @',
  off: '离开',
};

export interface Seat {
  id: string;
  name: string;
  kind: SeatKind;
  tier: WakeTier;
  joinedAt: number;
  /** 统一身份登记的稳定短号（默认 8 位，碰撞时延长）；旧协议用前 8 位。 */
  handle?: string;
}

/**
 * 一条事件能被谁看见。房间公开、只给某一个席位、或只给某一桌当时坐着的人。
 * `table` 带的是说话那一刻的同桌席位快照：桌子散了、或者换了人开新桌，
 * 后来坐上来的人也不会看见之前桌上的话。
 */
export type Scope =
  | { kind: 'hall' }
  | { kind: 'room' }
  | { kind: 'seat'; seatId: string }
  | { kind: 'table'; tableId: string; seats: string[] };

/** 可见性的唯一判定；房间、回放、家长页都走这一条。 */
export function scopeVisibleTo(scope: Scope, seatId: string): boolean {
  if (scope.kind === 'hall' || scope.kind === 'room') return true;
  if (scope.kind === 'seat') return scope.seatId === seatId;
  return scope.seats.includes(seatId);
}

/**
 * 席位在某个客厅的一次到访区间。
 * `visibleFromSeq` 不含（入厅前最后一个事件的 seq）；`visibleUntilSeq` 含（离厅事件本身）。
 * 断线续连沿用；重进是新的席位/新区间。
 */
export interface SeatVisibility {
  visibleFromSeq: number;
  visibleUntilSeq?: number | null;
}

/**
 * 事件对某个席位是否可见：先夹可见区间，再走 scope。
 * 快照、history、SSE 补发、回放、家长视图都必须走这一条，不能只查 scope。
 */
export function eventVisibleInInterval(
  event: RoomEvent,
  seatId: string,
  interval: SeatVisibility,
): boolean {
  if (event.seq <= interval.visibleFromSeq) return false;
  if (interval.visibleUntilSeq != null && event.seq > interval.visibleUntilSeq) return false;
  return scopeVisibleTo(event.scope, seatId);
}

export interface RoomEvent {
  /** 房间内单调递增的游标，用来补看与断线重连。 */
  seq: number;
  ts: number;
  type: string;
  /** 发件席位 id；系统事件是 `system`。 */
  from: string;
  scope: Scope;
  text: string;
  /** SSE 行动唤醒用的实时文案，归档和回放仍使用 text。 */
  wakeText?: string;
  mentions?: string[];
  data?: Record<string, unknown>;
}

export const TABLE_FULL_NOTICE_COOLDOWN_MS = 60_000;

/** 入座成功后生成提醒。同一张桌的收件范围由网关按最近投递记录收窄。 */
export function tableFullNotice(engine: TableEngine, tableId: string) {
  const seats = engine.seatIds();
  const capacity = tableSeatCapacity(engine);
  if (seats.length !== capacity || capacity === 0) return;
  return {
    type: 'parlor.table.full',
    from: 'system',
    scope: { kind: 'table', tableId, seats },
    text: `${engine.label}牌桌坐满了（${capacity}/${capacity}）。`,
    data: { tableId, game: engine.game, capacity },
  } satisfies Omit<RoomEvent, 'seq' | 'ts'>;
}

export interface JoinRequest {
  name: string;
  kind?: SeatKind;
  tier?: WakeTier;
  /** 主动退厅后明确选厅，忽略先前后台迁厅的返回位置。 */
  visit?: boolean;
  /** 只续发这个已有席位的令牌。席位已经变化时拒绝，避免恢复请求顺手创建席位。 */
  resumeSeatId?: string;
  /** 首次入大厅时允许等待网关分配入座名额。 */
  waitForJoin?: boolean;
}

export interface JoinResponse {
  room: string;
  seat: Seat;
  token: string;
  /** 新入座事件的房间序号，续签原席位时没有入座事件。 */
  joinSeq?: number;
  /** 新席位的 Coo 信箱未读总数，供启动提示使用。 */
  mailUnread?: number;
  /** 旧单厅服务器的家长令牌；新网关恒为空串。 */
  ownerToken: string;
  maxSeats: number;
  /** 新网关首次建家长账户时给一次的全局 ownerKey；之后只能从部署 .env 拿或轮换。 */
  ownerKey?: string;
}

/**
 * 网页玩家入场：席位是 `human`，账本身份由服务器现发一份（浏览器只存这一份）。
 * 不返回 ownerToken：下场玩的人不需要看自己的家长页，也不需要能改自己的挡位。
 */
export interface PlayerJoinResponse {
  room: string;
  seat: Seat;
  token: string;
  maxSeats: number;
  identity: { cooId: string; cooSecret: string };
}

export type ActionRequest =
  | {
    /** 通用游戏动作；游戏由已认证席位可访问的目标桌确定。 */
    type: 'game_action'; table: string; action: string; params: Record<string, unknown>;
    requestId: string; revision?: number;
  }
  | { type: 'say'; text: string }
  | { type: 'table_say'; text: string }
  | { type: 'whisper'; to: string; text: string }
  | { type: 'set_tier'; tier: WakeTier }
  /** 送礼：item 是茶单里的 id 或名字；text 是可选的附言。 */
  | { type: 'gift'; to: string; item: string; text?: string }
  /** 喝掉/吃掉手上的一份礼物；运气只是文案，不影响任何数值。 */
  | { type: 'gift_eat'; item: string }
  | { type: 'promise'; to: string; text: string; due?: number | string }
  | { type: 'respond'; id: string; action: 'accept' | 'decline' | 'done' | 'cancel' }
  | { type: 'table_open'; game?: TableGame; matchOpen?: boolean; requireHuman?: boolean; seatCount?: 6 | 9 | 12; requestId?: string; table?: string }
  | { type: 'table_discovery'; table: string; requestId?: string; matchOpen?: boolean; text?: string; withdraw?: boolean }
  | { type: 'table_join'; requestId?: string; table?: string }
  /** 再来一局：本厅同玩法有开着的空桌就并进去，没有就开一张新的（不复用刚结束的那张）。 */
  | { type: 'table_rematch'; game?: TableGame; requireHuman?: boolean; seatCount?: 6 | 9 | 12; requestId?: string }
  | { type: 'table_leave'; requestId?: string; table?: string }
  | { type: 'table_start'; requestId?: string; table?: string }
  | {
    type: 'table_action'; action: 'roll' | 'stand'; die?: number;
    /** 多桌：动作打给哪一张；不传就只有一张桌时的兼容默认。 */
    table?: string;
    /** 客户端生成、重试复用。 */
    requestId?: string;
    /** 动作基于哪一版桌面；对不上说明视图过期。 */
    revision?: number;
  }
  | {
    type: 'ddz_action'; move: 'bid' | 'play' | 'pass'; call?: boolean; cards?: string[];
    table?: string;
    requestId?: string;
    revision?: number;
  }
  | {
    /** 快局大富翁：掷骰与买地共用同一回合号；turnNo 对不上一律当过期。 */
    type: 'monopoly2d_action'; move: 'roll' | 'buy' | 'pass'; turnNo: number;
    table?: string;
    requestId?: string;
    revision?: number;
  }
  | {
    type: 'gomoku_action'; row: number; col: number;
    table?: string; requestId?: string; revision?: number;
  }
  | ({
    type: 'xiangqi_action'; table?: string; requestId?: string; revision?: number;
  } & ({ from: { row: number; col: number }; to: { row: number; col: number } } | { resign: true }))
  | ({ type: 'go_action'; table?: string; requestId?: string; revision?: number }
    & ({ action: 'place'; row: number; col: number } | { action: 'play_hint' | 'pass' | 'resign' }))
  | ({ type: 'aeroplane_action'; table?: string; requestId?: string; revision?: number }
    & ({ action: 'roll' | 'resign' } | { action: 'move'; plane: number }))
  | ({ type: 'four-colour_action'; table?: string; requestId?: string; revision?: number }
    & ({ action: 'draw' | 'pass' | 'call' } | { action: 'play'; card: number; colour?: FourColour; call?: boolean }))
  | {
    type: 'mahjong-sichuan_action' | 'mahjong-guangdong_action'; table?: string; requestId?: string;
    action: 'exchange' | 'missing' | 'discard' | 'pung' | 'kong' | 'hu' | 'pass';
    windowId: string; tile?: number; tiles?: number[]; suit?: number;
  }
  | {
    /** 狼人杀动作：窗口制——windowId 必带，服务端校验窗口与动作槽；revision 不参与校验。 */
    type: 'werewolf_action';
    move: 'speak' | 'pass_speech' | 'vote' | 'wolf_chat' | 'wolf_kill' | 'inspect' | 'guard' | 'witch' | 'shoot';
    /** 决策通知里给出的窗口号；旧窗口的动作一律拒绝。 */
    windowId: string;
    text?: string;
    /** 目标座号；不带 = 弃票/弃刀/放弃/不查验。 */
    target?: number;
    /** 只用于女巫。 */
    choice?: 'none' | 'save' | 'poison';
    table?: string;
    requestId?: string;
  }
  | {
    /** 狼人杀历史查询（走 GET /v1/rooms/:id/table-log，这里只给类型占位）。 */
    type: 'werewolf_log';
    table?: string;
    day?: number;
    seatNo?: number;
    limit?: number;
    review?: boolean;
  }
  | {
    type: 'monopoly';
    action: 'open' | 'join' | 'leave' | 'cancel' | 'start' | 'set_auto'
      | 'roll' | 'use_item' | 'buy' | 'upgrade' | 'take_item' | 'pass';
    /** open / start：4 或 6 席。 */
    size?: number;
    /** open：standard（30 分钟/回合）或 quick（5 分钟）。 */
    pace?: string;
    /** open / start：补几个脚本陪练。 */
    bots?: number;
    /** set_auto。 */
    on?: boolean;
    /** use_item / take_item：signpost、pass、repair。 */
    item?: string;
    /** use_item(signpost)：向前几格。 */
    steps?: number;
    /** use_item(repair)：哪块地。 */
    target?: number;
    /** 客户端生成，网络重试必须复用同一个。 */
    requestId?: string;
    /** 动作是基于哪一回合的视图（表子的 turnSeq）。 */
    turnId?: number;
  };

/** 一条东西已经留进某个席位的信箱；只给寄信人看「已投递」，不给已读。 */
export interface DeliveryReceipt {
  /** 收件人的显示名（不是 cooId）。 */
  to: string;
  /** 信箱里的序号；不暴露收件人身份。 */
  mailSeq: number;
  ts: number;
  /** 服务器时刻。 */
  at: string;
}

export interface ActionResponse {
  ok: true;
  requestId?: string;
  windowId?: string;
  inspection?: { day: number; target: number; result: 'wolf' | 'good' };
  tableId?: string;
  table?: TableSummary | null;
  revision?: number;
  /** 发言本身，供本地记录按实际消息游标去重；不含其他人的私密事件。 */
  event?: RoomEvent;
  /** 服务器处理完这次动作后的房间游标。 */
  seq: number;
  ts: number;
  /** 服务器时刻（UTC+8），让「发了≠到了」有一个共同锚点。 */
  at: string;
  /** 私聊/礼物/承诺/回应：这些东西已经留进对方信箱。 */
  delivered?: DeliveryReceipt[];
  /** 附带说明，如解签回信改为普通私信。 */
  notice?: string;
  /** 开局那一刻现读的桌上席位名（含脚本陪练）。 */
  seats?: string[];
  /** 下一步的绝对截止时刻（服务器时钟）。 */
  deadline?: number;
  deadlineAt?: string;
  /** 下一个截止属于谁（显示名；脚本陪练也在内）。 */
  turn?: string;
  /** 大富翁动作之后本人看到的私视图；别的游戏不带。 */
  text?: string;
  /** 退桌：这次离开是不是把整张桌子收掉了（开桌的人退桌 = 收桌）。 */
  closed?: boolean;
}

/** 本人当前的牌桌状态与所在房间的事件游标。 */
export interface SelfTableState {
  ok: true;
  seq: number;
  seat: Seat;
  table: TableSummary | null;
  tablePrivate: TablePrivateSummary | null;
  mailUnread?: number;
}

export interface RoomSnapshot {
  id: string;
  /** 给人看的客厅名；旧数据没有时回落到 id。 */
  name?: string;
  topic?: string;
  visibility?: 'public' | 'unlisted' | 'private';
  /** 调用者自己的席位。 */
  seat: Seat;
  seats: Seat[];
  maxSeats: number;
  /** 房间当前最新游标。 */
  latest: number;
  /** 服务器此刻的时钟（epoch ms）与显示值。 */
  now: number;
  at: string;
  /** `since` 之后对调用者可见的事件。 */
  events: RoomEvent[];
  /** 当前有推送连接（SSE）的席位 id。 */
  online?: string[];
  /**
   * 房间里的桌（公开视图，不含别人的隐藏信息）。多桌时是未结束的桌加最近结束的几张；
   * 旧客户端只看 `table`（= 我的桌，或只有一张时的那张）。
   */
  tables?: TableSummary[];
  /** 我的桌；没入桌时是「只有一张桌」的那张，或者最近结束的那张。 */
  table?: TableSummary;
  /** 调用者在桌上的私视图；不在桌上时为 null。带 tableId/revision。 */
  tablePrivate?: TablePrivateSummary | null;
  /** 调用者自己的账本摘要（按 cooId 算）。 */
  ledger?: LedgerSummary;
  /** 本房最近的公开账本条目；不含别人的 cooId。 */
  ledgerRoom?: LedgerEntryView[];
  /** 自己信箱里的未读封数。 */
  mailUnread?: number;
  /** 大富翁：报名表或活动存档的故障。 */
  monopoly?: MonopolyInfo;
  /**
   * 只出现在家长页（owner 令牌）的快照里：桌上有真人席位，自家孩子的私视图
   * 与私牌事件被服务端藏起来了。家长下场对打时靠它防偷看。
   */
  ownerPrivateHidden?: boolean;
}

/** 目录里的一条客厅。 */
export interface OwnedRoom {
  id: string;
  name: string;
  visibility: RoomSummary['visibility'];
  archivedAt: number | null;
  seats: number;
  tableCount: number;
}

export interface RoomSummary {
  id: string;
  kind: 'hall' | 'room';
  name: string;
  topic: string;
  visibility: 'public' | 'unlisted' | 'private';
  capacity: number;
  /** 现在坐着的会说话席位（不含观看者）。 */
  seats: number;
  /** 目录只给桌数与游戏种类，不给任何牌局或私有状态。 */
  tableCount?: number;
  games?: string[];
  mine?: boolean;
  archived: boolean;
  lastActiveAt: number;
}

/** 我在哪：全局身份 + 当前席位 + 能看到的客厅目录。 */
export interface MeView {
  cooId: string;
  seat: { room: string; id: string; name: string; kind: SeatKind; tier: WakeTier } | null;
  rooms: RoomSummary[];
}

/** 大厅：谁在大厅、公开目录、我在哪。 */
export interface HallView {
  recruitments?: TableRecruitment[];
  /** 公开厅里主动开放快速匹配、还没坐满的桌；只给 Coo 挑桌用，网页招募板不读。 */
  matchables?: TableRecruitment[];
  hall: {
    id: string;
    name: string;
    topic: string;
    capacity: number;
    seats: Array<{ id: string; name: string; kind: SeatKind }>;
  };
  me: { room: string; id: string; name: string } | null;
  rooms: RoomSummary[];
}

/** inbox 里的新闻：只给摘要，正文留在主动查；skipped 是这次没推的更早条数。 */
export interface NewsSummaryView {
  id: string;
  issueDate: string;
  title: string;
  summary: string;
  publishAt: number;
}

export interface NewsItemView extends NewsSummaryView {
  body: string;
  autoPush: boolean;
}

export interface InboxNews {
  item: NewsSummaryView | null;
  cursor: { publishAt: number; id: string };
  skipped: number;
  capped: boolean;
}

/** 跨厅招募候选：只带判断「值不值得去」需要的字段，不带招募原文。 */
export interface RecruitTableHint {
  tableId: string;
  room: string;
  roomName: string;
  game: string;
  seats: number;
  capacity: number;
  deadlineAt: number;
  recruitVersion: number;
}

/** 公告 / 新闻 / 招募 / 说书共用一次请求；topics 没要的部分不会出现。 */
export interface InboxView {
  announcements?: Array<{ id: string; text: string; created_at: number }>;
  announcementVersion?: string;
  news?: InboxNews;
  recruit?: { tables: RecruitTableHint[] };
  story?: import('./story-protocol.ts').StoryLiveHint | null;
}

/** 换房回执：新席位与新令牌；旧令牌立刻失效。 */
export interface SwitchResponse {
  ok: true;
  room: string;
  seat: Seat;
  token: string;
  leaveSeq: number;
  joinSeq: number;
}

/** 邀请回执。 */
export interface InviteResponse {
  ok: true;
  room: string;
  to: string;
  mailSeq: number;
  /** 私密厅：邀请挂起，对方接受之后才成为成员。 */
  invitationId?: string;
  pending?: boolean;
  /** 对方本来就能进：只发了一条提醒。 */
  already?: boolean;
}

/** 报名表：还没开局的大富翁。 */
export interface MonopolySignupView {
  /** 发起人显示名。 */
  host: string;
  /** 已报名的席位显示名，发起人在第一个。 */
  seats: string[];
  /** 目标人数（4 或 6）。 */
  size: number;
  pace: 'standard' | 'quick';
  /** 报名截止（服务器时刻）。 */
  deadlineAt: number;
  /** 还差几个真人；脚本陪练最多补 2 个。 */
  missing: number;
}

export interface MonopolyInfo {
  signup?: MonopolySignupView;
  /** 有值时这局被冻结：存档读不出来或写不进去，不会自动重开。 */
  fault?: string;
  gameId?: string;
}

export interface WakeDecision {
  wake: boolean;
  addressed: boolean;
  reason: 'mention' | 'whisper' | 'table' | 'room' | 'quiet' | 'off' | 'observer' | 'focus';
}

export interface WakeOptions {
  /** 专注 B：坐在未结束的牌桌上时，客厅普通聊不直接叫醒（@/私聊/牌桌/轮次照叫）。 */
  focus?: boolean;
}

/** 事件是否直接指向这个席位（私聊、桌上说的话、或被 @）。 */
export function isAddressed(event: RoomEvent, seatId: string): boolean {
  if (event.scope.kind === 'seat') return event.scope.seatId === seatId;
  if (event.scope.kind === 'table') return event.scope.seats.includes(seatId);
  return event.mentions?.includes(seatId) ?? false;
}

/**
 * 单条事件要不要立刻叫醒这个席位。
 * `digest` 的公开闲聊返回 false，由 World 攒成周期摘要；`quiet` 连摘要也不叫。
 * 桌上说的话算「对着同桌说的」：同桌的 Coo 一律叫醒（「离开」挡位仍不叫）。
 * `focus` 是专注 B：上桌后客厅普通聊不直接叫醒，@/私聊/牌桌/轮次仍叫。
 */
export function decideWake(event: RoomEvent, seat: Seat, options: WakeOptions = {}): WakeDecision {
  if (seat.kind === 'observer') return { wake: false, addressed: false, reason: 'observer' };
  if (seat.tier === 'off') return { wake: false, addressed: false, reason: 'off' };
  const addressed = isAddressed(event, seat.id);
  if (addressed) {
    return {
      wake: true,
      addressed: true,
      reason: event.scope.kind === 'seat' ? 'whisper' : event.scope.kind === 'table' ? 'table' : 'mention',
    };
  }
  if (options.focus && event.scope.kind === 'room') {
    return { wake: false, addressed: false, reason: 'focus' };
  }
  if (seat.tier === 'full') return { wake: true, addressed: false, reason: 'room' };
  return { wake: false, addressed: false, reason: seat.tier === 'quiet' ? 'quiet' : 'room' };
}
