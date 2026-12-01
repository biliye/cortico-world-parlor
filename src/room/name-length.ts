export const MAX_DISPLAY_NAME = 24;

export const nameSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const normalizeNameText = (name: string): string => name.normalize('NFKC').trim().replace(/\s+/g, ' ');

// 完整的标准 emoji 可以包含连接符和标签字符。
// 浏览器面板只导入不依赖此正则的函数，PURE 标记让打包器移除旧浏览器不支持的 v 模式。
const nameControls = /* @__PURE__ */ new RegExp('(\\p{RGI_Emoji})|\\p{C}', 'gv');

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

export const truncateDisplayName = (name: string, limit: number): string => {
  if (name.length > limit) {
    for (const { index, segment } of nameSegments.segment(name)) {
      if (index + segment.length > limit) return name.slice(0, index).trimEnd();
    }
  }
  return name.trimEnd();
};
