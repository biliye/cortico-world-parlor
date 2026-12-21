import { HttpError } from './http-error.ts';
import { hasInvalidNameCharacters, MAX_DISPLAY_NAME, nameSegments, normalizeDisplayName, truncateDisplayName } from './name-length.ts';

export { hasInvalidNameCharacters, MAX_DISPLAY_NAME, normalizeDisplayName, truncateDisplayName } from './name-length.ts';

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
