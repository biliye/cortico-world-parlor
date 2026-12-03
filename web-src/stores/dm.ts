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

type SendAttempt = { text: string; requestId: string; state: 'sending' | 'uncertain' };
const POS_KEY = 'parlor-dm-pos-v1';
const PAGE_SIZE = 60;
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
export const error = ref('');
export const sendError = ref('');
export const sent = ref(false);
export const pos = ref<{ left: number; top: number } | null>(readPos());
export const archiveNotice = ref<DmThread | null>(null);
const drafts = reactive(new Map<string, string>());
const attempts = reactive(new Map<string, SendAttempt>());
export const draft = computed({
  get: () => (peer.value ? drafts.get(peer.value.cooId) : undefined) ?? '',
  set: text => { if (peer.value) drafts.set(peer.value.cooId, text); sent.value = false; },
});
export const attempt = computed(() => peer.value ? attempts.get(peer.value.cooId) : undefined);

let searchTimer: number | undefined;
let refreshTimer: number | undefined;
let reconcileTimer: number | undefined;
let epoch = 0;
let listVersion = 0;
let listTask: Promise<void> | undefined;
let listAgain = false;
let messageTask: Promise<void> | undefined;
let messageAgain = false;
let latestLoaded = 0;
let loaded = false;
const readQueue = new Map<string, Set<number>>();
let readTask: Promise<void> | undefined;

function available(): boolean {
  return !!seat.value && !seat.value.guest;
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
  const params = new URLSearchParams({ limit: '50' });
  if (archived.value) params.set('archived', '1');
  if (more && nextThreadPage.value) params.set('before', nextThreadPage.value);
  listLoading.value = true;
  listError.value = '';
  const task = (async () => {
    try {
      const data = await api<{ threads: DmThread[]; unread: number; mailUnread?: number; next?: string }>('/v1/dm/threads?' + params);
      if (current !== epoch || version !== listVersion) return;
      const page = data.threads ?? [];
      const received = new Set(page.map(thread => thread.peer));
      threads.value = more ? [...threads.value.filter(thread => !received.has(thread.peer)), ...page] : page;
      nextThreadPage.value = data.next ?? null;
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
  listVersion += 1;
  threads.value = [];
  nextThreadPage.value = null;
  void loadThreads();
}

export function setQuery(value: string): void {
  query.value = value;
  people.value = [];
  searchError.value = '';
  window.clearTimeout(searchTimer);
  const text = value.trim();
  searching.value = !!text;
  if (!text) return;
  const current = epoch;
  searchTimer = window.setTimeout(async () => {
    try {
      const result = await api<{ people: DmPerson[] }>('/v1/people?q=' + encodeURIComponent(text));
      if (current === epoch && query.value === value) people.value = result.people || [];
    } catch (cause) {
      if (current === epoch && query.value === value) searchError.value = reason(cause, '搜索失败，请重试');
    } finally {
      if (current === epoch && query.value === value) searching.value = false;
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
  if (messageTask) {
    if (direction === 'newer') messageAgain = true;
    return messageTask;
  }
  if (direction === 'earlier' && !hasEarlier.value) return Promise.resolve();
  const current = epoch;
  const valid = () => current === epoch && peer.value === target;
  const params = new URLSearchParams({ peer: target.cooId, limit: String(PAGE_SIZE) });
  if (direction === 'earlier' && messages.value.length) params.set('before', String(messages.value[0].seq));
  if (direction === 'newer' && latestLoaded) params.set('after', String(latestLoaded));
  loading.value = !loaded && direction !== 'earlier';
  earlierLoading.value = direction === 'earlier';
  const task = (async () => {
    try {
      do {
        const page = await api<MessagePage>('/v1/dm?' + params);
        if (!valid()) return;
        if (page.peer) Object.assign(target, page.peer);
        mergeMessages(page.messages ?? []);
        const last = page.messages?.at(-1)?.seq ?? 0;
        if (!params.has('before')) latestLoaded = Math.max(latestLoaded, last);
        if (!params.has('after')) hasEarlier.value = page.hasMore;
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
    earlierLoading.value = false;
    if (messageAgain) {
      messageAgain = false;
      if (open.value && !document.hidden) void loadMessages('newer');
    }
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
  hasEarlier.value = false;
  latestLoaded = 0;
  loaded = false;
  messageTask = undefined;
  messageAgain = false;
}

export function openThread(cooId: string, name = '', handle = '', kind?: string): Promise<void> {
  clearThread();
  peer.value = { cooId, name, handle, kind };
  return loadMessages();
}

export async function choosePerson(person: DmPerson): Promise<boolean> {
  const current = epoch;
  try {
    await post('/v1/dm/conversation', { peer: person.cooId, archived: false });
    if (current !== epoch) return false;
    setQuery('');
    if (archived.value) showArchived(false);
    else { listVersion += 1; void loadThreads(); }
    await openThread(person.cooId, person.name, person.handle, person.kind);
    return current === epoch;
  } catch (cause) {
    if (current === epoch) searchError.value = reason(cause, '暂时无法添加会话');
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
  for (const seq of visible) seqs.add(seq);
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
        } catch { /* 保留未读，下次显示或恢复连接时重试。 */ }
        for (const seq of batch) seqs.delete(seq);
      }
      if (current !== epoch) return;
      readQueue.delete(cooId);
    }
    if (updateList) void loadThreads();
  })();
  readTask = task;
  void task.finally(() => {
    if (readTask !== task) return;
    readTask = undefined;
    if (readQueue.size) void drainReads();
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
  }
}

export function abandonAttempt(): void {
  const id = peer.value?.cooId;
  if (!id) return;
  const pending = attempts.get(id);
  if (pending?.state !== 'uncertain') return;
  attempts.delete(id);
  if (drafts.get(id)?.trim() === pending.text) drafts.delete(id);
  sendError.value = '';
}

function refreshDm(): void {
  if (!available() || document.hidden) return;
  void loadThreads();
  if (open.value && peer.value) void loadMessages('newer');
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

watch(() => seat.value?.cooId, () => {
  epoch += 1;
  window.clearTimeout(refreshTimer);
  refreshTimer = undefined;
  listTask = undefined;
  listAgain = false;
  readQueue.clear();
  readTask = undefined;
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
  clearThread();
}, { flush: 'sync' });
