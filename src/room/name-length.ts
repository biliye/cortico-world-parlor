export const MAX_DISPLAY_NAME = 24;

export const nameSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const normalizeNameText = (name: string): string => name.normalize('NFKC').trim().replace(/\s+/g, ' ');

export const truncateDisplayName = (name: string, limit: number): string => {
  if (name.length > limit) {
    for (const { index, segment } of nameSegments.segment(name)) {
      if (index + segment.length > limit) return name.slice(0, index).trimEnd();
    }
  }
  return name.trimEnd();
};
