<script setup lang="ts">
/**
 * 根组件：没有席位显示加入页；有席位按「大厅 / 客厅 / 牌桌」三层渲染。
 * 由 vue-loader 载入；网页只剩这一套客户端（旧 play.js 已在 0.40.0 下线）。
 */
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { noteWhisper } from './stores/dm.ts';
import AppShell from './components/AppShell.vue';
import RoomTransition from './components/RoomTransition.vue';
import { startAnnouncementWatch } from './stores/announcements.ts';
import { boot, snapshot, syncRouteRoom, syncLocation, connect, connection, scheduleRefresh, roomTransition, finishRoomTransition, onSeatStorage } from './stores/parlor.ts';
import { fetchHealth, IdentityExpiredError } from './api/client.ts';
import type { WebSeatEntry } from './api/web-player.ts';
import { entryNotice, seat } from './stores/session.ts';
import { divinationAvailable, readView, view, wantHall } from './stores/view.ts';
import JoinView from './views/JoinView.vue';
import LobbyView from './views/LobbyView.vue';
import RoomView from './views/RoomView.vue';
import { ACTIVITY_HALL_CAPABILITY } from '../src/protocol/activity-survey-protocol.ts';
import { DIVINATION_CAPABILITY, DIVINATION_ROOM } from '../src/protocol/divination-protocol.ts';
import { deferredView } from './lib/deferred-view.ts';
import { parseGuestInvite, wantsWebEntry } from './lib/entry.ts';

const TableView = deferredView(() => import('./views/TableView.vue'));
const StoryView = deferredView(() => import('./views/StoryView.vue'));
const DivinationView = deferredView(() => import('./views/DivinationView.vue'));
const ActivityHallView = deferredView(() => import('./views/ActivityHallView.vue'));
const DivinationNotice = defineAsyncComponent(() => import('./components/DivinationNotice.vue'));

const ready = ref(false);
const inviteCode = ref('');

function readInvite(): boolean {
  const code = parseGuestInvite(location.search, location.hash);
  if (!code) return false;
  inviteCode.value = code;
  history.replaceState(history.state, '', location.pathname + location.search);
  return true;
}

readInvite();
const entryPage = ref(wantsWebEntry(location.search, location.hash));
const failed = ref('');
const activityAvailable = ref(false);
/** 票据本身失效时不给「再试一次」——那只会重复同一句，得回上一页重新授权。 */
const retryable = ref(false);
const storyJoining = () => new URLSearchParams(location.search).get('join') === '1';
const activityFromParent = () => new URLSearchParams(location.search).get('from') === 'parent';
const standaloneActivity = () => view.value === 'activity' && activityFromParent();
const storyAvailability = ref<'checking' | 'available' | 'unsupported' | 'unreachable'>('checking');
const entering = ref(false);
const destination = computed(() => roomTransition.value?.name ||
  ((new URLSearchParams(location.search).get('room') || seat.value?.room) === 'hall' ? '大厅' : '客厅'));

async function checkStoryAvailability(): Promise<void> {
  storyAvailability.value = 'checking';
  const health = await fetchHealth();
  if (!health) {
    storyAvailability.value = 'unreachable';
    return;
  }
  storyAvailability.value = health.capabilities?.includes('storyteller-v1') ? 'available' : 'unsupported';
  divinationAvailable.value = !!health.capabilities?.includes(DIVINATION_CAPABILITY);
  activityAvailable.value = !!health.capabilities?.includes(ACTIVITY_HALL_CAPABILITY);
  if (divinationAvailable.value && seat.value?.room === DIVINATION_ROOM) readView();
}

async function retry(): Promise<void> {
  if (!roomTransition.value) return enter();
  if (await finishRoomTransition()) {
    ready.value = true;
    readView();
    startAnnouncementWatch();
  }
}

async function enter(webEntry?: WebSeatEntry): Promise<void> {
  if (entering.value) return;
  entryPage.value = !webEntry && wantsWebEntry(location.search, location.hash);
  if (entryPage.value || standaloneActivity()) return;
  inviteCode.value = '';
  entering.value = true;
  failed.value = '';
  retryable.value = false;
  try {
    ready.value = await boot(webEntry);
    if (ready.value) {
      readView();
      startAnnouncementWatch();
    }
  } catch (error) {
    failed.value = (error as Error).message || String(error);
    retryable.value = !(error instanceof IdentityExpiredError);
    ready.value = false;
  } finally {
    entering.value = false;
  }
}

/** 页面开着时又粘贴了入场链接，重新走对应入口。 */
function onHashChange(): void {
  if (readInvite()) {
    entryPage.value = true;
    return;
  }
  if (location.hash.includes('identity') || location.hash.includes('key')) void enter();
}

/** 前进/后退改了 ?room= 或 ?view=：视图先跟上；客厅不一样就整页换过去。 */
function onPopState(): void {
  readView();
  if (!standaloneActivity()) void syncRouteRoom();
}

function restoreForeground(): void {
  if (!entering.value && document.visibilityState !== 'hidden' && seat.value && !standaloneActivity()) {
    noteWhisper();
    void syncLocation().then(() => {
      if (connection.value !== 'on') connect(); else scheduleRefresh(0);
    });
  }
}

function syncSharedSeat(event: StorageEvent): void {
  if (!standaloneActivity()) onSeatStorage(event);
}

onMounted(() => {
  readView();
  void checkStoryAvailability();
  window.addEventListener('storage', syncSharedSeat);
  document.addEventListener('visibilitychange', restoreForeground);
  window.addEventListener('pageshow', restoreForeground);
  window.addEventListener('focus', restoreForeground);
  if ((!entryPage.value && seat.value) || location.hash.includes('identity') || location.hash.includes('key')) void enter();
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('popstate', onPopState);
});

onBeforeUnmount(() => {
  window.removeEventListener('storage', syncSharedSeat);
  document.removeEventListener('visibilitychange', restoreForeground);
  window.removeEventListener('pageshow', restoreForeground);
  window.removeEventListener('focus', restoreForeground);
  window.removeEventListener('hashchange', onHashChange);
  window.removeEventListener('popstate', onPopState);
});

// 加入页拿到席位后自己会被卸载，靠事件回来可能太晚；盯住席位本身更稳。
watch(seat, (next) => {
  if (next && !ready.value) void enter();
});
</script>

<template>
  <main v-if="view === 'story' && storyAvailability !== 'available'" class="story-entry-status">
    <h1>说书人</h1>
    <p role="status">
      {{ storyAvailability === 'checking' ? '正在确认说书厅是否开放…'
        : storyAvailability === 'unreachable' ? '暂时无法确认说书厅是否开放。' : '当前茶馆未开放说书厅。' }}
    </p>
    <button v-if="storyAvailability === 'unreachable'" type="button" @click="checkStoryAvailability">重试</button>
    <a href="/play">返回茶馆</a>
  </main>
  <main v-else-if="view === 'divination' && !divinationAvailable" class="story-entry-status">
    <h1>问卦阁</h1>
    <p role="status">{{ storyAvailability === 'checking' ? '正在确认问卦阁是否开放…'
      : storyAvailability === 'unreachable' ? '暂时无法确认问卦阁是否开放。' : '当前茶馆未开放问卦阁。' }}</p>
    <button v-if="storyAvailability === 'unreachable'" type="button" @click="checkStoryAvailability">重试</button>
    <a href="/play">返回茶馆</a>
  </main>
  <DivinationView v-else-if="!seat && view === 'divination'" standalone />
  <StoryView v-else-if="!seat && view === 'story' && !storyJoining()" />
  <main v-else-if="view === 'activity' && (!seat || activityFromParent() || !!failed)" id="main" class="activity-entry">
    <ActivityHallView standalone :from-parent="activityFromParent()" />
  </main>
  <JoinView v-else-if="entryPage || (!seat && !entering)" :initial-error="failed || entryNotice" :can-retry="!!failed && retryable"
    :invite-code="inviteCode" :show-activity="activityAvailable" @redeemed="inviteCode = ''" @entered="enter" @retry="enter" />
  <AppShell v-else-if="ready && !roomTransition" :show-story="storyAvailability === 'available' || storyAvailability === 'unreachable'"
    :show-divination="divinationAvailable" :show-activity="activityAvailable">
    <StoryView v-if="view === 'story'" />
    <DivinationView v-else-if="view === 'divination'" />
    <ActivityHallView v-else-if="view === 'activity'" />
    <LobbyView v-else-if="snapshot && (snapshot.id === 'hall' || wantHall())" />
    <TableView v-else-if="view === 'table'" />
    <RoomView v-else />
  </AppShell>
  <RoomTransition
    v-else
    :destination="destination"
    :from="roomTransition?.from || ''"
    :returning="roomTransition?.to === 'hall'"
    :checking-entry="entering && !seat"
    :error="roomTransition ? roomTransition.error : failed"
    @retry="retry"
  />
  <DivinationNotice v-if="divinationAvailable" />
</template>

<style scoped>
.activity-entry { height: 100%; overflow-y: auto; }
.story-entry-status { width: min(100%, 49rem); margin-inline: auto; padding: clamp(1rem, 4vw, 2.75rem); }
.story-entry-status button { margin-inline-end: .75rem; }
</style>
