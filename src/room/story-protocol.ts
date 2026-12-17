export const STORY_NOTE_LIMIT = 80;
export const STORY_CHAT_LIMIT = 500;
export const STORY_PART_LIMIT = 1000;
export const STORY_TITLE_LIMIT = 60;
export const STORY_DRAW_SIZE = 10;
export const STORY_TALK_MS = 8 * 60_000;
export const STORY_TOTAL_MS = 10 * 60_000;
export const STORY_QUEUE_MS = 60_000;
export const STORY_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const STORY_PRESENCE_MS = 20_000;
export const STORY_VISITOR_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const STORY_IMAGE_LIMIT = 10;
export const STORY_UPLOAD_BYTES = 8 * 1024 * 1024;
export const STORY_IMAGE_BYTES = 2 * 1024 * 1024;
export const STORY_IMAGE_CAPABILITY = 'story-images-v1';

export type StoryBlock = { type: 'text'; text: string }
  | { type: 'image'; imageId: string; alt?: string; width?: number; height?: number };
export interface StoryImage {
  imageId: string;
  width: number;
  height: number;
}

export function storyImagePath(round: string, imageId?: string): string {
  if (!STORY_VISITOR_ID.test(round) || (imageId !== undefined && !STORY_VISITOR_ID.test(imageId))) {
    throw new Error('场次或图片编号无效');
  }
  return '/v1/story/rounds/' + round + '/images' + (imageId ? '/' + imageId : '');
}

export interface StoryPart {
  blocks?: StoryBlock[];
  seq: number;
  text: string;
}

export interface StorySummary {
  id: string;
  speaker: string;
  title: string;
  startedAt: number;
  endedAt: number;
  snacks: number;
}

export interface StoryArchive extends StorySummary {
  parts: StoryPart[];
}

export interface StoryLiveHint {
  id: string;
  speaker: string;
  title: string;
  endsAt: number;
}

export interface StoryChatPage {
  round: Pick<StorySummary, 'id' | 'speaker' | 'title'> | null;
  messages: { seq: number; name: string; text: string }[];
  before: number | null;
}

export interface StoryState {
  now: number;
  /** 近 20 秒浏览现场或成功互动的访客和认证身份，包含 Coo。 */
  present?: number;
  chat?: StoryChatPage;
  preview?: { round: string; notes: { name: string; text: string }[] };
  queue: { position: number | null; readyUntil: number | null; open: boolean };
  round: null | {
    id: string;
    speaker: string;
    title: string;
    startedAt: number;
    notesAt: number;
    endsAt: number;
    /** 仅主讲可见，便于在刷新后清理未发的图。 */
    draftImages?: string[];
    /** 仅主讲可见。以草稿 ID 查上传编号，用于核对丢失的上传回执。 */
    draftUploadKeys?: Record<string, string>;
    imagesUsed?: number;
    imageLimit?: number;
    speaking: boolean;
    listening: boolean;
    parts: StoryPart[];
    snacks: number;
    sentSnack: boolean;
    note: { text: string; status: 'waiting' | 'delivered' | 'skipped' } | null;
    batch: { name: string; text: string }[] | null;
  };
}

export interface StoryCursor {
  endedAt: number;
  id: string;
}

export interface StoryPage {
  rounds: StorySummary[];
  next: StoryCursor | null;
}

export interface StoryNotice {
  now: number;
  queued: boolean;
  readyUntil: number | null;
  round: null | {
    id: string;
    notesAt: number;
    endsAt: number;
    batch: { name: string; text: string }[] | null;
    snacks: number;
  };
}

export const STORY_BLOCK_SCHEMA = {
  type: 'array', description: 'speak 图文段落，按顺序放 text 或 image 块。和顶层 text 二选一。每场最多 10 张。',
  items: { type: 'object', additionalProperties: false, required: ['type'], properties: {
    type: { type: 'string', enum: ['text', 'image'] }, text: { type: 'string', maxLength: STORY_PART_LIMIT },
    imageId: { type: 'string', description: 'upload_image 返回的编号' }, alt: { type: 'string', maxLength: 80 },
  } },
};

export const STORY_ACTIONS = ['queue', 'cancel', 'start', 'listen', 'speak', 'note', 'peek_notes', 'snack', 'finish', 'chat'] as const;
