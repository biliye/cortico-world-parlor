<script setup lang="ts">
import { computed } from 'vue';
import { DIVINATION_TOSS_LIMIT, type CoinToss, type DivinationCoinDraw } from '../../src/protocol/divination-protocol.ts';

const props = defineProps<{ tosses: CoinToss[]; busy?: boolean; result?: DivinationCoinDraw['coins'] }>();
defineEmits<{ toss: [] }>();

const lineNames = ['初爻', '二爻', '三爻', '四爻', '五爻', '上爻'];
const lineTypes = ['老阴', '少阳', '少阴', '老阳'];
const faces = computed(() => props.tosses.at(-1) ?? [0, 0, 0]);
const lines = computed(() => Array.from({ length: DIVINATION_TOSS_LIMIT }, (_, index) => {
  const toss = props.tosses[index];
  const sum = toss ? toss[0] + toss[1] + toss[2] : 0;
  const yang = sum % 2 === 1;
  const moving = sum === 6 || sum === 9;
  return { index, name: lineNames[index], empty: !toss, type: lineTypes[sum - 6], yang, moving, changedYang: moving ? !yang : yang };
}).reverse());
const latest = computed(() => lines.value.find(line => !line.empty));
</script>

<template>
  <div class="coin-oracle" :class="{ complete: result }">
    <section v-if="!result" class="coin-tray" aria-label="摇钱台">
      <div class="tray-field" aria-hidden="true">
        <div class="coins" :class="{ rolling: busy }">
          <span v-for="(face, index) in faces" :key="index" class="copper" :class="{ back: face === 3 }">
            <span class="inscription">問</span><span class="inscription">卦</span>
            <span class="inscription">通</span><span class="inscription">寶</span><i />
          </span>
        </div>
      </div>
      <p class="toss-caption" aria-live="polite">{{ latest ? faces.map(face => face === 2 ? '字' : '背').join(' · ') + '　' + latest.name + ' · ' + latest.type : '三枚铜钱，六摇成卦。' }}</p>
      <button type="button" :aria-disabled="busy || undefined" @click="$emit('toss')">
        {{ busy ? '正在摇…' : latest ? '再摇一次' : '开始摇铜钱' }}
      </button>
    </section>

    <section class="coin-chart" aria-label="铜钱卦象">
      <header>
        <h3>{{ result ? '铜钱卦' : '起卦' }}</h3>
        <span v-if="!result" class="toss-count" aria-label="已摇次数">{{ tosses.length }} / {{ DIVINATION_TOSS_LIMIT }}</span>
        <span v-else-if="!result.changed" class="toss-count">六爻皆静</span>
      </header>
      <div v-if="!result" class="coin-steps" aria-hidden="true">
        <i v-for="n in DIVINATION_TOSS_LIMIT" :key="n" :class="{ filled: n <= tosses.length }" />
      </div>
      <div class="coin-lines" :class="{ changed: result?.changed }">
        <template v-for="line in lines" :key="line.index">
          <span class="line-name" aria-hidden="true">{{ line.name.slice(0, 1) }}</span>
          <div class="line" :class="{ moving: line.moving }" role="img"
            :aria-label="line.name + (line.empty ? '未摇出' : '，' + line.type + (line.moving ? '，动爻' : ''))">
            <span class="line-track" :class="{ empty: line.empty, yang: line.yang }" aria-hidden="true" />
            <span class="line-mark" aria-hidden="true">{{ line.moving ? '动' : '' }}</span>
          </div>
          <div v-if="result?.changed" class="line" :class="{ moving: line.moving }" role="img"
            :aria-label="'变卦' + line.name + '，' + (line.changedYang ? '阳' : '阴')">
            <span class="line-track" :class="{ yang: line.changedYang }" aria-hidden="true" />
          </div>
        </template>
        <span class="line-caption primary">{{ result ? '本卦 · ' + result.primary.name : '从初爻起，自下而上' }}</span>
        <span v-if="result?.changed" class="line-caption changed">变卦 · {{ result.changed.name }}</span>
      </div>
      <dl v-if="result" class="coin-reading">
        <dt>本卦卦辞</dt>
        <dd>{{ result.primary.judgment }}</dd>
        <template v-if="result.moving.length">
          <dt>动爻爻辞</dt>
          <dd v-for="line in result.moving" :key="line.index">{{ line.text }}</dd>
        </template>
      </dl>
    </section>
  </div>
</template>

<style scoped>
.coin-oracle { position: relative; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .85rem; align-items: start; }
.coin-oracle.complete { grid-template-columns: minmax(0, 1fr); }
.coin-tray { display: grid; justify-items: center; gap: .65rem; padding: 0 .55rem 1rem; border-radius: var(--r-3); color: #ffe8ba; background: #3b2c20; }
.tray-field { position: relative; display: grid; place-items: center; width: 100%; min-height: 9.8rem; overflow: hidden; background: radial-gradient(ellipse at center, #694e2e, transparent 72%); }
.tray-field::before, .tray-field::after { content: ''; position: absolute; width: min(85%, 9rem); aspect-ratio: 1; border: 1px solid #e6bd7340; border-radius: var(--r-round); }
.tray-field::after { width: min(72%, 7.6rem); border-color: #e6bd732b; }
.coins { position: relative; z-index: 1; display: grid; grid-template-columns: repeat(2, 2.95rem); column-gap: .68rem; justify-items: center; perspective: 500px; }
.copper { --tilt: -12deg; display: grid; grid-template: repeat(3, 1fr) / repeat(3, 1fr); place-items: center; width: 100%; aspect-ratio: 1; padding: .26rem; border: 2px solid #bf995d; border-radius: var(--r-round); transform: rotate(var(--tilt)); color: #3c2912; background: linear-gradient(145deg, #f4d596, #c39a5b 50%, #936632); box-shadow: inset 0 0 0 2px #7453327d, 0 .28rem .5rem #1b100b9c; font: 700 .69rem/1 SimSun, serif; }
.copper:first-child { --tilt: 9deg; grid-column: 1 / -1; width: 2.95rem; }
.copper:last-child { --tilt: 17deg; }
.inscription:nth-child(1) { grid-area: 1 / 2; }
.inscription:nth-child(2) { grid-area: 2 / 3; }
.inscription:nth-child(3) { grid-area: 3 / 2; }
.inscription:nth-child(4) { grid-area: 2 / 1; }
.copper i { grid-area: 2 / 2; width: 90%; aspect-ratio: 1; background: #3b2c20; }
.copper.back { background: radial-gradient(circle, #bc944f 0 28%, #805a33 29% 31%, #c6a470 32% 57%, #8d663c 58% 60%, #a9804f 61%); }
.copper.back .inscription { visibility: hidden; }
.rolling .copper { animation: coin-turn .36s ease-out both; }
.rolling .copper:nth-child(2) { animation-delay: .03s; }
.rolling .copper:nth-child(3) { animation-delay: .06s; }
@keyframes coin-turn {
  0% { transform: rotate(var(--tilt)); }
  45% { transform: translateY(-.95rem) rotateY(185deg) rotateZ(24deg); }
  100% { transform: rotateY(360deg) rotate(var(--tilt)); }
}
.coin-tray button { min-height: 2.75rem; padding: .48rem .85rem; color: #342313; background: #efd09a; border: 1px solid #fff1cf; border-radius: var(--r-2); font-weight: 700; }
.coin-tray button:hover:not([aria-disabled='true']) { background: #ffe5b7; }
.coin-tray button[aria-disabled='true'] { opacity: .75; cursor: wait; }
.toss-caption { margin: 0; font-size: .78rem; text-align: center; }
.coin-chart { min-width: 0; padding: .85rem; border: 1px solid var(--line-2); border-radius: var(--r-3); background: var(--panel-2); }
.coin-chart header { display: flex; justify-content: space-between; align-items: baseline; gap: .4rem; }
.coin-chart h3 { margin: 0; color: var(--text); font-size: .95rem; }
.toss-count { color: var(--muted); font-size: .78rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
.coin-steps { display: grid; grid-template-columns: repeat(6, 1fr); gap: .22rem; margin-block: .75rem .15rem; }
.coin-steps i { height: 3px; border-radius: var(--r-1); background: var(--line-2); }
.coin-steps i.filled { background: var(--lime); }
.coin-lines { display: grid; grid-template-columns: 1.05rem minmax(0, 1fr); gap: .2rem .45rem; align-items: center; margin-top: .55rem; }
.coin-lines.changed { grid-template-columns: 1.05rem repeat(2, minmax(0, 1fr)); column-gap: .65rem; }
.line-name, .line-caption { color: var(--muted); font-size: .75rem; }
.line { display: flex; align-items: center; gap: .25rem; min-height: 1.1rem; color: var(--text); }
.line.moving { color: var(--red); }
.line-mark { width: 1em; flex: none; font-size: .72rem; text-align: center; }
.line-track { flex: 1; display: grid; grid-template-columns: repeat(2, 1fr); gap: 13%; align-items: center; max-width: 8rem; }
.line-track::before, .line-track::after { content: ''; height: .3rem; border-radius: var(--r-1); background: currentColor; }
.line-track:is(.empty, .yang)::before { grid-column: 1 / -1; }
.line-track:is(.empty, .yang)::after { display: none; }
.line-track.empty::before { height: 1px; background: var(--line-2); }
.line-caption { margin-top: .25rem; }
.line-caption.primary { grid-column: 2; }
.line-caption.changed { grid-column: 3; }
.coin-reading { margin: .85rem 0 0; padding-top: .72rem; border-top: 1px solid var(--line-2); }
.coin-reading dt { margin: .55rem 0 .18rem; color: var(--muted); font-size: .75rem; }
.coin-reading dt:first-child { margin-top: 0; }
.coin-reading dd { margin: 0; color: var(--text); line-height: 1.7; overflow-wrap: anywhere; }
@media (max-width: 480px) { .coin-oracle { grid-template-columns: minmax(0, 1fr); } }
@media (prefers-reduced-motion: reduce) { .rolling .copper { animation: none; } }
</style>
