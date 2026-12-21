<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { GO_KOMI, GO_SIZE, indexOf, type GoColor, type GoHint, type GoMove } from '../../../src/protocol/games/go-rules.ts';
import type { TableSummary } from '../../api/types.ts';
import type { GameCtx, GameView } from '../../lib/game-types.ts';
import ClockText from './ClockText.vue';

type GoView = Omit<TableSummary, 'seats'> & {
  board: number[];
  seats: Array<{ id: string; name: string; color: GoColor }>;
  plies: number;
  deadline?: number;
  last?: { point: GoMove };
  winner?: string;
  cause?: 'score' | 'limit' | 'resign';
  score?: { black: number; whiteTotal: number };
  captures: Record<GoColor, number>;
};
type Action = 'place' | 'play_hint' | 'pass' | 'resign';

const props = defineProps<{ view: GameView; ctx: GameCtx }>();
const table = computed(() => props.view.table as GoView);
const mine = computed(() => props.view.priv as { canAct?: boolean; hint?: GoHint } | null);
const mySeat = computed(() => table.value.seats.find(seat => seat.id === props.view.me.id));
const winner = computed(() => table.value.seats.find(seat => seat.id === table.value.winner));
const resignText = computed(() => {
  const resigned = table.value.seats.find(seat => seat.id !== table.value.winner);
  if (mySeat.value) return resigned?.id === mySeat.value.id ? '你认输了' : '对手认输';
  return resigned ? `${resigned.name} 认输` : '本局因认输结束';
});
const canPlay = computed(() => Boolean(mySeat.value && mine.value?.canAct && table.value.status === 'playing'));
const selected = ref<number | null>(null);
const showHint = ref(false);
const submitting = ref(false);
const hint = computed(() => showHint.value ? mine.value?.hint : undefined);
const lastIndex = computed(() => table.value.last?.point ? indexOf(table.value.last.point) : null);
const hintIndex = computed(() => hint.value?.point ? indexOf(hint.value.point) : null);
const lastPassed = computed(() => table.value.last?.point === null);
const stars = new Set([20, 24, 40, 56, 60]);

watch([() => table.value.id, () => table.value.revision], () => {
  selected.value = null;
  showHint.value = false;
});

const rowOf = (index: number) => Math.floor(index / GO_SIZE);
const colOf = (index: number) => index % GO_SIZE;
const colorName = (color: number) => color === 1 ? '黑' : color === 2 ? '白' : '空';
function label(index: number, color: number): string {
  return `${rowOf(index)},${colOf(index)} ${colorName(color)}${lastIndex.value === index ? '，上一步' : ''}`;
}

async function submit(action: Action): Promise<void> {
  if (!canPlay.value || submitting.value || (action === 'place' && selected.value === null)) return;
  if (action === 'resign' && !window.confirm('认输后对手获胜，确定认输吗？')) return;
  if (lastPassed.value && (action === 'pass' || (action === 'play_hint' && hint.value?.point === null))
    && !window.confirm('对方已停着，再停着就按当前棋盘计分。确定停着吗？')) return;
  const payload = action === 'place' && selected.value !== null
    ? { row: rowOf(selected.value), col: colOf(selected.value) } : {};
  submitting.value = true;
  try {
    if (await props.ctx.act({ type: 'go_action', action, ...payload })) {
      selected.value = null;
      showHint.value = false;
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <section class="go">
    <div v-if="table.status === 'ended'" class="go-result" role="status">
      <strong>{{ mySeat ? (winner?.id === mySeat.id ? '你赢了' : '你输了') : winner?.name + ' 获胜' }}</strong>
      <span v-if="table.score">{{ table.cause === 'limit' ? '达到手数上限 · ' : '' }}黑 {{ table.score.black }} · 白 {{ table.score.whiteTotal }}（含贴目）</span>
      <span v-else-if="table.cause === 'resign'">{{ resignText }}</span>
      <button v-if="mySeat" class="btn primary" type="button" @click="ctx.rematch()">再来一局</button>
      <button class="btn ghost" type="button" @click="ctx.showLobby()">返回客厅</button>
    </div>
    <div class="go-layout">
      <div class="go-frame">
        <div class="go-board" role="group" aria-label="9 路围棋棋盘">
          <button
            v-for="(cell, index) in table.board"
            :key="index"
            type="button"
            class="go-point"
            :class="{ selected: index === selected, last: index === lastIndex }"
            :aria-label="label(index, cell)"
            :aria-pressed="index === selected"
            :disabled="cell !== 0 || !canPlay || submitting"
            @click="selected = index"
          >
            <span v-if="cell" class="go-stone" :class="{ black: cell === 1 }" />
            <span v-else-if="index === selected || index === hintIndex" class="go-stone preview" :class="{ black: mySeat?.color === 1 }" />
            <span v-else-if="stars.has(index)" class="go-star" />
          </button>
        </div>
      </div>
      <aside class="go-side">
        <div class="go-meta">
          <span>{{ table.plies }} 手 · {{ mySeat ? '你执' + colorName(mySeat.color) : '观战' }}</span>
          <ClockText v-if="table.status === 'playing' && table.deadline" :deadline="table.deadline" :server-now="ctx.serverNow" />
        </div>
        <ul class="go-seats">
          <li v-for="person in table.seats" :key="person.id" :class="{ current: person.id === table.turn }">
            <span class="go-stone" :class="{ black: person.color === 1 }" />
            <span>{{ person.name }}{{ person.id === view.me.id ? '（你）' : '' }}</span>
            <small>提 {{ table.captures[person.color] }} 子</small>
          </li>
        </ul>
        <p v-if="lastPassed && table.status === 'playing'" class="go-tip" role="status">上手已停着，再停着即计分。</p>
        <template v-if="canPlay">
          <button class="btn primary" type="button" :disabled="selected === null || submitting" @click="submit('place')">确认落子</button>
          <button v-if="mine?.hint && !hint" class="btn ghost" type="button" :disabled="submitting" @click="showHint = true">下一步建议</button>
          <template v-if="hint">
            <p class="go-tip" role="status">{{ hint.point ? '建议落子' : '建议停着' }} · {{ hint.reason }}</p>
            <button class="btn ghost" type="button" :disabled="submitting" @click="submit('play_hint')">采纳建议</button>
          </template>
          <div class="go-actions">
            <button class="btn ghost" type="button" :disabled="submitting" @click="submit('pass')">停着</button>
            <button class="btn ghost" type="button" :disabled="submitting" @click="submit('resign')">认输</button>
          </div>
          <p class="go-meta">白贴 {{ GO_KOMI }} 分。死子请在停着前提掉。</p>
        </template>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.go { max-width: 830px; margin-inline: auto; color: var(--text); }
.go-layout { display: grid; grid-template-columns: minmax(0, 500px) minmax(160px, 210px); gap: 16px; justify-content: center; align-items: start; }
.go-frame { padding: 8px; border-radius: var(--r-3); background: #a46b3d; }
.go-board {
  display: grid;
  grid-template: repeat(9, 1fr) / repeat(9, 1fr);
  aspect-ratio: 1;
  border-radius: var(--r-2);
  padding: 4%;
  background: linear-gradient(145deg, #f3d6a1, #d4a36c);
}
.go-point {
  position: relative;
  isolation: isolate;
  display: grid;
  place-items: center;
  border: 0;
  background: transparent;
  padding: 0;
  cursor: pointer;
}
.go-point::before, .go-point::after { content: ''; position: absolute; z-index: -1; background: #75512e; }
.go-point::before { inset: 50% 0 auto; height: 1px; }
.go-point::after { inset: 0 auto 0 50%; width: 1px; }
.go-point:nth-child(9n + 1)::before { left: 50%; }
.go-point:nth-child(9n)::before { right: 50%; }
.go-point:nth-child(-n + 9)::after { top: 50%; }
.go-point:nth-child(n + 73)::after { bottom: 50%; }
.go-point:disabled { opacity: 1; cursor: default; }
.go-point:not(:disabled):hover { background: #fff4; border-radius: var(--r-round); }
.go-point:focus-visible, .go-point.selected { outline: 2px dashed #1b5743; outline-offset: -1px; border-radius: var(--r-round); }
.go-stone, .go-star { width: 85%; aspect-ratio: 1; border-radius: var(--r-round); }
.go-stone { background: radial-gradient(circle at 34% 25%, white, #f2e6d1 74%); box-shadow: 0 2px 3px #5a37186b; }
.go-stone.black { background: radial-gradient(circle at 34% 25%, #5c554e, #181416 74%); }
.go-stone.preview { opacity: .55; }
.go-point.last .go-stone { box-shadow: 0 0 0 2px #bd5b25, 0 2px 3px #5a37186b; }
.go-star { width: 16%; background: #75512e; }
.go-side { display: grid; gap: 8px; }
.go-meta, .go-tip { margin: 0; font-size: .86rem; color: var(--muted); }
.go-meta, .go-actions, .go-result { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.go-seats { list-style: none; display: grid; gap: 4px; margin: 0; padding: 0; }
.go-seats li { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border: 1px solid var(--line); border-radius: var(--r-2); overflow-wrap: anywhere; }
.go-seats li.current { border-color: var(--accent-border); background: var(--accent-soft); }
.go-seats .go-stone { flex: 0 0 14px; }
.go-seats small { margin-left: auto; white-space: nowrap; }
.go-result { margin: 0 0 12px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--r-2); background: var(--panel-2); }
.go-result strong { flex: 1 1 auto; }
@media (max-width: 650px) {
  .go-layout { grid-template-columns: minmax(0, 480px); gap: 12px; }
  .go-seats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
