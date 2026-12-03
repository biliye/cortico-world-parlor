import { computed, reactive, ref, watch } from 'vue';
import { api, ApiError } from '../api/client.ts';
import { setUnread as setMailUnread } from './mail.ts';
import { newRequestId } from './parlor.ts';
import { seat } from './session.ts';

export interface DmPerson {
  cooId: string;
  name?: string;
  handle?: string;
  online?: boolean;
  kind?: string;
}

export interface DmThread extends Omit<DmPerson, 'cooId'> {
  peer: string;
  pinned?: boolean;
  unread?: number;
  lastText?: string;
  lastFromMe?: boolean;
  lastTs?: number;
}

interface DmMessage {
  seq: number;
  fromMe?: boolean;
  unread?: boolean;
  text?: string;
  ts?: number;
}

interface MessagePage {
  peer?: DmPerson;
  messages: DmMessage[];
  hasMore: boolean;
}

interface ThreadPage {
  threads: DmThread[];
  unread: number;
  mailUnread?: number;
  next?: string;
}

type SendAttempt = { text: string; requestId: string; state: 'sending' | 'uncertain' };
const POS_KEY = 'parlor-dm-pos-v1';
const COMPOSER_KEY = 'parlor-dm-composer-v1';
const PAGE_SIZE = 60;
const THREAD_PAGE_SIZE = 50;
const RECONCILE_MS = 30_000;

export const open = ref(false);
export const threads = ref<DmThread[]>([]);
export const unread = ref(0);
export const archived = ref(false);
export const nextThreadPage = ref<string | null>(null);
export const listLoading = ref(false);
export const listError = ref('');
export const query = ref('');
export const people = ref<DmPerson[]>([]);
export const searching = ref(false);
export const searchError = ref('');
export const peer = ref<DmPerson | null>(null);
export const messages = ref<DmMessage[]>([]);
export const loading = ref(false);
export const earlierLoading = ref(false);
export const hasEarlier = ref(false);
export const earlierError = ref('');
export const error = ref('');
export const sendError = ref('');
export const sent = ref(false);
export const pos = ref<{ left: number; top: number } | null>(readPos());
export const archiveNotice = ref<DmThread | null>(null);
const drafts = reactive(new Map<string, string>());
const attempts = reactive(new Map<string, SendAttempt>());
export const draft = computed({
  get: () => (peer.value ? drafts.get(peer.value.cooId) : undefined) ?? '',
  set: text => {
    if (peer.value) {
      const id = peer.value.cooId;
      if (text) drafts.set(id, text);
      else drafts.delete(id);
      saveComposer();
    }
    sent.value = false;
  },
});
export const attempt = computed(() => peer.value ? attempts.get(peer.value.cooId) : undefined);

let searchTimer: number | undefined;
let searchVersion = 0;
let refreshTimer: number | undefined;
let reconcileTimer: number | undefined;
let epoch = 0;
let listVersion = 0;
let threadListSize = THREAD_PAGE_SIZE;
let listTask: Promise<void> | undefined;
let listAgain = false;
let messageTask: Promise<void> | undefined;
let messageAgain = false;
let earlierTask: Promise<void> | undefined;
let selectionVersion = 0;
let latestLoaded = 0;
let oldestLoaded: number | undefined;
let loaded = false;
const readQueue = new Map<string, Set<number>>();
let readTask: Promise<void> | undefined;
let readAgain = false;

function available(): boolean {
  return !!seat.value && !seat.value.guest;
}

function restoreComposer(): void {
  try {
    const saved = JSON.parse(sessionStorage.getItem(COMPOSER_KEY) || 'null');
    if (!saved) return;
    if (!available() || saved.cooId !== seat.value?.cooId) {
      sessionStorage.removeItem(COMPOSER_KEY);
      return;
    }
    for (const entry of Array.isArray(saved.drafts) ? saved.drafts : []) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') drafts.set(entry[0], entry[1]);
    }
    for (const entry of Array.isArray(saved.attempts) ? saved.attempts : []) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
      const [id, pending] = entry;
      if (typeof pending?.text === 'string' && typeof pending.requestId === 'string') {
        // 重载可能发生在服务端提交之后、浏览器收到回执之前。
        attempts.set(id, { text: pending.text, requestId: pending.requestId, state: 'uncertain' });
      }
    }
  } catch { /* 会话存储不可用时，本页仍保留输入。 */ }
}

function saveComposer(): void {
  try {
    if (!available() || (!drafts.size && !attempts.size)) {
      sessionStorage.removeItem(COMPOSER_KEY);
      return;
    }
    sessionStorage.setItem(COMPOSER_KEY, JSON.stringify({
      cooId: seat.value?.cooId,
      drafts: [...drafts],
      attempts: [...attempts],
    }));
  } catch { /* 会话存储不可用时，本页仍保留输入。 */ }
}

function readPos(): { left: number; top: number } | null {
  try {
    const raw = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (raw && typeof raw.left === 'number' && typeof raw.top === 'number') return raw;
  } catch { /* Optional position preference. */ }
  return null;
}

export function savePos(left: number, top: number): void {
  pos.value = { left, top };
  try { localStorage.setItem(POS_KEY, JSON.stringify({ left, top })); } catch { /* 本次仍可拖动。 */ }
}

const post = <T>(path: string, body: object) => api<T>(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const reason = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback;

export function loadThreads(more = false): Promise<void> {
  if (!available() || (more && !nextThreadPage.value)) return Promise.resolve();
  if (listTask) {
    if (!more) listAgain = true;
    return listTask;
  }
  const version = listVersion;
  const current = epoch;
  const params = new URLSearchParams();
  if (archived.value) params.set('archived', '1');
  const cursor = more ? nextThreadPage.value : null;
  const size = more ? THREAD_PAGE_SIZE : threadListSize;
  listLoading.value = true;
  listError.value = '';
  const task = (async () => {
    try {
      const received = new Map<string, DmThread>();
      let next = cursor;
      let remaining = size;
      let data: ThreadPage;
      do {
        const limit = Math.min(100, remaining);
        params.set('limit', String(limit));
        if (next) params.set('before', next);
        data = await api<ThreadPage>('/v1/dm/threads?' + params);
        if (current !== epoch || version !== listVersion) return;
        for (const thread of data.threads ?? []) received.set(thread.peer, thread);
        next = data.next ?? null;
        remaining -= limit;
      } while (next && remaining > 0);
      threads.value = [
        ...(more ? threads.value.filter(thread => !received.has(thread.peer)) : []),
        ...received.values(),
      ];
      if (more) threadListSize += THREAD_PAGE_SIZE;
      nextThreadPage.value = next;
      unread.value = data.unread || 0;
      if (typeof data.mailUnread === 'number') setMailUnread(data.mailUnread);
    } catch (cause) {
      if (current === epoch && version === listVersion) listError.value = reason(cause, '暂时取不到会话列表');
    }
  })();
  listTask = task;
  void task.finally(() => {
    if (listTask !== task) return;
    listTask = undefined;
    listLoading.value = false;
    if (listAgain) {
      listAgain = false;
      void loadThreads();
    }
  });
  return task;
}

export function showArchived(next: boolean): void {
  if (next === archived.value) return;
  archived.value = next;
  selectionVersion += 1;
  listVersion += 1;
  threadListSize = THREAD_PAGE_SIZE;
  threads.value = [];
  nextThreadPage.value = null;
  void loadThreads();
}

export function setQuery(value: string): void {
  selectionVersion += 1;
  const version = ++searchVersion;
  query.value = value;
  people.value = [];
  searchError.value = '';
  window.clearTimeout(searchTimer);
  const text = value.trim();
  searching.value = !!text;
  if (!text) return;
  searchTimer = window.setTimeout(async () => {
    try {
      const result = await api<{ people: DmPerson[] }>('/v1/people?q=' + encodeURIComponent(text));
      if (version === searchVersion) people.value = result.people || [];
    } catch (cause) {
      if (version === searchVersion) searchError.value = reason(cause, '搜索失败，请重试');
    } finally {
      if (version === searchVersion) searching.value = false;
    }
  }, 250);
}

function mergeMessages(page: DmMessage[]): void {
  const merged = new Map(messages.value.map(message => [message.seq, message]));
  for (const message of page) {
    const current = merged.get(message.seq);
    merged.set(message.seq, current?.unread === false ? { ...message, unread: false } : message);
  }
  messages.value = [...merged.values()].sort((first, second) => first.seq - second.seq);
}

export function loadMessages(direction: 'latest' | 'newer' | 'earlier' = 'latest'): Promise<void> {
  const target = peer.value;
  if (!target) return Promise.resolve();
  if (direction === 'earlier') return loadEarlier(target);
  if (messageTask) {
    if (direction === 'newer') messageAgain = true;
    return messageTask;
  }
  const current = epoch;
  const valid = () => current === epoch && peer.value === target;
  const params = new URLSearchParams({ peer: target.cooId, limit: String(PAGE_SIZE) });
  if (direction === 'newer' && latestLoaded) params.set('after', String(latestLoaded));
  loading.value = !loaded;
  const task = (async () => {
    try {
      do {
        const page = await api<MessagePage>('/v1/dm?' + params);
        if (!valid()) return;
        if (page.peer) Object.assign(target, page.peer);
        mergeMessages(page.messages ?? []);
        const last = page.messages?.at(-1)?.seq ?? 0;
        latestLoaded = Math.max(latestLoaded, last);
        if (!params.has('after') && oldestLoaded === undefined) {
          // 本地发送回执可以显示在这一页之前，历史游标只跟服务端分页走。
          oldestLoaded = page.messages?.[0]?.seq;
          hasEarlier.value = page.hasMore;
        }
        loaded = true;
        error.value = '';
        if (!params.has('after') || !page.hasMore || !last) break;
        params.set('after', String(last));
      } while (valid() && open.value && !document.hidden);
    } catch (cause) {
      if (valid()) error.value = reason(cause, '暂时取不到聊天');
    }
  })();
  messageTask = task;
  void task.finally(() => {
    if (messageTask !== task) return;
    messageTask = undefined;
    loading.value = false;
    if (messageAgain) {
      messageAgain = false;
      if (open.value && !document.hidden) void loadMessages('newer');
    }
  });
  return task;
}

function loadEarlier(target: DmPerson): Promise<void> {
  if (earlierTask) return earlierTask;
  if (oldestLoaded === undefined || !hasEarlier.value) return Promise.resolve();
  const params = new URLSearchParams({ peer: target.cooId, limit: String(PAGE_SIZE), before: String(oldestLoaded) });
  earlierLoading.value = true;
  earlierError.value = '';
  const task = (async () => {
    try {
      const page = await api<MessagePage>('/v1/dm?' + params);
      if (peer.value !== target) return;
      mergeMessages(page.messages ?? []);
      oldestLoaded = page.messages?.[0]?.seq ?? oldestLoaded;
      hasEarlier.value = page.hasMore;
    } catch (cause) {
      if (peer.value === target) earlierError.value = reason(cause, '暂时取不到更早的聊天');
    }
  })();
  earlierTask = task;
  void task.finally(() => {
    if (earlierTask !== task) return;
    earlierTask = undefined;
    earlierLoading.value = false;
  });
  return task;
}

function clearThread(): void {
  peer.value = null;
  messages.value = [];
  error.value = '';
  sendError.value = '';
  sent.value = false;
  loading.value = false;
  earlierLoading.value = false;
  earlierError.value = '';
  hasEarlier.value = false;
  latestLoaded = 0;
  oldestLoaded = undefined;
  loaded = false;
  messageTask = undefined;
  messageAgain = false;
  earlierTask = undefined;
}

export function openThread(cooId: string, name = '', handle = '', kind?: string): Promise<void> {
  selectionVersion += 1;
  clearThread();
  peer.value = { cooId, name, handle, kind };
  return loadMessages();
}

export async function choosePerson(person: DmPerson): Promise<boolean> {
  const current = epoch;
  const selection = ++selectionVersion;
  try {
    await post('/v1/dm/conversation', { peer: person.cooId, archived: false });
    if (current !== epoch) return false;
    if (selection !== selectionVersion) {
      listVersion += 1;
      void loadThreads();
      return false;
    }
    setQuery('');
    if (archived.value) showArchived(false);
    else { listVersion += 1; void loadThreads(); }
    void openThread(person.cooId, person.name, person.handle, person.kind);
    return true;
  } catch (cause) {
    if (current === epoch && selection === selectionVersion) searchError.value = reason(cause, '暂时无法添加会话');
    return false;
  }
}

export async function setConversation(thread: DmThread, remove: boolean): Promise<void> {
  const current = epoch;
  listError.value = '';
  try {
    await post('/v1/dm/conversation', { peer: thread.peer, archived: remove });
    if (epoch !== current) return;
    listVersion += 1;
    threads.value = threads.value.filter(item => item.peer !== thread.peer);
    archiveNotice.value = remove ? thread : null;
    if (remove && peer.value?.cooId === thread.peer) clearThread();
    void loadThreads();
  } catch (cause) {
    if (epoch === current) listError.value = reason(cause, '暂时无法更新会话');
  }
}

export function acknowledge(visible: number[]): Promise<void> {
  const target = peer.value;
  if (!target || !visible.length || !open.value || document.hidden) return Promise.resolve();
  let seqs = readQueue.get(target.cooId);
  if (!seqs) {
    seqs = new Set();
    readQueue.set(target.cooId, seqs);
  }
  for (const seq of visible) {
    if (readTask && !seqs.has(seq)) readAgain = true;
    seqs.add(seq);
  }
  return readTask ?? drainReads();
}

function drainReads(): Promise<void> {
  const current = epoch;
  const task = (async () => {
    let updateList = false;
    for (const [cooId, seqs] of readQueue) {
      while (current === epoch && seqs.size) {
        const batch = [...seqs].slice(0, 100);
        try {
          const data = await post<{ unread?: number; mailUnread?: number }>('/v1/dm/read', {
            peer: cooId, seqs: batch,
          });
          if (current !== epoch) return;
          if (peer.value?.cooId === cooId) {
            const read = new Set(batch);
            messages.value = messages.value.map(message => read.has(message.seq) ? { ...message, unread: false } : message);
          }
          if (typeof data.unread === 'number') unread.value = data.unread;
          if (typeof data.mailUnread === 'number') setMailUnread(data.mailUnread);
          listVersion += 1;
          updateList = true;
        } catch { break; } // 已看过的编号留到下一轮补拉重试。
        for (const seq of batch) seqs.delete(seq);
      }
      if (current !== epoch) return;
      if (!seqs.size) readQueue.delete(cooId);
    }
    if (updateList) void loadThreads();
  })();
  readTask = task;
  void task.finally(() => {
    if (readTask !== task) return;
    readTask = undefined;
    if (readAgain) {
      readAgain = false;
      if (readQueue.size) void drainReads();
    }
  });
  return task;
}

export async function submit(retry = false): Promise<void> {
  const target = peer.value;
  if (!target) return;
  const id = target.cooId;
  const current = epoch;
  const previous = attempts.get(id);
  const text = drafts.get(id)?.trim() ?? '';
  if (previous?.state === 'sending' || (retry ? !previous : !!previous || !text)) return;
  const payload = previous ?? { text, requestId: newRequestId() };
  attempts.set(id, { ...payload, state: 'sending' });
  saveComposer();
  sendError.value = '';
  sent.value = false;
  try {
    const data = await post<{ message: DmMessage }>('/v1/dm', { to: id, text: payload.text, requestId: payload.requestId });
    if (current !== epoch) return;
    attempts.delete(id);
    if (drafts.get(id)?.trim() === payload.text) drafts.delete(id);
    if (peer.value === target) {
      mergeMessages([data.message]);
      sent.value = true;
    }
    void loadThreads();
  } catch (cause) {
    if (current !== epoch) return;
    if (cause instanceof ApiError && cause.status < 500 && cause.status !== 408 && !previous) {
      attempts.delete(id);
      if (peer.value === target) sendError.value = reason(cause, '没发出去');
    } else {
      attempts.set(id, { ...payload, state: 'uncertain' });
      if (peer.value === target && cause instanceof ApiError && cause.status < 500) sendError.value = cause.message;
    }
  } finally {
    if (current === epoch) saveComposer();
  }
}

export function abandonAttempt(): void {
  const id = peer.value?.cooId;
  if (!id) return;
  const pending = attempts.get(id);
  if (pending?.state !== 'uncertain') return;
  attempts.delete(id);
  if (drafts.get(id)?.trim() === pending.text) drafts.delete(id);
  saveComposer();
  sendError.value = '';
}

function refreshDm(): void {
  if (!available() || document.hidden) return;
  void loadThreads();
  if (!open.value) return;
  if (readQueue.size && !readTask) void drainReads();
  if (peer.value) void loadMessages('newer');
}

export function openWindow(): void {
  open.value = true;
  refreshDm();
  // 信箱先提交，实时提醒可能漏掉一条，即使事件流还连着。窗口开着时低频查漏。
  reconcileTimer ??= window.setInterval(() => {
    if (open.value && refreshTimer === undefined) refreshDm();
  }, RECONCILE_MS);
}

export function close(): void {
  open.value = false;
  if (reconcileTimer !== undefined) {
    window.clearInterval(reconcileTimer);
    reconcileTimer = undefined;
  }
  setQuery('');
}

export function toggle(): void {
  if (open.value) close();
  else openWindow();
}

/** 实时私信、重连与回前台使用同一个合并刷新入口。 */
export function noteWhisper(): void {
  if (!available() || document.hidden || refreshTimer !== undefined) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined;
    refreshDm();
  }, 300);
}

restoreComposer();
watch(() => seat.value?.cooId, () => {
  epoch += 1;
  window.clearTimeout(refreshTimer);
  refreshTimer = undefined;
  listTask = undefined;
  listAgain = false;
  threadListSize = THREAD_PAGE_SIZE;
  readQueue.clear();
  readTask = undefined;
  readAgain = false;
  close();
  archived.value = false;
  nextThreadPage.value = null;
  listLoading.value = false;
  listError.value = '';
  archiveNotice.value = null;
  threads.value = [];
  unread.value = 0;
  drafts.clear();
  attempts.clear();
  saveComposer();
  clearThread();
}, { flush: 'sync' });
