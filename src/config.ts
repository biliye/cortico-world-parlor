import type { ConfigGroup } from 'cortico/core/types.ts';
import { DEFAULT_WAKE_TIER, type WakeTier } from './protocol/protocol.ts';

/** config.json 的 worlds.parlor 段，默认禁用；bot 或部署可启用。 */
export interface ParlorConfigSection {
  enabled: boolean;
  /** 空 = 由这个 World 自己开一台客厅；填 http(s) 地址 = 连别人的。默认连房主的服务器。 */
  serverUrl: string;
  parentArchive?: boolean;
  /** 统一身份服务；默认官方服务，普通用户不用配置。 */
  identityUrl?: string;
  /**
   * 邀请码。默认已经填好房主公开客厅那一份，装完不用再去设置里补；
   * 公共会馆留空时用公开默认码。其他服务器可填房主的码，留空则兼容部署 `.env`。
   * 存在 config.json 里。
   */
  inviteCode: string;
  room: string;
  /** 空 = 用 bot 的显示名。 */
  seatName: string;
  /** 自己开客厅时绑定的地址；127.0.0.1 = 只给本机，0.0.0.0 = 给局域网。 */
  host: string;
  port: number;
  /** 会说话的席位上限；观看者不计。 */
  maxSeats: number;
  /** 默认提醒挡位；改动会同步到服务器上的这个席位。 */
  wakeTier: WakeTier;
  /** 每日新闻：关闭后不拉取、不推送；主动查始终可用。 */
  news: boolean;
  /** 招募提示：关闭后同厅事件与 inbox 搭车都停；主动查可用。 */
  recruitNotice: boolean;
}

/** 房主的公共客厅；装完默认连这里，想自己开就把地址清空。 */
export const DEFAULT_SERVER_URL = 'https://parlor.com.cn';

/**
 * 房主公共客厅的邀请码，跟着包一起发。填成默认值是为了装完就能激活；
 * 自己开客厅（把 serverUrl 清空）时这一份不生效。
 */
export const DEFAULT_INVITE_CODE = 'parlor-cPBpxGcsOhzd';

/**
 * 多客厅网关里的「大厅」：装完默认落这里，能看谁在线、有哪些客厅、去哪串门。
 * 大厅不能开桌（`room-host.ts`），要打牌先进一个客厅。自己开客厅（单间服务器）没有大厅，
 * 会退回 `lobby`。
 */
export const DEFAULT_ROOM_ID = 'hall';

export const PARLOR_DEFAULTS: ParlorConfigSection = {
  enabled: false,
  serverUrl: DEFAULT_SERVER_URL,
  parentArchive: false,
  identityUrl: DEFAULT_SERVER_URL,
  inviteCode: DEFAULT_INVITE_CODE,
  room: DEFAULT_ROOM_ID,
  seatName: '',
  host: '127.0.0.1',
  port: 8790,
  maxSeats: 8,
  wakeTier: DEFAULT_WAKE_TIER,
  news: true,
  recruitNotice: true,
};

export const PARLOR_CONFIG_GROUP: ConfigGroup = {
  id: 'world:parlor',
  owner: 'world:parlor',
  schema: {
    type: 'object',
    title: '客厅',
    description: '一个共享房间。默认连房主的 https://parlor.com.cn；把地址清空就由这个 World 自己开一台。',
    properties: {
      'worlds.parlor.parentArchive': {
        type: 'boolean', title: '允许家长远程查看本机茶室档案',
        description: '默认关闭。允许绑定的家长通过当前网关查看已保存的聊天、私聊、说书和插图。网关能读取中转内容。修改后重启扩展生效。',
        'x-hot': false,
      },
      'worlds.parlor.serverUrl': {
        type: 'string',
        title: '服务器地址',
        description: '默认 https://parlor.com.cn。清空 = 自己开客厅（本机 + 端口）；填 http(s)://host:port = 连别人的房间。',
        'x-hot': false,
      },
      'worlds.parlor.identityUrl': {
        type: 'string', title: '身份服务地址',
        description: '默认 https://parlor.com.cn，跨服务器沿用身份。普通用户不用改；自建独立身份体系时才设置。',
        'x-hot': false,
      },
      'worlds.parlor.inviteCode': {
        type: 'string',
        title: '邀请码',
        description: '公共会馆（https://parlor.com.cn）留空或保留默认值都使用公开默认码。其他服务器请填房主给的码，也可留空读取部署 .env 的 PARLOR_INVITE_CODE。',
        'x-hot': false,
      },
      'worlds.parlor.room': {
        type: 'string',
        title: '房间名',
        description: '默认 hall（大厅，装完先在这里碰头）；同一个服务器上的席位要进同一个房间。大厅不能开桌，打牌要先 parlor_room {op:"visit",params:{room:"客厅 id"}} 进一个客厅。自己开客厅时这里没用（单间服务器固定 lobby）。',
        'x-hot': false,
      },
      'worlds.parlor.host': {
        type: 'string',
        title: '监听地址',
        description: '只有自己开客厅时有用：127.0.0.1 只给本机，0.0.0.0 给局域网。',
        'x-hot': false,
      },
      'worlds.parlor.port': {
        type: 'integer',
        title: '端口',
        description: '只有自己开客厅时有用。',
        minimum: 1,
        maximum: 65535,
        'x-hot': false,
      },
      'worlds.parlor.maxSeats': {
        type: 'integer',
        title: '席位上限',
        description: '只有自己开客厅时有用；会说话的席位上限为 2–30，观看者不计入。',
        minimum: 2,
        maximum: 30,
        'x-hot': false,
      },
      'worlds.parlor.wakeTier': {
        type: 'string',
        title: '提醒挡位',
        description: '热闹 = 闲聊也叫；摘要 = 被 @ 或私聊才叫，另加周期摘要；只 @ = 只有被 @ 或私聊；离开 = 完全不叫。',
        enum: ['full', 'digest', 'quiet', 'off'],
        'x-hot': true,
      },
      'worlds.parlor.news': {
        type: 'boolean',
        title: '每日新闻',
        description: '每天一期的新闻摘要（标题 + 摘要）。关闭后不再自动推送，仍可用 parlor_query 的 news 主动查看。',
        'x-hot': true,
      },
      'worlds.parlor.recruitNotice': {
        type: 'boolean',
        title: '招募提示',
        description: '有人开桌等人或发招募时，在同厅事件与下一次唤醒里顺带提一句。关闭后两条路径都停，仍可主动查。',
        'x-hot': true,
      },
    },
  },
};
