import { HttpError } from './http.ts';

export const MAX_DISPLAY_NAME = 24;

// 符合 Unicode RGI 的组合 emoji 需要保留中间的连接符。
const nameControls = new RegExp('(\\p{RGI_Emoji_ZWJ_Sequence})|\\p{C}', 'gv');
const nameSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const hasInvalidNameCharacters = (name: string): boolean => {
  for (const [, emoji] of name.matchAll(nameControls)) {
    if (emoji === undefined) return true;
  }
  return false;
};

/** 去掉不可显示字符，并兼容从旧记录复制到新席位的名字。 */
export const normalizeDisplayName = (value: unknown): string => (
  typeof value === 'string'
    ? value.replace(nameControls, (_, emoji: string | undefined) => emoji ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ')
    : ''
);

export const truncateDisplayName = (name: string, limit: number): string => {
  if (name.length > limit) {
    for (const { index, segment } of nameSegments.segment(name)) {
      if (index + segment.length > limit) return name.slice(0, index).trimEnd();
    }
  }
  return name.trimEnd();
};

/** 家长默认称呼由服务器根据孩子的昵称生成。 */
export const customSeatName = (value: unknown): string => {
  if (typeof value === 'string' && hasInvalidNameCharacters(value)) {
    throw new HttpError(400, '名字不能包含控制字符或不可见字符');
  }
  const name = normalizeDisplayName(value);
  const short = truncateDisplayName(name, MAX_DISPLAY_NAME);
  if (short.endsWith('的家长')) {
    throw new HttpError(400, '这个称呼由会馆保留给家长默认名，请换一个名字');
  }
  return name;
};
