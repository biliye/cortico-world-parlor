import type { GameSpec } from '../game-specs.ts';
import { GAME_PRESENTATION } from '../game-labels.ts';

export type WordGame = 'story-chain' | 'twenty-questions';
export type WordMove = 'write' | 'pass' | 'secret' | 'ask' | 'guess' | 'yes' | 'no';
export type WordEntry = {
  seat: string;
  move: 'write' | 'pass' | 'ask' | 'guess';
  text?: string;
  result?: 'yes' | 'no' | 'timeout' | 'correct' | 'wrong';
};
export const WORD_CAPACITY = 6;
export const WORD_TURN_MS = 90_000;
export const STORY_LINES = 9;
export const QUESTION_LIMIT = 20;
export const WORD_LIMITS = { write: 100, ask: 60, guess: 24, secret: 24 };
export const STORY_RULES = [
  '2–6 人，桌主起笔，按座次每人接一句，每句最多 100 字。每三句成一段，下一段接着上一段写。',
  '写满三段共九行后展示全文。跳过的位置留白，大家共同完成故事，不计胜负或等级分。',
  '每手 90 秒，可主动跳过。超时也留白，照常传给下一位。',
];
export const QUESTION_RULES = [
  '2–6 人，桌主秘密写下一个具体事物（最多 24 字）。其他人轮流提问（最多 60 字），桌主只能答是或否。',
  '提问和直接猜各占一次。直接猜按谜底文字判定，忽略大小写、全半角和空白。猜中者获胜，用完 20 次仍未猜中则桌主获胜，终局揭晓谜底。不计等级分。',
  '每手 90 秒。出题超时则流局，提问者跳过或超时占一次，桌主答题超时记为未答并换人。',
];

export function wordText(move: string, value: unknown, legacy = false): string | undefined {
  if (!Object.hasOwn(WORD_LIMITS, move)) {
    if (value !== undefined) throw new Error('这个动作不需要文字');
    return undefined;
  }
  const limit = WORD_LIMITS[move as keyof typeof WORD_LIMITS];
  const text = typeof value === 'string' ? value.trim() : '';
  // 组合符、变体选择符、填充符等不能单独成句。保留有可见主体的组合表情和重音。
  const visible = legacy ? /[^\s\p{Cf}]/u : /[^\s\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u;
  if (!text || text.length > limit || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text)
    || !visible.test(text)) throw new Error('请写一行有效文字，最多 ' + limit + ' 字');
  return text;
}

function spec(id: WordGame, rules: string[], moves: WordMove[], description: string): GameSpec {
  const actionType = id.replace('-', '_') + '_action';
  return {
    id, ...GAME_PRESENTATION[id], enabled: true, capacity: WORD_CAPACITY, minPlayers: 2,
    botFill: false, tableChat: false, rating: 'off', rules, openHint: rules[0],
    revisionMode: 'strict', actionKey: 'move', actionType,
    toAction: body => ({ move: body.move, text: body.text, turnNo: body.turnNo }),
    availableActions: view => view.canAct && Array.isArray(view.moves)
      ? moves.filter(move => (view.moves as unknown[]).includes(move)) : [],
    action: {
      description,
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          move: { type: 'string', enum: moves },
          turnNo: { type: 'integer', minimum: 1, description: '照抄当前桌面的 turnNo' },
          text: { type: 'string', description: '仅 write、secret、ask、guess 要填，单行' },
        }, required: ['move', 'turnNo'],
      },
      toBody(args) {
        if (!moves.includes(args.move as WordMove)) throw new Error('未知动作');
        const text = wordText(String(args.move), args.text);
        return { type: actionType, move: args.move, turnNo: args.turnNo, ...(text ? { text } : {}) };
      },
      done: body => body.move === 'secret' ? '谜底已封存，等待提问。' : '已记录，可查看最新桌面。',
    },
  };
}

export const STORY_CHAIN = spec('story-chain', STORY_RULES, ['write', 'pass'], 'write 接一句，pass 留白。');
export const TWENTY_QUESTIONS = spec('twenty-questions', QUESTION_RULES,
  ['secret', 'ask', 'guess', 'pass', 'yes', 'no'], 'secret 出题，ask 提问，guess 猜谜底，pass 跳过，yes/no 回答。');
