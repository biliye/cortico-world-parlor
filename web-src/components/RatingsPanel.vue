<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ActivityBoard, RatedGame, RatingBoard, RecentRatingBoard } from '../../src/protocol/ratings-protocol.ts';
import { api } from '../api/client.ts';
import { seat } from '../stores/session.ts';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ 'update:open': [boolean] }>();
type Board =
  | { view: 'activity'; data: ActivityBoard }
  | { view: 'rating'; data: RatingBoard }
  | { view: 'recent'; data: RecentRatingBoard };
type DisplayRatingRow = RatingBoard['groups'][number]['rows'][number] & {
  recentRating?: number;
  activityBonus?: number;
};

const dialog = ref<HTMLDialogElement | null>(null);
const game = ref('');
const games = ref<RatedGame[] | null>(null);
const gomokuView = ref<'rating' | 'recent'>('rating');
const view = computed(() => game.value === '' ? 'activity' : game.value === 'gomoku' ? gomokuView.value : 'rating');
const board = ref<Board | null>(null);
const busy = ref(false);
const error = ref('');
const reload = ref(0);
let catalogToken: string | undefined;
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium' });
const score = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const ratingGroups = computed<{ rows: DisplayRatingRow[] }[]>(() =>
  board.value && board.value.view !== 'activity' ? board.value.data.groups : []);
const nextTier = computed(() => {
  if (board.value?.view !== 'recent') return undefined;
  const { activity, mine } = board.value.data;
  return activity.tiers.find(tier => tier.games > mine.activityGames);
});

function close(): void {
  emit('update:open', false);
}

async function loadBoard(gameId: string, selectedView: Board['view'], signal: AbortSignal): Promise<Board> {
  const path = '/v1/hall/ratings';
  if (selectedView === 'activity') {
    const data = await api<ActivityBoard>(path + '?view=activity', { signal });
    if (!data?.mine || !Array.isArray(data.rows)) throw new Error('会馆活跃榜暂不可用。');
    return { view: 'activity', data };
  }
  const query = new URLSearchParams({ game: gameId });
  if (selectedView === 'recent') {
    query.set('view', 'recent');
    const data = await api<RecentRatingBoard>(path + '?' + query, { signal });
    if (!data?.mine || !Array.isArray(data.groups) || !Array.isArray(data.activity?.tiers)) {
      throw new Error('五子棋近期榜暂不可用。');
    }
    return { view: 'recent', data };
  }
  const data = await api<RatingBoard>(path + '?' + query, { signal });
  if (!data?.mine || !Array.isArray(data.groups)) throw new Error('等级分榜暂不可用。');
  return { view: 'rating', data };
}

watch([() => props.open, game, view, () => seat.value?.token, reload], async ([open, gameId, selectedView, token], previous, onCleanup) => {
  if (!open) {
    if (dialog.value?.open) dialog.value.close();
    return;
  }
  if (dialog.value && !dialog.value.open) dialog.value.showModal();
  const request = new AbortController();
  onCleanup(() => request.abort());
  board.value = null;
  error.value = '';
  busy.value = true;
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25_000)]);
    const catalog = !games.value || catalogToken !== token || !previous?.[0]
      ? api<{ games: RatedGame[] }>('/v1/hall/ratings', { signal }).then(result => {
        if (request.signal.aborted) return;
        games.value = result.games;
        catalogToken = token;
        if (gameId && !result.games.some(item => item.id === gameId)) game.value = '';
      })
      : undefined;
    const [nextBoard] = await Promise.all([loadBoard(gameId, selectedView, signal), catalog]);
    if (!request.signal.aborted) board.value = nextBoard;
  } catch (cause) {
    if (!request.signal.aborted) error.value = (cause as Error).message;
  } finally {
    if (!request.signal.aborted) busy.value = false;
  }
}, { flush: 'post' });
</script>

<template>
  <dialog ref="dialog" class="rooms-dialog" aria-labelledby="hall-ratings-title" @close="close" @cancel="close">
    <div class="rooms-box">
      <div class="rooms-head">
        <h2 id="hall-ratings-title">会馆榜单</h2>
        <button class="btn ghost small" type="button" @click="close">关闭</button>
      </div>
      <div class="access-body">
        <div class="rating-filters">
          <label class="rating-filter">
            玩法
            <select v-model="game">
              <option value="">全部</option>
              <option v-for="item in games ?? []" :key="item.id" :value="item.id">{{ item.label }}</option>
            </select>
          </label>
          <label v-if="game === 'gomoku'" class="rating-filter">
            榜单
            <select v-model="gomokuView">
              <option value="rating">等级分</option>
              <option value="recent">近期榜</option>
            </select>
          </label>
        </div>
        <p v-if="busy" class="muted" role="status">正在读取榜单…</p>
        <div v-else-if="error">
          <p class="warn" role="alert">{{ error }}</p>
          <button class="btn ghost small" type="button" @click="reload++">重试</button>
        </div>
        <template v-else-if="board?.view === 'activity'">
          <section class="rating-summary" aria-label="会馆活跃榜">
            <h3>会馆活跃榜</h3>
            <p class="muted">近 {{ board.data.days }} 个自然日，自 {{ date.format(board.data.since) }} 起（北京时间）。各玩法合计，每天最多计 {{ board.data.dailyLimit }} 局，同一对手每天最多计 {{ board.data.opponentDailyLimit }} 局。</p>
            <p class="muted">从榜单上线后开始记录，计入至少两位玩家实际交手并正常结算的对局。多人局有一位对手未达上限即可计入。局数相同时按活跃天数排名。</p>
            <p>
              我的有效对局 <strong>{{ board.data.mine.games }}</strong> 局 · 活跃 <strong>{{ board.data.mine.activeDays }}</strong> 天
              <template v-if="board.data.mine.position !== null"> · 第 <strong>{{ board.data.mine.position }}</strong> 名</template>
            </p>
          </section>
          <p v-if="!board.data.rows.length" class="muted">近期还没有计入活跃榜的对局。</p>
          <table v-else class="rating-table" aria-label="会馆活跃排名">
            <thead><tr><th scope="col">名次</th><th scope="col">玩家</th><th scope="col">有效局</th><th scope="col">活跃天数</th></tr></thead>
            <tbody>
              <tr v-for="(row, rowIndex) in board.data.rows" :key="rowIndex">
                <td>{{ row.position }}</td>
                <th scope="row">{{ row.name }}<template v-if="row.mine">（你）</template></th>
                <td>{{ row.games }}</td>
                <td>{{ row.activeDays }}</td>
              </tr>
            </tbody>
          </table>
        </template>
        <template v-else-if="board">
          <p class="muted">
            <template v-if="board.data.since !== null">等级分记录始于 {{ date.format(board.data.since) }}。</template>
            累计 {{ board.data.minGames }} 局有效对战后上榜。同队与脚本陪练不参与比较。
          </p>
          <p>
            我的有效对局 <strong>{{ board.data.mine.games }}</strong> 局
            <template v-if="board.data.mine.rating !== null"> · 等级分 <strong>{{ score.format(board.data.mine.rating) }}</strong></template>
          </p>
          <section v-if="board.view === 'recent'" class="rating-summary" aria-label="五子棋活跃分">
            <p class="muted">近期榜分为等级分加上近 {{ board.data.activity.days }} 个自然日的活跃分，自 {{ date.format(board.data.activity.since) }} 起（北京时间）。双方各自行落子至少 3 手才计入。每天最多计 {{ board.data.activity.dailyLimit }} 局，同一对手每天最多计 {{ board.data.activity.opponentDailyLimit }} 局。</p>
            <p class="muted">
              活跃分档位
              <span v-for="tier in board.data.activity.tiers" :key="tier.games" class="rating-tier">{{ tier.games }} 局 {{ score.format(tier.bonus) }}</span>
            </p>
            <p>
              我的近期有效对局 <strong>{{ board.data.mine.activityGames }}</strong> 局 · 活跃分 <strong>{{ score.format(board.data.mine.activityBonus) }}</strong>
              <template v-if="board.data.mine.recentRating !== null"> · 近期榜分 <strong>{{ score.format(board.data.mine.recentRating) }}</strong></template>
              <span class="muted rating-next-tier">{{ nextTier ? `再打 ${nextTier.games - board.data.mine.activityGames} 局到下一档` : '已达最高档' }}</span>
            </p>
          </section>
          <p v-if="!ratingGroups.length" class="muted">暂时还没有达到上榜局数的玩家。</p>
          <p v-if="ratingGroups.length > 1" class="muted">各组玩家之间没有交手路径，组间分数独立。</p>
          <section v-for="(group, groupIndex) in ratingGroups" :key="groupIndex" class="access-section">
            <h3 v-if="ratingGroups.length > 1">对战组 {{ groupIndex + 1 }}</h3>
            <table class="rating-table" :aria-label="board.view === 'recent' ? '近期排名' : '等级分排名'">
              <thead><tr><th scope="col">名次</th><th scope="col">玩家</th><th scope="col">{{ board.view === 'recent' ? '近期榜分' : '等级分' }}</th><th scope="col">有效局</th></tr></thead>
              <tbody>
                <tr v-for="(row, rowIndex) in group.rows" :key="rowIndex">
                  <td>{{ row.position }}</td>
                  <th scope="row">{{ row.name }}<template v-if="row.mine">（你）</template></th>
                  <td>
                    {{ score.format(row.recentRating ?? row.rating) }}
                    <small v-if="row.activityBonus !== undefined" class="muted rating-breakdown">
                      <span>等级分 {{ score.format(row.rating) }}</span>
                      <span>活跃 {{ score.format(row.activityBonus) }}</span>
                    </small>
                  </td>
                  <td>{{ row.games }}</td>
                </tr>
              </tbody>
            </table>
          </section>
        </template>
        <p v-if="board?.data.truncated" class="muted">榜单只显示部分排名。</p>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.rating-filters { display: flex; flex-wrap: wrap; gap: 0.65rem 1rem; }
.rating-filter { display: flex; align-items: center; gap: 0.45rem; min-width: 0; }
.rating-filter select { min-width: 0; }
.rating-summary { display: flex; flex-direction: column; gap: 0.45rem; }
.rating-summary :is(h3, p) { margin: 0; }
.rating-summary h3 { font-size: 1rem; }
.rating-tier { display: inline-block; margin-inline-start: 0.55rem; }
.rating-next-tier { display: block; margin-top: 0.25rem; }
.rating-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.rating-table th, .rating-table td { padding: 0.45rem; text-align: left; border-bottom: 1px solid var(--line-2); }
.rating-table :is(th, td):nth-child(2) { overflow-wrap: anywhere; }
.rating-table :is(th, td):not(:nth-child(2)) { white-space: nowrap; }
.rating-breakdown { display: flex; flex-wrap: wrap; column-gap: 0.5rem; font-size: 0.72rem; }
</style>
