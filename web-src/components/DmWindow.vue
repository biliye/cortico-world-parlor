<script setup lang="ts">
/** 私聊浮窗：会话列表 + 找人 + 当前对话。桌面可拖，手机全屏；Esc 或点窗外关闭。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { clockText, readable } from '../lib/text.ts';
import {
  abandonAttempt, acknowledge, archived, archiveNotice, attempt, choosePerson, close, draft, earlierError, earlierLoading,
  error, hasEarlier, listError, listLoading, loadMessages, loadThreads, loading, messages, nextThreadPage,
  open, openThread, peer, people, pos, query, savePos, searchError, searching, sendError, sent,
  setConversation, setQuery, showArchived, submit, threads,
  type DmPerson, type DmThread,
} from '../stores/dm.ts';

const win = ref<HTMLElement | null>(null);
const msgs = ref<HTMLElement | null>(null);
const search = ref<HTMLInputElement | null>(null);
const choice = ref(-1);
const selecting = ref(false);
const updating = ref(false);
const conversationVisible = ref(false);
const usingTouch = ref(false);
let touchedRowAction: Element | null = null;
const showMatches = computed(() => open.value && !!query.value.trim());
const dragging = ref<{ dx: number; dy: number } | null>(null);
const live = ref<{ left: number; top: number } | null>(null);
const viewport = ref<{ height: number; top: number } | null>(null);

function fitViewport(): void {
  const area = window.visualViewport;
  viewport.value = area ? { height: area.height, top: area.offsetTop } : null;
}

const winStyle = computed(() => {
  const spot = live.value || pos.value;
  return {
    ...(spot ? { left: spot.left + 'px', top: spot.top + 'px', right: 'auto' } : {}),
    ...(viewport.value ? { '--dm-viewport-top': viewport.value.top + 'px', '--dm-viewport-height': viewport.value.height + 'px' } : {}),
  };
});

const peerHandle = computed(() => {
  const target = peer.value;
  if (!target) return '';
  return target.handle || threads.value.find((thread) => thread.peer === target.cooId)?.handle || '';
});

const peerOnline = computed(() => {
  const target = peer.value;
  return !!target && !!threads.value.find((thread) => thread.peer === target.cooId)?.online;
});

function onSearch(event: Event): void {
  setQuery((event.target as HTMLInputElement).value);
}

function startDrag(event: PointerEvent): void {
  if ((event.target as HTMLElement).closest('.dm-close')) return;
  if (window.matchMedia('(max-width: 820px)').matches || !win.value) return;
  const rect = win.value.getBoundingClientRect();
  dragging.value = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
  try {
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  } catch {
    /* 合成事件没有真实指针 */
  }
}

function moveDrag(event: PointerEvent): void {
  if (!dragging.value || !win.value) return;
  const width = win.value.offsetWidth;
  const height = win.value.offsetHeight;
  const left = Math.min(Math.max(0, event.clientX - dragging.value.dx), Math.max(0, window.innerWidth - width));
  const top = Math.min(Math.max(0, event.clientY - dragging.value.dy), Math.max(0, window.innerHeight - height));
  live.value = { left, top };
}

function endDrag(): void {
  if (!dragging.value) return;
  dragging.value = null;
  if (live.value) savePos(live.value.left, live.value.top);
}

async function selectPerson(person: DmPerson): Promise<void> {
  if (selecting.value) return;
  selecting.value = true;
  try {
    const opening = choosePerson(person);
    if (await opening) conversationVisible.value = true;
  } finally {
    selecting.value = false;
  }
}

function selectThread(thread: DmThread): void {
  conversationVisible.value = true;
  void openThread(thread.peer, thread.name, thread.handle, thread.kind);
}

async function changeArchive(thread: DmThread, remove: boolean): Promise<void> {
  if (updating.value) return;
  updating.value = true;
  try { await setConversation(thread, remove); }
  finally { updating.value = false; }
}

function onRowAction(event: MouseEvent, thread: DmThread): void {
  // 触摸按下时还看不见的按钮，不能在同一次点击里移出会话。
  if (event.detail > 0 && usingTouch.value && event.currentTarget !== touchedRowAction) return;
  void changeArchive(thread, !archived.value);
}

function searchKey(event: KeyboardEvent): void {
  if (!showMatches.value || event.isComposing) return;
  if (event.key === 'Escape') {
    setQuery('');
    event.stopPropagation();
  } else if (people.value.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    choice.value = choice.value < 0 && step < 0 ? people.value.length - 1
      : (choice.value + step + people.value.length) % people.value.length;
    document.getElementById('dm-choice-' + choice.value)?.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter' && people.value[choice.value]) {
    event.preventDefault();
    void selectPerson(people.value[choice.value]);
  }
}

function onKey(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.shiftKey) return;
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void submit();
}

function onPointerDown(event: PointerEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  usingTouch.value = event.pointerType === 'touch';
  touchedRowAction = usingTouch.value ? target.closest('.dm-row-action') : null;
  outside(target);
}

function outside(target: Element): void {
  if (!open.value || !win.value) return;
  if (win.value.contains(target) || target.closest('.dm-toggle, [data-open-dm]')) return;
  close();
}

function onPointerMove(event: PointerEvent): void {
  if (event.pointerType === 'mouse') usingTouch.value = false;
}

function onEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape' && open.value && !event.defaultPrevented) close();
}

function markVisible(): void {
  const node = msgs.value;
  if (!node || !node.clientHeight || document.hidden || !open.value) return;
  const bounds = node.getBoundingClientRect();
  const visible = [...node.querySelectorAll<HTMLElement>('[data-unread-seq]')].flatMap(item => {
    const rect = item.getBoundingClientRect();
    const visibleHeight = Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top);
    return visibleHeight >= Math.min(rect.height, bounds.height) / 2 ? [Number(item.dataset.unreadSeq)] : [];
  });
  void acknowledge(visible);
}

async function earlier(): Promise<void> {
  const node = msgs.value;
  const anchor = node?.querySelector('.dm-msg');
  const top = node && anchor ? anchor.getBoundingClientRect().top - node.getBoundingClientRect().top : 0;
  await loadMessages('earlier');
  await nextTick();
  if (node && node === msgs.value && anchor && node.contains(anchor) && !earlierError.value) {
    node.scrollTop += anchor.getBoundingClientRect().top - node.getBoundingClientRect().top - top;
  }
  markVisible();
}

function scrollToLatest(): void {
  const node = msgs.value;
  if (node) node.scrollTop = node.scrollHeight;
  markVisible();
}

// 打开浮窗或会话取完消息时，等 DOM 渲染后再定位。
watch([msgs, loading], ([node, pending]) => {
  if (node && !pending) scrollToLatest();
}, { flush: 'post' });

watch(() => messages.value.at(-1)?.seq, () => {
  const node = msgs.value;
  if (node && node.scrollHeight - node.scrollTop - node.clientHeight < 80) void nextTick(scrollToLatest);
  else void nextTick(markVisible);
});
watch(query, () => { choice.value = -1; });
watch(peer, target => { conversationVisible.value = !!target; });
watch([open, conversationVisible], () => { void nextTick(markVisible); }, { flush: 'post' });
onMounted(() => {
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onEscape);
  document.addEventListener('visibilitychange', markVisible);
  window.visualViewport?.addEventListener('resize', fitViewport);
  window.visualViewport?.addEventListener('scroll', fitViewport);
  fitViewport();
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onPointerDown, true);
  document.removeEventListener('keydown', onEscape);
  document.removeEventListener('visibilitychange', markVisible);
  window.visualViewport?.removeEventListener('resize', fitViewport);
  window.visualViewport?.removeEventListener('scroll', fitViewport);
});
</script>

<template>
  <aside
    v-if="open"
    ref="win"
    class="dm"
    :class="{ 'dm-in-conversation': conversationVisible && peer, 'dm-touch-input': usingTouch }"
    role="dialog"
    aria-label="私聊"
    :style="winStyle"
    @pointermove="onPointerMove"
  >
    <header class="dm-head" @pointerdown="startDrag" @pointermove="moveDrag" @pointerup="endDrag">
      <button v-if="peer" class="btn ghost small dm-back" type="button" @click="conversationVisible = false; nextTick(() => search?.focus())"><span class="dm-back-arrow" aria-hidden="true">‹</span>返回会话</button>
      <span class="dm-title">私聊</span>
      <button class="dm-close" type="button" aria-label="关闭私聊" @click="close">×</button>
    </header>
    <div class="dm-body">
      <div class="dm-list">
        <div class="dm-search-box">
          <input ref="search" class="dm-search" :value="query" placeholder="搜昵称或 #短号"
            aria-label="搜索用户" role="combobox" aria-autocomplete="list"
            :aria-expanded="showMatches" aria-controls="dm-matches"
            :aria-activedescendant="choice >= 0 ? 'dm-choice-' + choice : undefined"
            @input="onSearch" @keydown="searchKey">
          <div v-if="showMatches" class="dm-matches">
            <p v-if="searching" class="chat-empty" role="status">正在搜索…</p>
            <p v-else-if="searchError" class="chat-empty bad" role="alert">{{ searchError }}</p>
            <p v-else-if="!people.length" class="chat-empty">未找到。试试昵称片段或 #短号。</p>
            <div id="dm-matches" role="listbox" aria-label="搜索结果">
              <button v-for="(person, index) in people" :id="'dm-choice-' + index" :key="person.cooId"
                class="dm-thread dm-choice" :class="{ 'is-active': choice === index }" type="button"
                role="option" :aria-selected="choice === index" :disabled="selecting" @click="selectPerson(person)">
                <span class="dm-who">
                  <span class="dm-name">{{ person.name || '某人' }}</span>
                  <span v-if="person.handle" class="dm-handle">#{{ person.handle }}</span>
                  <span v-if="person.online" class="dm-online">在线</span>
                </span>
              </button>
            </div>
          </div>
        </div>
        <div class="dm-list-nav">
          <button class="btn ghost small" type="button" :aria-pressed="!archived" @click="showArchived(false)">私聊列表</button>
          <button class="btn ghost small" type="button" :aria-pressed="archived" @click="showArchived(true)">已归档</button>
        </div>
        <div class="dm-threads" :class="{ 'is-archived': archived }">
          <p v-if="listError" class="chat-empty bad" role="alert">{{ listError }}
            <button class="btn ghost small" type="button" @click="loadThreads()">重试</button>
          </p>
          <p v-else-if="listLoading && !threads.length" class="chat-empty" role="status">正在取会话…</p>
          <p v-else-if="!threads.length" class="chat-empty">{{ archived ? '没有已归档的会话。' : '搜一个人开始私聊。' }}</p>
          <div v-for="thread in threads" :key="thread.peer" class="dm-thread-row">
            <button class="dm-thread" :class="{ 'is-active': peer?.cooId === thread.peer }"
              type="button" @click="selectThread(thread)">
              <span class="dm-who">
                <span class="dm-name">{{ thread.name || '某人' }}</span>
                <span v-if="thread.online" class="dm-online">在线</span>
                <span v-if="thread.unread" class="badge">{{ thread.unread }}</span>
              </span>
              <span class="dm-last">{{ thread.pinned ? '我的 Coo · ' : '' }}{{ thread.lastText ? (thread.lastFromMe ? '我：' : '') + readable(thread.lastText) : '还没有消息' }}</span>
              <time v-if="thread.lastTs" class="dm-time">{{ clockText(thread.lastTs) }}</time>
            </button>
            <button class="btn ghost dm-row-action" type="button" :disabled="updating"
              :aria-label="(archived ? '恢复 ' : '移出列表 ') + (thread.name || '会话')"
              :title="archived ? '恢复会话' : '移出列表'" @click="onRowAction($event, thread)">
              {{ archived ? '恢复' : '移出' }}
            </button>
          </div>
          <button v-if="nextThreadPage" class="btn ghost small" type="button" :disabled="listLoading" @click="loadThreads(true)">更多会话</button>
        </div>
        <div v-if="archiveNotice" class="dm-undo" role="status">
          已移出列表 <button type="button" class="btn ghost small" :disabled="updating"
            @click="changeArchive(archiveNotice, false)">撤销</button>
        </div>
      </div>
      <div class="dm-pane">
        <div class="dm-peer">
          <template v-if="peer">
            <strong>{{ peer.name || '某人' }}</strong>
            <span v-if="peerHandle" class="dm-handle">#{{ peerHandle }}</span>
            <span v-if="peerOnline" class="dm-online">在线</span>
          </template>
          <template v-else>选一个人说话</template>
        </div>
        <div ref="msgs" class="dm-msgs" @scroll.passive="markVisible">
          <button v-if="hasEarlier" class="btn ghost small dm-earlier" type="button" :disabled="earlierLoading" @click="earlier">
            {{ earlierLoading ? '正在加载…' : earlierError ? '重试加载更早消息' : '加载更早消息' }}
          </button>
          <p v-if="earlierError" class="chat-empty bad" role="alert">{{ earlierError }}</p>
          <p v-if="loading" class="chat-empty">正在取聊天…</p>
          <p v-else-if="error" class="chat-empty bad" role="alert">{{ error }}
            <button class="btn ghost small" type="button" @click="loadMessages('newer')">重试</button>
          </p>
          <p v-else-if="!peer" class="chat-empty">选左边一个人，或者上面搜个名字。</p>
          <p v-else-if="!messages.length" class="chat-empty">还没有消息。</p>
          <article v-for="message in messages" :key="message.seq" class="dm-msg" :class="{ 'is-me': message.fromMe }"
            :data-unread-seq="!message.fromMe && message.unread ? message.seq : undefined">
            <p class="dm-text">{{ readable(message.text) }}</p>
            <time class="dm-time">{{ clockText(message.ts) }}</time>
          </article>
        </div>
        <p v-if="peer?.kind === 'pet'" class="dm-visibility">对方绑定的家长可以查看这段对话。</p>
        <div v-if="sendError || attempt || sent" class="dm-send-status" role="status">
          <span v-if="attempt?.state === 'sending'">发送中…</span>
          <template v-else-if="attempt?.state === 'uncertain'">
            <span>上条消息可能已送达</span>
            <button class="btn ghost small" type="button" @click="submit(true)">重试</button>
            <button class="btn ghost small" type="button" @click="abandonAttempt">放弃重试</button>
          </template>
          <span v-else-if="sent">已送达</span>
          <span v-if="sendError" class="bad">{{ sendError }}</span>
        </div>
        <form class="dm-send" @submit.prevent="submit()">
          <textarea
            v-model="draft"
            maxlength="2000"
            class="dm-input"
            rows="1"
            placeholder="说点什么…（Enter 发送，Shift+Enter 换行）"
            :disabled="!peer"
            @keydown="onKey"
          />
          <button class="btn primary small" type="submit" :disabled="!peer || !draft.trim() || !!attempt">发送</button>
        </form>
      </div>
    </div>
  </aside>
</template>
