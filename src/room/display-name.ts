import { HttpError } from './http.ts';
import { MAX_DISPLAY_NAME, nameSegments, normalizeNameText, truncateDisplayName } from './name-length.ts';

export { MAX_DISPLAY_NAME, truncateDisplayName } from './name-length.ts';

// 完整的标准 emoji 可以包含连接符和标签字符。
const nameControls = new RegExp('(\\p{RGI_Emoji})|\\p{C}', 'gv');

export const hasInvalidNameCharacters = (name: string): boolean => {
  for (const [, emoji] of name.matchAll(nameControls)) {
    if (emoji === undefined) return true;
  }
  return false;
};

/** 去掉不可显示字符，并兼容从旧记录复制到新席位的名字。 */
export const normalizeDisplayName = (value: unknown): string => (
  typeof value === 'string'
    ? normalizeNameText(value.replace(nameControls, (_, emoji: string | undefined) => emoji ?? ''))
    : ''
);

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

/** 旧 World 在第 24 个 UTF-16 单元截断，可能只发来 emoji 的一部分。 */
function repairLegacyCooName(value: string): string {
  if (value.length !== MAX_DISPLAY_NAME) return value;
  const name = value.replace(/[\uD800-\uDBFF]$/u, '');
  const tail = nameSegments.segment(name).containing(name.length - 1);
  if (tail && hasInvalidNameCharacters(tail.segment)
    && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Component}]*$/u.test(tail.segment)) {
    return name.slice(0, tail.index);
  }
  return name;
}

export const cooSeatName = (value: unknown): string => {
  if (typeof value !== 'string' || value.length > MAX_DISPLAY_NAME) return customSeatName(value);
  // 旧 World 发送的名字已经截到上限，规范化可能让它变长。
  return truncateDisplayName(customSeatName(repairLegacyCooName(value)), MAX_DISPLAY_NAME);
};
