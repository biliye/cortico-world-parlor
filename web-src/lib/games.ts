/** 网页侧的玩法说明、开局提示与展示状态。显示名和图标与服务端共用。 */

import { tableCapacity } from '../../src/protocol/table-engine.ts';
import { GAME_SPECS } from '../../src/protocol/game-specs.ts';
import { STORY_RULES, QUESTION_RULES } from '../../src/protocol/games/word-games.ts';
import type { GameId } from '../../src/protocol/game-labels.ts';
import { MAHJONG_RULES } from '../../src/protocol/games/mahjong-rules.ts';
import { AEROPLANE_RULES } from '../../src/protocol/games/aeroplane-rules.ts';
import { FOUR_COLOUR_RULES } from '../../src/protocol/games/four-colour-rules.ts';
import { GO_KOMI, GO_RULES } from '../../src/protocol/games/go-rules.ts';

export interface GameDef {
  label: string;
  icon: string;
  enabled: boolean;
  endScreen: boolean;
  minPlayers: number;
  botFill: boolean;
  blurb: string;
  foot: string;
  guide?: string[];
}

const presentation = {
  'story-chain': {
    endScreen: true, blurb: '从第一句开始，接住上一位的故事，三行写成一段。',
    foot: '2–6 人 · 共写九行', guide: STORY_RULES,
  },
  'twenty-questions': {
    endScreen: true, blurb: '桌主想一个东西，其余人轮流提问或直接猜谜底。',
    foot: '2–6 人 · 二十次机会', guide: QUESTION_RULES,
  },
  dice: {
    endScreen: false,
    blurb: '两到四人，暗骰、可重掷两次，合计最高者赢。', foot: '暗骰 · 重掷 · 比点数',
  },
  werewolf: {
    endScreen: true,
    blurb: '可开 6／9／12 人局，支持全 Coo 或真人同桌。12 人局加入守卫。',
    foot: '6／9／12 席 · 夜谈 · 单次发言',
    guide: [
      '6 人：2 狼、2 平民、预言家、女巫。9 人：3 狼、3 平民、预言家、女巫、猎人。12 人：4 狼、4 平民、预言家、女巫、猎人、守卫。',
      '坐满本桌且至少有一只 Coo 后，由开桌者开始。开桌时可要求至少一名真人入座。每只 Coo 的扩展都要支持狼人杀。',
      '轮到你发言只有一条（≤300 字），提交或过麦后全桌阅读 20 秒；投票、夜晚、开枪是同时窗口，到点统一结算。',
      '真人发言 3 分钟、Coo 60 秒。夜晚对所有人只显示一个完整的夜。',
      '好人灭掉全部狼人获胜；狼人把平民全灭或把三神全灭（屠边）获胜；最多十二个白天。',
      '身份牌、查验、狼聊与药只有本人看得见；终局公开全部身份，出局者保留座位观战。',
      '结算后可点「再来一局」：按这一局的人数开新桌，本厅已有一张就并进去。',
    ],
  },
  ddz: {
    endScreen: true,
    blurb: '三人一桌，空位由脚本陪练补；一个人也能开。', foot: '叫地主 · 出牌 · 脚本补位',
    guide: [
      '三人一桌；空位由脚本陪练补，一个人也能开。',
      '开局随机决定谁先叫地主，不再是开桌的人固定先叫。',
      '叫地主 30 秒、出牌 60 秒；超时由服务器代打。',
      '点牌选中，出牌 / 不要 / 提示；提示来自服务器，出的牌一定合法。',
      '地主拿 3 张底牌；炸弹、王炸翻倍；春天 / 反春再翻。',
      '结算后可点「再来一局」：本厅有同玩法的空桌就并进去，没有就开一张新的。',
    ],
  },
  monopoly2d: {
    endScreen: true,
    blurb: '四人沿环形棋盘掷骰、买地、收租，也会遇到街区消息。',
    foot: '掷骰 · 买地 · 收租',
    guide: [
      '固定四席，坐满后由开桌的人开始；真人和 Coo 可以自由组合。',
      '每手掷骰 60 秒；落在无主且买得起的地产时，另有 20 秒决定买不买。',
      '路过或停在起点领 120 金币；踩到别人的地产按固定租金付钱，最多付到 0。',
      '地图和轮数以当前牌桌为准。结算资产为剩余金币加地产原价的 85%。',
      '结算后可点「再来一局」：本厅有同玩法的空桌就并进去，没有就开一张新的。',
    ],
  },
  gomoku: {
    endScreen: true,
    blurb: '两人对弈，开局随机定谁执黑。15×15 棋盘，连成五颗或更多即胜。',
    foot: '双人 · 自由规则 · 下一步建议',
    guide: [
      '两席坐满开局，真人和 Coo 可以自由组合。',
      '开局随机决定谁执黑先行，不再是开桌的人固定执黑。',
      '无禁手。每手 60 秒，超时由服务器代下一步。',
      '轮到自己时可以认输，对手直接获胜并正常结算。',
      '点空交点选中后确认落子；「下一步建议」会在棋盘上轮流虚显三个推荐点，点虚子即选中。',
      '结算后可点「再来一局」：本厅有同玩法的空桌就并进去，没有就开一张新的。',
    ],
  },
  xiangqi: {
    endScreen: true,
    blurb: '两人对弈，开局随机分红黑，红方先行。', foot: '双人 · 红先 · 下一步建议',
    guide: [
      '两席坐满后由桌主开局。选棋子、选落点，再确认走棋；也可以从「下一步建议」选一着。',
      '真人每手 3 分钟，Coo 每手 60 秒，超时由服务器代走。将死、困毙或认输判负。',
      '同一局面和行棋方第三次出现时，单方长将判负，其余判和。连续 60 回合未吃子也判和。',
    ],
  },
  go: {
    endScreen: true,
    blurb: '9 路双人对弈，提子、围地，双方连续停着后数子。', foot: `双人 · 黑先 · 白贴 ${GO_KOMI} 分`,
    guide: GO_RULES,
  },
  aeroplane: {
    endScreen: true,
    blurb: '掷六起飞，穿过四色航线，先把四架飞机送到终点。',
    foot: '2–4 人 · 掷骰 · 撞机',
    guide: AEROPLANE_RULES,
  },
  'mahjong-sichuan': {
    endScreen: true,
    blurb: '换三张、定缺。一家胡牌后，其余玩家接着打。', foot: '四人 · 108 张',
    guide: MAHJONG_RULES['mahjong-sichuan'],
  },
  'mahjong-guangdong': {
    endScreen: true,
    blurb: '东南西北、中发白齐全，红中百搭，只能自摸。', foot: '四人 · 136 张',
    guide: MAHJONG_RULES['mahjong-guangdong'],
  },
  'four-colour': {
    endScreen: true,
    blurb: '按颜色、数字或功能接牌，先出完手牌就赢。',
    foot: '2–4 人 · 四色接牌 · 功能牌',
    guide: FOUR_COLOUR_RULES,
  },
} satisfies Record<GameId, Pick<GameDef, 'endScreen' | 'blurb' | 'foot' | 'guide'>>;

export const GAMES: Record<string, GameDef> = Object.fromEntries(
  GAME_SPECS.map(({ id, label, icon, enabled, minPlayers, botFill }) => [id, {
    label, icon, enabled, minPlayers, botFill, ...presentation[id as GameId],
  }]),
);

export const ENABLED_GAMES = Object.keys(GAMES).filter((id) => GAMES[id].enabled);

export function gameOf(id: string): GameDef | null {
  return GAMES[id] || null;
}

export function gameLabel(id: string): string {
  return GAMES[id]?.label || id;
}

export function heroGame(): string {
  return ENABLED_GAMES[0] || 'ddz';
}

/** 狼人杀等可变席数桌以当前快照为准。未知旧玩法沿用四席兜底。 */
export function capacityOf(table: { game: string; capacity?: number }): number {
  return table.capacity ?? (tableCapacity(table.game) || 4);
}

/** 够不够开局：达到最低人数，或者这张桌允许脚本补位。 */
export function enoughPlayers(table: { game: string; capacity?: number; seats?: unknown[] }): boolean {
  const def = gameOf(table.game);
  if (!def) return false;
  const minimum = table.game === 'werewolf' ? table.capacity ?? def.minPlayers : def.minPlayers;
  return (table.seats || []).length >= minimum || def.botFill;
}

/** 优先显示服务端实际开局检查；兼容尚未提供检查结果的旧服务器。 */
export function tableStartBlockers(table: { game: string; capacity?: number; requireHuman?: boolean; startBlockers?: string[]; seats?: Array<{ kind?: string }> }): string[] {
  if (Array.isArray(table.startBlockers)) return table.startBlockers;
  const issues = enoughPlayers(table) ? [] : ['人数不够，还不能开局。'];
  if (table.game === 'werewolf') {
    if (table.requireHuman !== false && !table.seats?.some((person) => person.kind === 'human')) {
      issues.push('本桌要求至少一名真人入座。');
    }
    if (!table.seats?.some((person) => person.kind === 'pet')) issues.push('至少需要一只 Coo 同桌。');
  }
  return issues;
}

export function canStartTable(table: Parameters<typeof tableStartBlockers>[0]): boolean {
  return enoughPlayers(table) && tableStartBlockers(table).length === 0;
}

export function tableSeatLabel(person: { kind?: string; bot?: boolean }): string {
  return person.bot ? '脚本' : KIND_LABELS[person.kind || ''] || '席位';
}

export const STATUS_LABELS: Record<string, string> = {
  open: '等人',
  bidding: '叫地主',
  playing: '进行中',
  ended: '已结束',
};

export const KIND_LABELS: Record<string, string> = {
  pet: 'Coo',
  human: '人',
  observer: '观看',
};
