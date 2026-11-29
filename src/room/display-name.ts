import { HttpError } from './http.ts';

export const MAX_DISPLAY_NAME = 24;

export const hasInvalidNameCharacters = (name: string): boolean => /\p{C}/u.test(name);

/** 去掉不可显示字符，并兼容从旧记录复制到新席位的名字。 */
export const normalizeDisplayName = (value: unknown): string => (
  typeof value === 'string' ? value.replace(/\p{C}/gu, '').normalize('NFKC').trim().replace(/\s+/g, ' ') : ''
);

export const truncateDisplayName = (name: string, limit: number): string => (
  name.slice(0, limit).replace(/\p{Cs}$/u, '').trimEnd()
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
