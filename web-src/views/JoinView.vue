<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { api, ApiError, beginGlobalEntry, fetchHealth, joinPlayer, parentPlay as requestParentPlay, timeoutSignal } from '../api/client.ts';
import { guestJoinEnabled } from '../lib/join.ts';
import ThemePicker from '../components/ThemePicker.vue';
import WebInvites from '../components/WebInvites.vue';
import type { Directory, Health, RoomCard } from '../api/types.ts';
import { logoutWebPlayer, takeWebSeat, uncertainWebResult, webPlayerRequest, type WebPlayer, type WebSeatEntry } from '../api/web-player.ts';
import { seat } from '../stores/session.ts';
import { detectGateway, gateway } from '../stores/server.ts';

/** `retry` 只在入场失败时出现（`initialError`），由根组件重新走一次 boot。 */
const emit = defineEmits<{ entered: [webEntry?: WebSeatEntry]; retry: []; redeemed: [] }>();
const props = defineProps<{ initialError?: string; canRetry?: boolean; inviteCode?: string; showActivity?: boolean }>();

const name = ref('');
const invite = ref('');
const error = ref('');
type Operation = 'login' | 'redeem' | 'play' | 'logout';
const operation = ref<Operation | null>(null);
const busy = computed(() => operation.value !== null);
const guestJoin = ref(false);
const globalIdentity = ref<Health['globalIdentity']>(null);
const parentName = ref('');
const entry = ref(new URLSearchParams(location.search).get('entry') === 'guest' ? 'guest' : 'login');
const loginName = ref('');
const password = ref('');
const code = ref('');
const guestName = ref('');
const player = ref<WebPlayer | null>(null);
const checkingPlayer = ref(false);
const statusError = ref('');
const redeemRecovery = ref<'unknown' | 'accepted' | null>(null);
const linkedRoom = new URLSearchParams(location.search).get('room') || '';
const selectedRoom = ref(linkedRoom || 'hall');
const rooms = ref<RoomCard[]>([]);
const directory = ref<'idle' | 'loading' | 'ready' | 'failed'>('idle');
const status = computed(() => checkingPlayer.value ? '正在确认登录状态…' : operation.value && {
  login: '正在验证登录…', redeem: '正在确认试玩邀请…', play: '正在安排客厅席位…', logout: '正在退出登录…',
}[operation.value]);

async function loadRoomChoices(): Promise<void> {
  if (directory.value === 'loading') return;
  directory.value = 'loading';
  try {
    rooms.value = (await api<Directory>('/v1/rooms')).rooms?.filter(room => !room.archived) ?? [];
    directory.value = 'ready';
  } catch {
    directory.value = 'failed';
  }
}

let recordedFormReady = false;
watch([entry, player, checkingPlayer, statusError, busy], () => {
  if (recordedFormReady || entry.value !== 'login' || player.value || checkingPlayer.value || statusError.value || busy.value) return;
  recordedFormReady = true;
  performance.mark('parlor:login-form-ready');
}, { flush: 'post' });

watch(() => props.inviteCode, inviteCode => {
  if (!inviteCode) return;
  entry.value = 'guest';
  if (inviteCode !== code.value) redeemRecovery.value = null;
  code.value = inviteCode;
  error.value = '';
}, { immediate: true });

function applyWebPlayer(next: WebPlayer): void {
  player.value = next;
  if (!next.guest) return;
  if (!guestName.value) guestName.value = next.name;
  if (redeemRecovery.value) {
    if (redeemRecovery.value === 'unknown') clearInvite();
    redeemRecovery.value = null;
    error.value = '';
  }
}

async function loadWebPlayer(): Promise<void> {
  if (checkingPlayer.value) return;
  checkingPlayer.value = true;
  statusError.value = '';
  try {
    applyWebPlayer(await webPlayerRequest<WebPlayer>('me'));
  } catch (cause) {
    if (cause instanceof ApiError && (cause.status === 401 || cause.status === 404)) {
      player.value = null;
    } else {
      statusError.value = '暂时无法确认登录状态，请重查。';
    }
  } finally {
    checkingPlayer.value = false;
  }
}

onMounted(async () => {
  void loadWebPlayer();
  // 与 fetchHealth 同一拍发起，共用同一个 /healthz；单厅据此不显示回首页的入口。
  void detectGateway();
  const health = await fetchHealth();
  if (health) {
    guestJoin.value = guestJoinEnabled(health);
    globalIdentity.value = health.globalIdentity || null;
  }
  try {
    const response = await fetch('/v1/parent/me', { signal: timeoutSignal() });
    if (response.ok) {
      const body = await response.json().catch(() => null);
      parentName.value = (body && body.account && body.account.displayName) || '家长';
    }
  } catch {
    /* 没有家长会话就当普通加入页 */
  }
});

async function webAction(kind: Operation, action: () => Promise<void>): Promise<void> {
  if (busy.value || checkingPlayer.value || statusError.value) return;
  operation.value = kind;
  error.value = '';
  try {
    await action();
  } catch (cause) {
    error.value = (cause as Error).message;
    if (uncertainWebResult(cause)) {
      await loadWebPlayer();
      if (kind === 'login' && !statusError.value && player.value) {
        password.value = '';
        error.value = '';
        performance.mark('parlor:login-verified');
      }
      if ((kind === 'play' || kind === 'redeem') && !statusError.value && player.value?.seated) {
        error.value = '已查到账号有席位。若本机还没入场，可以手动确认接管。';
      }
    } else if (cause instanceof ApiError && (cause.status === 409 || cause.status === 401)) {
      await loadWebPlayer();
    }
  } finally {
    operation.value = null;
  }
}

async function signIn() {
  await webAction('login', async () => {
    performance.mark('parlor:login-submitted');
    const result = await webPlayerRequest<{ player?: WebPlayer }>('login', {
      loginName: loginName.value, password: password.value, includePlayer: true,
    });
    password.value = '';
    if (result.player) applyWebPlayer(result.player);
    else await loadWebPlayer();
    if (player.value && !statusError.value) performance.mark('parlor:login-verified');
  });
}

async function redeem() {
  if (redeemRecovery.value === 'accepted') return;
  await webAction('redeem', async () => {
    redeemRecovery.value = null;
    let result: { player?: WebPlayer };
    try {
      result = await webPlayerRequest('redeem', { code: code.value, name: guestName.value, includePlayer: true });
    } catch (cause) {
      if (uncertainWebResult(cause)) redeemRecovery.value = 'unknown';
      throw cause;
    }
    redeemRecovery.value = 'accepted';
    clearInvite();
    if (result.player) applyWebPlayer(result.player);
    else await loadWebPlayer();
    if (!player.value?.guest) return;
    operation.value = 'play';
    performance.mark('parlor:seat-requested');
    emit('entered', await takeWebSeat(false));
  });
}

function clearInvite(): void {
  code.value = '';
  emit('redeemed');
}

function useAnotherInvite(): void {
  clearInvite();
  redeemRecovery.value = null;
  error.value = '';
  entry.value = 'guest';
}

async function play() {
  await webAction('play', async () => {
    performance.mark('parlor:seat-requested');
    emit('entered', await takeWebSeat(player.value?.seated === true, player.value?.guest ? guestName.value : undefined,
      player.value?.guest ? undefined : selectedRoom.value));
  });
}

async function logout() {
  await webAction('logout', async () => {
    await logoutWebPlayer();
    player.value = null;
  });
}

function removeEntryMode(): void {
  const url = new URL(location.href);
  url.searchParams.delete('entry');
  history.replaceState(history.state, '', url);
}

function wantedRoom(): string {
  return gateway.value ? selectedRoom.value : linkedRoom;
}

async function submit(): Promise<void> {
  error.value = '';
  const trimmed = name.value.trim();
  if (!trimmed) {
    error.value = '先起一个名字。';
    return;
  }
  if (!invite.value.trim()) {
    error.value = '邀请码没填。';
    return;
  }
  operation.value = 'play';
  try {
    if (globalIdentity.value) {
      removeEntryMode();
      beginGlobalEntry(globalIdentity.value.authority, { invite: invite.value.trim(), name: trimmed, room: wantedRoom() || 'hall' });
      return;
    }
    performance.mark('parlor:seat-requested');
    await joinPlayer(trimmed, invite.value.trim(), wantedRoom());
    removeEntryMode();
    emit('entered');
  } catch (joinError) {
    error.value = (joinError as Error).message || '加入失败';
  } finally {
    operation.value = null;
  }
}

/** 入场失败后重试：顺带重探服务器形态，healthz 恢复后回首页的入口要自己回来。 */
function retryEntry(): void {
  void detectGateway();
  emit('retry');
}

async function parentPlay(): Promise<void> {
  error.value = '';
  operation.value = 'play';
  try {
    performance.mark('parlor:seat-requested');
    const body = await requestParentPlay('', wantedRoom());
    if (body.useWebSession) {
      await loadWebPlayer();
      error.value = '请通过会馆账号入口下场。';
      return;
    }
    removeEntryMode();
    if (body.globalEntry) {
      beginGlobalEntry(body.globalEntry, { room: body.room, parent: true });
      return;
    }
    emit('entered');
  } catch (playError) {
    error.value = (playError as Error).message || '现在下不了场';
  } finally {
    operation.value = null;
  }
}
</script>

<template>
  <div class="join">
    <div class="join-scene" aria-hidden="true">
      <span class="join-lamp" />
      <div class="join-felt">
        <span class="join-felt-mark">GOOD COMPANY · GREAT HANDS</span>
      </div>
      <div class="join-cards">
        <span class="scard black">A<span>♠</span></span>
        <span class="scard red">K<span>♥</span></span>
        <span class="scard black">Q<span>♣</span></span>
      </div>
      <span class="spark spark-a">✳</span>
      <span class="spark spark-b">✳</span>
    </div>
    <ThemePicker />
    <section class="panel">
      <!-- 单厅（serve.ts）没有对外首页，那边只留品牌文字，不给一条 404 的链接。 -->
      <a v-if="gateway" class="brand" href="/" title="回鲸语会馆首页" aria-label="鲸语会馆 · 回首页">鲸语 <small>PARLOR CLUB</small></a>
      <p v-else class="brand">鲸语 <small>PARLOR CLUB</small></p>
      <h1>进入会馆</h1>
      <p v-if="error || props.initialError" class="warn error" role="alert">{{ error || props.initialError }}</p>
      <p v-if="statusError" class="warn error" role="alert">{{ statusError }}</p>
      <p v-if="status" class="entry-status" role="status">{{ status }}</p>
      <p v-if="redeemRecovery === 'accepted' && !checkingPlayer" class="warn error" role="alert">
        邀请已领取。{{ statusError ? '请重查本机的试玩会话。' : '本机未建立试玩会话。重查后仍无法恢复时，请向邀请人要新链接。' }}
      </p>
      <button v-if="statusError || redeemRecovery" class="btn ghost" type="button" :disabled="busy || checkingPlayer" @click="loadWebPlayer">重查登录状态</button>
      <div v-if="gateway && !player?.guest && !player?.seated && !props.inviteCode" class="field">
        <template v-if="directory === 'ready'">
          <label for="join-room">选择客厅</label>
          <select id="join-room" v-model="selectedRoom" :disabled="busy">
            <option value="hall">大厅</option>
            <option v-if="linkedRoom && linkedRoom !== 'hall' && !rooms.some(room => room.id === linkedRoom)" :value="linkedRoom">链接指定的客厅</option>
            <option v-for="room in rooms" :key="room.id" :value="room.id">{{ room.name }}（{{ room.seats }}/{{ room.capacity }}）</option>
          </select>
        </template>
        <template v-else>
          <span class="room-choice">将进入{{ selectedRoom === 'hall' ? '大厅' : '链接指定的客厅' }}</span>
          <button class="btn ghost room-choice-button" type="button" :disabled="busy || directory === 'loading'" @click="loadRoomChoices">
            {{ directory === 'loading' ? '正在读取客厅…' : directory === 'failed' ? '重新读取客厅' : '选择其他客厅' }}
          </button>
          <p v-if="directory === 'failed'" class="note" role="status">暂时读不到客厅目录，仍可按当前选择进入。</p>
        </template>
      </div>
      <template v-if="player">
        <p class="sub">{{ player.name }}<template v-if="player.guest"> · 游客资格至 {{ new Date(player.expiresAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) }}</template></p>
        <p v-if="props.inviteCode" class="note">要使用这张新邀请，请先退出当前会馆登录。</p>
        <div v-if="player.guest && !player.seated" class="field"><label for="resume-guest-name">游客昵称</label><input id="resume-guest-name" v-model="guestName" maxlength="24" autocomplete="nickname"></div>
        <button class="btn primary" type="button" :disabled="busy || checkingPlayer || !!statusError" @click="play">{{ operation === 'play' ? '正在进入…' : player.seated ? (player.guest ? '继续试玩' : '接管席位') : (player.guest ? '进入试玩客厅' : '进入所选客厅') }}</button>
        <div class="session-actions">
          <a v-if="!player.guest" class="btn ghost" href="/parent?from=play">家长页</a>
          <button class="btn ghost" type="button" :disabled="busy || checkingPlayer || !!statusError" @click="logout">{{ player.guest ? '结束试玩' : '退出登录' }}</button>
        </div>
        <WebInvites v-if="!player.guest" />
      </template>
      <template v-else>
        <div class="entry-options">
          <button class="btn" type="button" :aria-pressed="entry === 'login'" @click="entry = 'login'; error = ''">账号登录</button>
          <button class="btn" type="button" :aria-pressed="entry === 'guest'" @click="entry = 'guest'; error = ''">邀请码试玩</button>
        </div>
        <form v-if="entry === 'login'" @submit.prevent="signIn">
          <div class="field"><label for="login-name">登录名</label><input id="login-name" v-model="loginName" maxlength="48" autocomplete="username" required></div>
          <div class="field"><label for="login-password">密码</label><input id="login-password" v-model="password" type="password" autocomplete="current-password" required></div>
          <button class="btn primary" type="submit" :disabled="busy || checkingPlayer || !!statusError">{{ operation === 'login' ? '正在登录…' : '登录' }}</button>
          <p class="note">可在 Coo 的「鲸语茶室 → 账户」或家长页设置登录名和密码。</p>
        </form>
        <button v-else-if="redeemRecovery === 'accepted'" class="btn ghost" type="button" :disabled="busy || checkingPlayer || !!statusError" @click="useAnotherInvite">使用另一张邀请</button>
        <form v-else @submit.prevent="redeem">
          <div class="field"><label for="guest-name">游客昵称</label><input id="guest-name" v-model="guestName" maxlength="24" autocomplete="nickname" required></div>
          <div class="field"><label for="guest-code">一次性邀请码</label><input id="guest-code" v-model="code" :readonly="redeemRecovery === 'unknown'" maxlength="22" type="password" autocomplete="off" required></div>
          <p v-if="redeemRecovery === 'unknown'" class="note">还没确认这张邀请是否领取成功。重查确认未登录后，可手动重试原码。若提示已使用，请向邀请人要新链接。</p>
          <button class="btn primary" type="submit" :disabled="busy || checkingPlayer || !!statusError">{{ operation === 'redeem' ? '正在确认邀请…' : redeemRecovery === 'unknown' ? '重试原邀请码' : '开始试玩' }}</button>
          <button v-if="redeemRecovery === 'unknown'" class="btn ghost" type="button" :disabled="busy || checkingPlayer || !!statusError" @click="useAnotherInvite">使用另一张邀请</button>
        </form>
      </template>
      <p v-if="seat" class="note"><a href="/play">返回当前席位</a></p>
      <details v-if="guestJoin">
        <summary>使用会馆共享码</summary>
        <p class="sub">用自己的席位和 Coo 同桌。你的战绩、礼物和信箱是单独的一份，不会记到她头上。</p>
        <div class="field">
          <label for="join-name">你的名字</label>
          <input id="join-name" v-model="name" maxlength="24" autocomplete="nickname" placeholder="比如：爸爸">
        </div>
        <div class="field">
          <label for="join-invite">邀请码</label>
          <input id="join-invite" v-model="invite" type="password" autocomplete="off">
        </div>
        <button class="btn primary" type="button" :disabled="busy" @click="submit">{{ operation === 'play' ? '正在进入…' : '加入客厅' }}</button>
      </details>
      <!-- 入场失败（多半是钥匙没换成席位）时给一条原地重试；入口关闭时也保留，别让人只能重开链接。 -->
      <button v-if="props.canRetry" class="btn" type="button" :disabled="busy" @click="retryEntry">再试一次</button>
      <div v-if="parentName" class="parent-play">
        <p class="sub">这台浏览器登录了「{{ parentName }}」，可以直接以这个身份下场。</p>
        <button class="btn primary" type="button" :disabled="busy" @click="parentPlay">{{ operation === 'play' ? '正在进入…' : '以家长身份下场' }}</button>
      </div>
      <!-- 从聊天软件点错的链接多半落在这一页；给一条明确的退路，不指望人记得域名。 -->
      <p v-if="gateway" class="note home-note"><a href="/">← 回会馆首页</a><template v-if="showActivity"> · <a href="/play?view=activity">活动厅</a></template></p>
    </section>
  </div>
</template>

<style scoped>
.session-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-block-start: var(--space-2); }
.entry-options { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: var(--space-3) 0; }
.entry-options [aria-pressed="true"] { border-color: currentColor; font-weight: 700; }
.entry-status { margin: 0 0 14px; color: var(--text); font-size: 14px; }
.room-choice { color: var(--muted); font-size: 12px; }
.room-choice-button { align-self: flex-start; }
.join .field select {
  width: 100%;
  height: var(--control-touch);
  border: 1px solid var(--line-2);
  border-radius: var(--r-2);
  background: var(--panel);
  color: var(--text);
  font: inherit;
  padding-inline: var(--space-3);
}
details { margin-block: var(--space-3); }
/* 品牌行现在是回首页的链接；触屏没有 hover，所以底部另留一条带下划线的文字链接。 */
.brand:hover, .brand:focus-visible { text-decoration: underline; text-underline-offset: 4px; }
.join .home-note { margin-top: 20px; }
/* 字号写在 a 上：父级 .note 的 11px 来自 night.css，改 p 会被它按优先级压回去。 */
.join .home-note a {
  display: inline-block;
  padding: 6px 0;
  font-size: 12px;
  color: var(--muted);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.join .home-note a:hover, .join .home-note a:focus-visible { color: var(--text); }
</style>
