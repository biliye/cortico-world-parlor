<script setup lang="ts">
/**
 * 快局大富翁桌面。
 *
 * 摆放全部按服务端给的 `cells`（含编号、名称、类别、售价、租金）来，客户端不存地图副本，
 * 所以地图升版后旧局也能照原样画出来。动作只发 `move` 与桌面上的 `turnNo`，
 * 规则、租金额、事件结果都在服务器算。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import districtArt from '../../assets/monopoly-neighborhood/monopoly-neighborhood.webp';
import districtIcons from '../../assets/monopoly-neighborhood/monopoly-icons.svg';
import rollAudio from '../../assets/monopoly-neighborhood/monopoly-roll.mp3';
import buyAudio from '../../assets/monopoly-neighborhood/monopoly-buy.mp3';
import type { GameCtx, GameView } from '../../lib/game-types.ts';
import { createMonopolySound } from '../../lib/monopoly-sound.ts';
import { initialOf } from '../../lib/text.ts';
import ClockText from './ClockText.vue';
import Icon from '../Icon.vue';

const props = defineProps<{ view: GameView; ctx: GameCtx }>();

interface M2dCell {
  index: number;
  name: string;
  kind: 'start' | 'property' | 'event' | 'rest';
  price?: number;
  rent?: number;
}
interface M2dSeat {
  id: string;
  name: string;
  cash: number;
  pos: number;
  properties?: number[];
  estate?: number;
}
interface M2dRank {
  seat: string;
  cash: number;
  estate: number;
  total: number;
  rank: number;
  properties?: number[];
}
interface M2dLast {
  seat?: string;
  die?: number;
  from?: number;
  to?: number;
  rent?: number;
  rentTo?: string;
  card?: { label: string; amount: number };
  bought?: number;
  pending?: number;
  auto?: boolean;
}
interface M2dTable {
  status?: string;
  phase?: 'await_roll' | 'await_buy' | null;
  turn?: string;
  deadline?: number;
  turnNo?: number;
  round?: number;
  totalRounds?: number;
  cells?: M2dCell[];
  seats?: M2dSeat[];
  owners?: Array<{ cell: number; seat: string }>;
  pending?: number;
  last?: M2dLast;
  ranking?: M2dRank[];
  winners?: string[];
  tie?: boolean;
}
interface M2dPriv {
  seat?: string;
  phase?: 'await_roll' | 'await_buy' | null;
  turnNo?: number;
  canAct?: boolean;
  moves?: string[];
  cash?: number;
  pos?: number;
  properties?: number[];
  estate?: number;
  pending?: { index: number; name: string; price: number; rent: number; affordable: boolean; cashAfter: number } | null;
  ranking?: M2dRank[];
}

const table = computed<M2dTable>(() => (props.view.table as unknown as M2dTable) ?? {});
const priv = computed<M2dPriv | null>(() => (props.view.priv as unknown as M2dPriv | null) ?? null);
const me = computed(() => props.view.me);

const cells = computed<M2dCell[]>(() => [...(table.value.cells ?? [])].sort((left, right) => left.index - right.index));
// 方形环每条边有相同的格数，起点在左上角，沿顺时针排一圈。
const edgeLength = computed(() => cells.value.length / 4 || 4);
const seats = computed<M2dSeat[]>(() => table.value.seats ?? []);
const playing = computed(() => table.value.status === 'playing');
const ended = computed(() => table.value.status === 'ended');
const seated = computed(() => seats.value.some((seat) => seat.id === me.value.id));
const yourTurn = computed(() => !!playing.value && !!priv.value?.canAct);
const phase = computed(() => (playing.value ? (table.value.phase ?? 'await_roll') : null));
const turnNo = computed(() => Number(table.value.turnNo) || 0);
const round = computed(() => Number(table.value.round) || 0);
const totalRounds = computed(() => Number(table.value.totalRounds) || 6);
const currentSeat = computed<M2dSeat | null>(() => seats.value.find((seat) => seat.id === table.value.turn) ?? null);
const pendingCell = computed<M2dCell | null>(() => {
  const index = table.value.pending;
  return index === undefined ? null : cells.value.find((cell) => cell.index === index) ?? null;
});

const submitting = ref(false);

const cellIcons: Readonly<Record<string, string>> = {
  茶摊: 'coffee',
  花店: 'flower-2',
  点心铺: 'cake-slice',
  二手书店: 'book-open',
  唱片店: 'disc-3',
  照相馆: 'camera',
  钟表铺: 'clock-3',
  剧场: 'theater',
  陶艺坊: 'amphora',
  香料铺: 'flask-conical',
  糖果店: 'candy',
  古着店: 'shirt',
  河畔长椅: 'armchair',
  广场喷泉: 'droplets',
  渡口石阶: 'ship',
};
const kindIcons = { start: 'coffee', property: 'store', event: 'newspaper', rest: 'armchair' };

function cellIcon(cell: M2dCell): string {
  return districtIcons + '#' + (cellIcons[cell.name] ?? kindIcons[cell.kind]);
}

const soundKey = 'parlor.monopoly2d.sound';
const soundEnabled = ref(false);
const sound = createMonopolySound(() => soundEnabled.value);
onBeforeUnmount(sound.dispose);
try {
  soundEnabled.value = localStorage.getItem(soundKey) === 'on';
} catch {
  // 嵌入式或隐私浏览可能禁用本地存储。
}

function toggleSound(): void {
  soundEnabled.value = !soundEnabled.value;
  try {
    localStorage.setItem(soundKey, soundEnabled.value ? 'on' : 'off');
  } catch {
    // 仍可切换当前牌桌的音效。
  }
}

function nameOf(seatId?: string, fallback = '？'): string {
  if (!seatId) return fallback;
  return seats.value.find((seat) => seat.id === seatId)?.name || props.view.names.get(seatId) || fallback;
}
function initial(name: string): string {
  return initialOf(name || '？');
}
function seatIndex(seatId?: string): number {
  const index = seats.value.findIndex((seat) => seat.id === seatId);
  return index < 0 ? 0 : index;
}
function seatClass(seatId?: string): string {
  return 'm2d-p' + (seatIndex(seatId) % 4);
}
function cellGridArea(index: number): string {
  const edge = edgeLength.value;
  const last = edge + 1;
  const offset = index % edge;
  if (index < edge) return `1 / ${1 + offset}`;
  if (index < 2 * edge) return `${1 + offset} / ${last}`;
  if (index < 3 * edge) return `${last} / ${last - offset}`;
  return `${last - offset} / 1`;
}
function cellClass(cell: M2dCell): string[] {
  const classes = ['is-' + cell.kind];
  if (cell.price) classes.push('band-' + Math.min(3, Math.floor((cell.price - 100) / 60)));
  if (cell.index % edgeLength.value === 0) classes.push('is-corner');
  if (me.value && seats.value.some((seat) => seat.id === me.value.id && seat.pos === cell.index)) classes.push('is-here');
  if (playing.value && currentSeat.value?.pos === cell.index) classes.push('is-current');
  if (table.value.pending === cell.index) classes.push('is-pending');
  if (freshRoll.value && table.value.last?.to === cell.index) classes.push('is-landed');
  return classes;
}
function ownerOf(cellIndex: number): string | undefined {
  return (table.value.owners ?? []).find((entry) => entry.cell === cellIndex)?.seat;
}
function tokensAt(cellIndex: number): M2dSeat[] {
  return seats.value.filter((seat) => seat.pos === cellIndex);
}

const lastDie = computed(() => {
  const die = table.value.last?.die;
  return die && Number.isInteger(die) && die >= 1 && die <= 6 ? die : null;
});
// 购买和放弃会更新 last 的结算字段，同一掷骰只播放一次。
const rollKey = computed(() => {
  const last = table.value.last;
  return lastDie.value && last?.seat ? [last.seat, last.from, last.to, lastDie.value].join(':') : '';
});
const freshRoll = ref(false);
const tableId = computed(() => props.view.table.tableId ?? props.view.table.id);
watch([tableId, rollKey], ([id, key], [previousId]) => {
  freshRoll.value = id === previousId && !!key;
});

function isLanding(seat: M2dSeat): boolean {
  return freshRoll.value && table.value.last?.seat === seat.id && table.value.last.to === seat.pos;
}

/* —— 当前状态的一句话 —— */
const phaseText = computed(() => {
  if (ended.value) return '已结束';
  if (!playing.value) return '等人';
  return phase.value === 'await_buy' ? '买地' : '掷骰';
});
const centerHint = computed(() => {
  if (ended.value) return '结算完成';
  if (!playing.value) return '坐满四席后由开桌的人开始';
  if (phase.value === 'await_buy') return `${nameOf(table.value.turn)} 正在决定买不买`;
  return `等 ${nameOf(table.value.turn)} 掷骰`;
});

const lastText = computed(() => {
  const last = table.value.last;
  if (!last) return '';
  const who = nameOf(last.seat);
  const parts: string[] = [];
  if (typeof last.die === 'number') parts.push(`${who} 掷出 ${last.die}`);
  if (typeof last.to === 'number') {
    const cell = cells.value.find((entry) => entry.index === last.to);
    if (cell) parts.push(`走到「${cell.name}」`);
  }
  if (last.bought !== undefined) {
    const cell = cells.value.find((entry) => entry.index === last.bought);
    parts.push(`买下${cell ? `「${cell.name}」` : '地产'}`);
  }
  if (typeof last.rent === 'number' && last.rent > 0) parts.push(`付租 ${last.rent} 给 ${nameOf(last.rentTo)}`);
  if (last.card) parts.push(`${last.card.label} ${last.card.amount >= 0 ? '+' : ''}${last.card.amount}`);
  if (last.auto) parts.push('（托管/超时代掷）');
  return parts.join(' · ');
});

/* —— 结算 —— */
const rankRows = computed(() => {
  const rows = ended.value ? (table.value.ranking ?? priv.value?.ranking ?? []) : [];
  return rows.map((row) => ({
    ...row,
    name: nameOf(row.seat),
    mine: row.seat === me.value.id,
    won: row.rank === 1,
  }));
});

/* —— 动作 —— */
const moves = computed(() => (yourTurn.value ? (priv.value?.moves ?? []) : []));
const canRoll = computed(() => moves.value.includes('roll'));
const canBuy = computed(() => moves.value.includes('buy') && !!priv.value?.pending?.affordable);
const canPass = computed(() => moves.value.includes('pass'));
const buyPending = computed(() => priv.value?.pending ?? null);

function send(move: 'roll' | 'buy' | 'pass'): void {
  if (submitting.value) return;
  const current = priv.value;
  if (!current || !yourTurn.value) return;
  submitting.value = true;
  const playSound = move === 'pass' ? undefined : sound.prepare(move === 'roll' ? rollAudio : buyAudio);
  void props.ctx.act({ type: 'monopoly2d_action', move, turnNo: current.turnNo ?? turnNo.value })
    .then((receipt) => { if (receipt) playSound?.(); })
    .catch(() => { /* 失败提示由发送层给，按钮随后恢复 */ })
    .finally(() => { submitting.value = false; });
}
</script>

<template>
  <section class="panel game-m2d">
    <header class="m2d-head">
      <div class="m2d-title">
        <h2>快局大富翁</h2>
        <p class="m2d-sub">
          <template v-if="playing || ended">
            第 {{ round }}/{{ totalRounds }} 轮 · 第 {{ turnNo }}/{{ totalRounds * 4 }} 手 · {{ phaseText }}
          </template>
          <template v-else>四人坐满开局 · {{ cells.length }} 格 · {{ totalRounds }} 轮 · 只用局内金币</template>
        </p>
      </div>
      <div class="m2d-head-tools">
        <div v-if="playing && table.deadline" class="m2d-clock">
          <span class="m2d-clock-label">{{ nameOf(table.turn) }} 的{{ phase === 'await_buy' ? '购买' : '掷骰' }}时间</span>
          <ClockText :deadline="table.deadline" :server-now="ctx.serverNow" />
        </div>
        <button v-if="seated && !ended" class="m2d-sound" type="button" aria-label="游戏音效" :aria-pressed="soundEnabled"
          :title="soundEnabled ? '关闭音效' : '开启音效'" @click="toggleSound">
          <svg aria-hidden="true"><use :href="districtIcons + (soundEnabled ? '#volume-2' : '#volume-x')" /></svg>
        </button>
      </div>
    </header>

    <div v-if="ended" class="m2d-result" aria-live="polite">
      <div class="m2d-result-head">
        <Icon name="trophy" />
        <strong>{{ table.tie ? '并列第一' : '本局结果' }}</strong>
      </div>
      <ol class="m2d-result-list">
        <li v-for="row in rankRows" :key="row.seat" class="m2d-result-row" :class="{ 'is-me': row.mine, 'is-won': row.won }">
          <span class="m2d-rank">{{ row.rank }}</span>
          <span class="m2d-result-dot m2d-piece" :class="seatClass(row.seat)" aria-hidden="true" />
          <span class="m2d-result-name">{{ row.name }}<em v-if="row.mine">（你）</em></span>
          <span class="m2d-result-num">{{ row.total }}</span>
          <span class="m2d-result-break">金币 {{ row.cash }} + 地产 {{ row.estate }}</span>
        </li>
      </ol>
      <div class="m2d-result-actions">
        <button class="btn primary" type="button" @click="ctx.rematch()">再来一局</button>
        <button class="btn ghost" type="button" @click="ctx.showLobby()">返回客厅</button>
      </div>
    </div>

    <div class="m2d-layout">
      <div
        class="m2d-board"
        :style="{ '--m2d-grid-size': edgeLength + 1 }"
        role="grid"
        aria-label="大富翁棋盘"
      >
        <div
          v-for="cell in cells"
          :key="cell.index"
          class="m2d-cell"
          :class="cellClass(cell)"
          :style="{ gridArea: cellGridArea(cell.index) }"
          role="gridcell"
        >
          <div class="m2d-cell-top">
            <svg class="m2d-cell-icon" aria-hidden="true"><use :href="cellIcon(cell)" /></svg>
            <span v-if="ownerOf(cell.index)" class="m2d-owner" role="img" :class="seatClass(ownerOf(cell.index))"
              :title="'归 ' + nameOf(ownerOf(cell.index))" :aria-label="'归 ' + nameOf(ownerOf(cell.index))">
              {{ initial(nameOf(ownerOf(cell.index))) }}
            </span>
          </div>
          <span class="m2d-cell-name">{{ cell.name }}</span>
          <div class="m2d-cell-foot">
            <span v-if="cell.price" class="m2d-cell-price">{{ cell.price }}</span>
            <span v-else-if="cell.kind === 'start'" class="m2d-cell-price">起点</span>
            <span class="m2d-tokens">
              <span
                v-for="seat in tokensAt(cell.index)"
                :key="seat.id"
                class="m2d-token m2d-piece"
                :class="[seatClass(seat.id), { 'is-turn': seat.id === table.turn, 'is-landing': isLanding(seat) }]"
                role="img"
                :aria-label="seat.name"
                :title="seat.name"
              />
            </span>
          </div>
        </div>

        <div class="m2d-center" aria-hidden="true">
          <img class="m2d-center-art" :src="districtArt" alt="" width="720" height="485" />
          <div class="m2d-center-copy">
            <strong>{{ playing || ended ? '第 ' + round + ' 轮' : '快局' }}</strong>
            <span>{{ centerHint }}</span>
          </div>
        </div>
      </div>

      <aside class="m2d-side">
        <div class="m2d-actions">
          <template v-if="ended">
            <p class="m2d-hint">这一局结束了。再看一局请回客厅开新桌。</p>
          </template>
          <template v-else-if="!seated">
            <p class="m2d-hint">你在观战：能看到所有人的金币和地块，不能操作。</p>
          </template>
          <template v-else-if="canRoll">
            <button class="btn primary" type="button" :disabled="submitting" @click="send('roll')">
              {{ submitting ? '提交中…' : '掷骰' }}
            </button>
            <p class="m2d-hint">掷骰 60 秒；落在无主且买得起的地产，会再给 20 秒决定。</p>
          </template>
          <template v-else-if="buyPending">
            <div class="m2d-buy">
              <div class="m2d-buy-head">
                <strong>{{ buyPending.name }}</strong>
                <span>售价 {{ buyPending.price }} · 每次租金 {{ buyPending.rent }}</span>
              </div>
              <p class="m2d-buy-note">
                买下后剩 {{ buyPending.cashAfter }} 金币<template v-if="!buyPending.affordable">（金币不够，只能放弃）</template>。
              </p>
              <div class="m2d-buy-buttons">
                <button class="btn primary" type="button" :disabled="submitting || !canBuy" @click="send('buy')">
                  {{ submitting ? '提交中…' : '买下 ' + buyPending.price }}
                </button>
                <button class="btn ghost" type="button" :disabled="submitting || !canPass" @click="send('pass')">放弃</button>
              </div>
              <p class="m2d-hint">购买窗 20 秒；到点自动放弃。</p>
            </div>
          </template>
          <template v-else>
            <p class="m2d-hint">
              等 {{ nameOf(table.turn) }}{{ phase === 'await_buy' ? ' 决定买地' : ' 掷骰' }}。
            </p>
          </template>
        </div>

        <p v-if="lastText" class="m2d-last" aria-live="polite">
          <span v-if="lastDie" :key="rollKey" class="m2d-die" :class="{ 'is-fresh': freshRoll }"
            :style="{ '--m2d-die-x': (lastDie - 1) * 20 + '%' }" aria-hidden="true" />
          <span>{{ lastText }}</span>
        </p>

        <div class="m2d-players">
          <div
            v-for="seat in seats"
            :key="seat.id"
            class="m2d-player"
            :class="{ 'is-turn': seat.id === table.turn, 'is-me': seat.id === me.id }"
          >
            <span class="m2d-player-dot m2d-piece" :class="seatClass(seat.id)" aria-hidden="true" />
            <div class="m2d-player-copy">
              <div class="m2d-player-name">
                {{ seat.name }}<em v-if="seat.id === me.id">（你）</em>
              </div>
              <div class="m2d-player-meta">
                {{ seat.cash }} 金币 · {{ (seat.properties || []).length }} 块地<template v-if="seat.estate"> · 估值 {{ seat.estate }}</template>
              </div>
            </div>
            <span v-if="seat.id === table.turn && playing" class="m2d-badge">行动中</span>
          </div>
          <p v-if="!seats.length" class="m2d-empty">等人入座。</p>
        </div>

        <div v-if="me.id && seated" class="m2d-mine">
          <span>你：{{ priv?.cash ?? 0 }} 金币 · {{ (priv?.properties || []).length }} 块地</span>
          <span v-if="priv?.estate">估值 {{ priv.estate }}</span>
        </div>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.game-m2d {
  display: flex;
  flex-direction: column;
  gap: 12px;
  /* 让下面的 @container 按面板自身宽度判断，而不是视口宽度。 */
  container-type: inline-size;
}

.m2d-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.m2d-title h2 {
  margin: 0;
  font-size: 18px;
  letter-spacing: 0.02em;
}
.m2d-sub {
  margin: 2px 0 0;
  color: var(--muted);
  font-size: 12px;
}
.m2d-head-tools {
  display: flex;
  align-items: center;
  gap: 10px;
}
.m2d-sound {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: var(--r-2);
  background: var(--panel);
  color: var(--muted);
  cursor: pointer;
}
.m2d-sound[aria-pressed="true"] {
  color: var(--text);
  border-color: var(--lime);
}
.m2d-sound:focus-visible {
  outline: 2px solid var(--lime);
  outline-offset: 2px;
}
.m2d-sound svg {
  width: 18px;
  height: 18px;
}
.m2d-clock {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  font-size: 11px;
  color: var(--muted);
}
.m2d-clock .clock {
  color: var(--lime);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.m2d-layout {
  display: grid;
  /* 侧栏跟着可用宽度收放：右侧聊天抽屉打开时，视口仍是 1280，但这一栏只剩 600 多，
     写死 264px 会把玩家列表和掷骰按钮挤出可视区。 */
  grid-template-columns: minmax(0, 1fr) clamp(196px, 28%, 264px);
  gap: 14px;
  align-items: start;
  /* 超宽屏（比如 2548）上棋盘受高度限制不再变宽，不封顶就会在棋盘和侧栏之间留一大片空。 */
  width: 100%;
  max-width: 1180px;
  margin-inline: auto;
}

.m2d-board {
  position: relative;
  container: m2d-board / inline-size;
  display: grid;
  grid-template-columns: repeat(var(--m2d-grid-size), minmax(0, 1fr));
  grid-template-rows: repeat(var(--m2d-grid-size), minmax(0, 1fr));
  gap: 2px;
  aspect-ratio: 1 / 1;
  width: min(100%, max(320px, calc(100dvh - 360px)));
  /* 两行地名、一行价格，以及挤在同一格的四枚棋子。 */
  min-height: calc(76px * var(--m2d-grid-size) + 22px);
  margin-inline: auto;
  padding: 4px;
  border: 1px solid var(--line);
  border-radius: var(--r-4);
  background: var(--panel-2);
}
.m2d-cell {
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr);
  align-content: start;
  gap: 2px;
  min-width: 0;
  min-height: 0;
  padding: 4px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--r-1);
  background: color-mix(in srgb, var(--panel) 94%, var(--tile-ink) 6%);
  --tile-ink: #c39665;
}
.m2d-cell.is-corner {
  background: color-mix(in srgb, var(--panel) 82%, var(--lime) 18%);
}
.m2d-cell.is-event {
  border-style: dashed;
  --tile-ink: #c8a666;
}
.m2d-cell.is-rest { --tile-ink: #92ab78; }
.m2d-cell.is-start { --tile-ink: #d48955; }
.m2d-cell.is-property { border-left: 3px solid var(--tile-ink); }
.m2d-cell.band-0 { --tile-ink: #7bbbc2; }
.m2d-cell.band-1 { --tile-ink: #ce947f; }
.m2d-cell.band-2 { --tile-ink: #aca1cc; }
.m2d-cell.band-3 { --tile-ink: #cfb674; }
.m2d-cell.is-here {
  border-color: var(--lime);
  box-shadow: inset 0 0 0 1px var(--lime);
}
.m2d-cell.is-pending {
  border-color: var(--lime);
  background: color-mix(in srgb, var(--panel) 70%, var(--lime) 30%);
}

.m2d-cell-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  min-width: 0;
  gap: 2px;
}
.m2d-cell-icon {
  flex: 0 0 auto;
  width: 17px;
  height: 17px;
  color: color-mix(in srgb, var(--text) 58%, var(--tile-ink));
}
.m2d-cell-name {
  font-size: 12px;
  line-height: 1.2;
  color: var(--text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.m2d-cell-foot {
  align-self: end;
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 1px 3px;
  min-width: 0;
}
.m2d-cell-price {
  font-size: 10px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.m2d-tokens {
  display: flex;
  flex-wrap: wrap;
  gap: 1px;
  justify-content: flex-end;
}
.m2d-tokens:empty {
  display: none;
}
.m2d-piece {
  background-image: url('../../assets/monopoly-neighborhood/monopoly-pieces.webp');
  background-size: 400% 100%;
  background-position: var(--piece-x) center;
  background-repeat: no-repeat;
}
.m2d-token {
  flex: 0 0 auto;
  width: 15px;
  height: 15px;
  border-radius: var(--r-1);
}
.m2d-token.is-turn {
  outline: 1px solid var(--lime);
  outline-offset: -1px;
}
.m2d-owner {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
  border-radius: var(--r-1);
  display: grid;
  place-items: center;
  font-size: 9px;
  font-weight: 700;
  color: #14180f;
  background: var(--seat-color);
}

.m2d-center {
  grid-area: 2 / 2 / var(--m2d-grid-size) / var(--m2d-grid-size);
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: clamp(6px, 2cqi, 14px);
  padding: clamp(6px, 2cqi, 16px);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--line) 70%, #ba9b6c);
  border-radius: var(--r-2);
  background: radial-gradient(ellipse at 52% 43%, color-mix(in srgb, var(--panel) 84%, #bd9b61), var(--panel-2) 85%);
  color: var(--text);
  text-align: center;
}
.m2d-center-art {
  display: block;
  width: min(100%, 470px);
  min-height: 0;
  max-height: 75%;
  height: auto;
  object-fit: contain;
  filter: drop-shadow(0 8px 12px #46342136);
}
.m2d-center-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.m2d-center-copy strong {
  font-size: 13px;
  letter-spacing: 0.04em;
}
.m2d-center-copy span {
  font-size: 11px;
  color: var(--muted);
}

.m2d-side {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.m2d-players {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.m2d-player {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border: 1px solid var(--line);
  border-radius: var(--r-2);
  background: var(--panel);
}
.m2d-player.is-turn {
  border-color: var(--lime);
}
.m2d-player.is-me {
  background: color-mix(in srgb, var(--panel) 88%, var(--lime) 12%);
}
.m2d-player-dot {
  flex: 0 0 auto;
  width: 23px;
  height: 23px;
}
.m2d-player-copy {
  min-width: 0;
  flex: 1;
}
.m2d-player-name {
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.m2d-player-name em {
  font-style: normal;
  color: var(--muted);
}
.m2d-player-meta {
  font-size: 10px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.m2d-badge {
  flex: 0 0 auto;
  font-size: 9px;
  padding: 1px 5px;
  border-radius: var(--r-pill);
  background: var(--lime);
  color: var(--lime-ink);
}
.m2d-empty {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}

.m2d-last {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  padding: 7px 8px;
  border-radius: var(--r-2);
  border: 1px dashed var(--line);
  font-size: 11px;
  color: var(--muted);
  line-height: 1.4;
}

.m2d-die {
  display: block;
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  background: url('../../assets/monopoly-neighborhood/monopoly-dice.webp') var(--m2d-die-x) center / 600% 100% no-repeat;
}
.m2d-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.m2d-hint {
  margin: 0;
  font-size: 11px;
  color: var(--muted);
  line-height: 1.4;
}
.m2d-buy {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: var(--r-2);
  border: 1px solid var(--line);
  background: var(--panel);
}
.m2d-buy-head {
  flex-wrap: wrap;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.m2d-buy-head span {
  font-size: 10px;
  color: var(--muted);
}
.m2d-buy-note {
  margin: 0;
  font-size: 11px;
  color: var(--muted);
}
.m2d-buy-buttons {
  display: flex;
  gap: 6px;
}
.m2d-buy-buttons .btn {
  flex: 1;
}

.m2d-mine {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--line);
  font-size: 11px;
  color: var(--muted);
}

.m2d-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--lime);
  border-radius: var(--r-4);
  background: color-mix(in srgb, var(--panel) 90%, var(--lime) 10%);
}
.m2d-result-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.m2d-result-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.m2d-result-row {
  display: grid;
  grid-template-columns: 22px 24px minmax(0, 1fr) auto;
  grid-template-areas:
    'rank dot name total'
    'rank dot break break';
  column-gap: 8px;
  align-items: center;
  padding: 5px 6px;
  border-radius: var(--r-2);
  background: color-mix(in srgb, var(--panel) 94%, transparent);
}
.m2d-result-row.is-won {
  border: 1px solid var(--lime);
}
.m2d-result-row.is-me {
  background: color-mix(in srgb, var(--panel) 84%, var(--lime) 16%);
}
.m2d-rank {
  grid-area: rank;
  font-size: 12px;
  color: var(--muted);
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.m2d-result-dot {
  grid-area: dot;
  width: 22px;
  height: 22px;
}
.m2d-result-name {
  grid-area: name;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.m2d-result-name em {
  font-style: normal;
  color: var(--muted);
}
.m2d-result-num {
  grid-area: total;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.m2d-result-break {
  grid-area: break;
  font-size: 10px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

/* 棋子图形和地产归属共同跟随席位顺序。 */
.m2d-p0 { --seat-color: #d9f87d; --piece-x: 0%; }
.m2d-p1 { --seat-color: #7dd3fc; --piece-x: calc(100% / 3); }
.m2d-p2 { --seat-color: #fca5a5; --piece-x: calc(200% / 3); }
.m2d-p3 { --seat-color: #c4b5fd; --piece-x: 100%; }

/* 窄牌桌把当前动作放在棋盘上方，方便拇指点按。 */
@container (max-width: 600px) {
  .m2d-layout {
    display: flex;
    flex-direction: column;
    align-items: stretch;
  }
  .m2d-side {
    display: contents;
  }
  .m2d-actions {
    order: -2;
  }
  .m2d-last {
    order: -1;
  }
}

@container m2d-board (max-width: 560px) {
  .m2d-cell {
    padding: 2px;
    gap: 1px;
  }
  .m2d-cell-name {
    font-size: 10px;
  }
  .m2d-cell-icon {
    width: 13px;
    height: 13px;
  }
  .m2d-cell-foot {
    display: grid;
    justify-items: start;
  }
  .m2d-cell-price {
    font-size: 9px;
    line-height: 1.1;
  }
  .m2d-tokens {
    justify-content: start;
  }
  .m2d-token,
  .m2d-owner {
    width: 10px;
    height: 10px;
  }
  .m2d-owner {
    font-size: 7px;
  }
}

.m2d-cell.is-current {
  box-shadow: inset 0 0 0 2px var(--accent, #a96938);
}

@media (prefers-reduced-motion: no-preference) {
  .m2d-cell.is-here,
  .m2d-player.is-turn {
    transition: border-color 160ms ease, box-shadow 160ms ease;
  }
  .m2d-die.is-fresh { animation: m2d-toss 380ms ease-out both; }
  .m2d-token.is-landing { animation: m2d-land 320ms ease-out both; }
  .m2d-cell.is-landed { animation: m2d-arrival 500ms ease-out; }
}
@keyframes m2d-toss {
  from { transform: translateY(-4px) rotate(-19deg) scale(0.85); }
  60% { transform: translateY(1px) rotate(7deg) scale(1.08); }
  to { transform: none; }
}
@keyframes m2d-land {
  from { transform: translateY(-5px) scale(0.82); }
  70% { transform: scale(1.16); }
  to { transform: none; }
}
@keyframes m2d-arrival {
  from { border-color: var(--lime); }
}
</style>
