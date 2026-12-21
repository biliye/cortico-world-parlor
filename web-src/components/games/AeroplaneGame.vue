<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import {
  AEROPLANE_RULES, COLOURS, FINISH, HANGAR, HOME_START, PLANES_PER_SEAT, destination, legalMoves, positionText, trackIndex, visitCollisions,
  type AeroplaneMove, type AeroplaneSeat,
} from '../../../src/protocol/games/aeroplane-rules.ts';
import type { GameCtx, GameView } from '../../lib/game-types.ts';

const props = defineProps<{ view: GameView; ctx: GameCtx }>();

type Point = [number, number];
type Seat = AeroplaneSeat & { colour: number };
type Token = { key: string; seat: Seat; number: number };
type Flight = { key: string; colour: number; number: number; route: Point[]; duration: number; delay: number; stacked?: boolean };
const colours = COLOURS.map((name, id) => ({ name, id, className: `colour-${id}` }));
const headings = ['→', '↓', '←', '↑'];
const quarter: Point[] = [[1, 6], [2, 6], [3, 6], [4, 6], [5, 6], [6, 5], [6, 4], [6, 3], [6, 2], [6, 1], [6, 0], [7, 0], [8, 0]];
const hangars: Point[] = [[0, 0], [9, 0], [9, 9], [0, 9]];
const diePips = [[], [5], [1, 9], [1, 5, 9], [1, 3, 7, 9], [1, 3, 5, 7, 9], [1, 3, 4, 6, 7, 9]];

function rotate([x, y]: Point, colour: number): Point {
  for (let turn = 0; turn < colour; turn += 1) [x, y] = [14 - y, x];
  return [x, y];
}

const circuit = colours.flatMap(colour => quarter.map(point => rotate(point, colour.id)));
const cells = circuit.map((point, index) => ({
  point, className: colours[index % colours.length].className,
  mark: index % quarter.length === 0 ? headings[index / quarter.length] : '',
}));
const lanes = colours.flatMap(colour => Array.from({ length: FINISH - HOME_START + 1 }, (_, index) => ({
  point: rotate([index + 1, 7], colour.id), className: colour.className,
  mark: index === FINISH - HOME_START ? '✦' : '',
})));

function grid([x, y]: Point, span = 1) {
  return { gridColumn: `${x + 1} / span ${span}`, gridRow: `${y + 1} / span ${span}` };
}

function pointFor(colour: number, progress: number, plane: number): Point {
  if (progress === HANGAR) return rotate([2 + plane % 2, 2 + Math.floor(plane / 2)], colour);
  if (progress >= HOME_START) return rotate([progress - HOME_START + 1, 7], colour);
  return circuit[trackIndex(colour, progress)];
}

function planeStacks(seats: readonly Seat[]) {
  const groups = new Map<string, { point: Point; tokens: Token[] }>();
  for (const seat of seats) {
    if (seat.resigned) continue;
    seat.planes.forEach((progress, index) => {
      const point = pointFor(seat.colour, progress, index);
      const cell = point.join(',');
      const group = groups.get(cell) ?? { point, tokens: [] };
      group.tokens.push({ key: `${seat.id}-${index}`, seat, number: index + 1 });
      groups.set(cell, group);
    });
  }
  return groups;
}

const table = computed(() => props.view.table as Omit<GameView['table'], 'seats'> & {
  seats?: Seat[];
  winners?: string[];
  endReason?: 'resign';
  last?: { seat: string; text: string; die: number } | null;
  phase?: 'await_roll' | 'await_move';
  die?: number | null;
});
const seats = computed(() => table.value.seats ?? []);
const mySeat = computed(() => seats.value.find(seat => seat.id === props.view.me.id));
const flyingSeats = computed(() => seats.value.filter(seat => !seat.resigned));
const turn = computed(() => seats.value.find(seat => seat.id === table.value.turn));
const winner = computed(() => seats.value.find(seat => table.value.winners?.includes(seat.id)));
const yours = computed(() => table.value.status === 'playing' && !table.value.frozen
  && !!mySeat.value && props.view.priv?.yourTurn === true && turn.value?.id === mySeat.value.id);
const last = computed(() => table.value.last);
const previousRoll = computed(() => table.value.phase === 'await_roll' && last.value);
const die = computed(() => Number(table.value.die ?? last.value?.die ?? 0));
const pips = computed(() => diePips[die.value] ?? []);
const colourClass = computed(() => {
  const seat = winner.value ?? turn.value;
  return seat ? colours[seat.colour].className : '';
});
const moves = computed(() => yours.value && table.value.phase === 'await_move' ? (props.view.priv?.moves as AeroplaneMove[] ?? []) : []);
const canRoll = computed(() => yours.value && table.value.phase === 'await_roll');
const busy = ref(false);
const preview = ref<number | null>(null);
watch(moves, () => { preview.value = null; });

const flightControl = ref<HTMLElement | null>(null);
const flightControlHeight = ref(0);
const flightLayer = ref<HTMLDivElement | null>(null);
const flights = shallowRef<Flight[]>([]);
const flyingKeys = computed(() => new Set(flights.value.map(flight => flight.key)));

function flightRoute(colour: number, plane: number, from: number, to: number, die: number, jumped: boolean): Point[] {
  const route = [pointFor(colour, from, plane)];
  if (from !== HANGAR) {
    for (let step = 1; step < die + Number(jumped); step++) {
      const progress = from + step;
      route.push(pointFor(colour, Math.min(progress, 2 * FINISH - progress), plane));
    }
  }
  route.push(pointFor(colour, to, plane));
  if (route.length === 2) {
    const [[x1, y1], [x2, y2]] = route;
    route.splice(1, 0, [(x1 + x2) / 2, (y1 + y2) / 2 - .25]);
  }
  return route;
}

watch(table, (current, previous) => {
  if ((current.id ?? current.tableId) !== (previous.id ?? previous.tableId) || current.frozen) {
    flights.value = [];
    return;
  }
  if (current.revision === previous.revision) return;
  const gap = (current.revision ?? -1) - (previous.revision ?? -1);
  const currentSeats = current.seats ?? [];
  const lastAction = current.last;
  // Parent polling only receives public snapshots and can group one move with a roll.
  const rollThenMove = gap === 2 && previous.phase === 'await_roll' && current.phase !== 'await_move';
  let moveThenRoll = false;
  if (gap === 2 && previous.phase === 'await_move' && lastAction) {
    const roller = currentSeats.findIndex(seat => seat.id === lastAction.seat && !seat.resigned);
    // A roll with no legal moves passes immediately. A move returning to its own cell is still legal.
    moveThenRoll = roller >= 0 && (current.phase === 'await_move'
      || (current.phase === 'await_roll' && legalMoves(currentSeats, roller, lastAction.die).length === 0));
  }
  const die = previous.phase === 'await_move' ? previous.die : lastAction?.die;
  if (previous.status !== 'playing' || (gap !== 1 && !rollThenMove && !moveThenRoll)
    || typeof die !== 'number' || (!moveThenRoll && lastAction?.seat !== previous.turn)
    || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    flights.value = [];
    return;
  }
  const previousSeats = previous.seats ?? [];
  if (currentSeats.some(seat => seat.resigned && !previousSeats.find(entry => entry.id === seat.id)?.resigned)) {
    flights.value = [];
    return;
  }
  const changes = currentSeats.flatMap(seat => {
    const before = previousSeats.find(entry => entry.id === seat.id);
    if (!before || seat.resigned || before.colour !== seat.colour) return [];
    return seat.planes.flatMap((to, plane) => {
      const from = before.planes[plane];
      return from === to ? [] : [{ seat, plane, from, to }];
    });
  });
  const landings = changes.filter(change => change.to !== HANGAR);
  if (landings.length !== 1) {
    if (changes.length || gap > 1) flights.value = [];
    return;
  }
  const { seat, plane, from, to } = landings[0];
  const move = destination(from, die, seat.colour);
  if (seat.id !== previous.turn || !move || move.to !== to) {
    flights.value = [];
    return;
  }
  if (rollThenMove) {
    // Consecutive automatic moves can share a turn only after a six.
    const bonus = destination(from, 6, seat.colour);
    if (bonus && bonus.to !== from && destination(bonus.to, die, seat.colour)?.to === to) {
      flights.value = [];
      return;
    }
  }
  const captures = changes.filter(change => change.to === HANGAR);
  const expected = new Set<string>();
  visitCollisions(previousSeats, previousSeats.findIndex(entry => entry.id === seat.id), to,
    (opponent, index) => expected.add(`${opponent.id}-${index}`));
  if (captures.length !== expected.size || captures.some(({ seat, plane }) => !expected.has(`${seat.id}-${plane}`))) {
    flights.value = [];
    return;
  }
  const duration = from === HANGAR ? 430 : Math.min(680, 300 + die * 42 + (move.jumped ? 90 : 0));
  flightControlHeight.value = flightControl.value?.getBoundingClientRect().height ?? 0;
  const previousStacks = planeStacks(previousSeats);
  flights.value = [{
    key: `${seat.id}-${plane}`, colour: seat.colour, number: plane + 1, duration, delay: 0,
    route: flightRoute(seat.colour, plane, from, to, die, move.jumped),
  }, ...captures.map(({ seat, plane, from, to }, index) => {
    const key = `${seat.id}-${plane}`;
    const route = flightRoute(seat.colour, plane, from, to, 1, false);
    const [x, y] = route[0];
    const stack = previousStacks.get(route[0].join(','));
    const slot = stack && stack.tokens.length > 1 ? stack.tokens.findIndex(token => token.key === key) : -1;
    if (slot >= 0) route[0] = [x + (slot % 2 - .5) / 2, y + (Math.floor(slot / 2) - .5) / 2];
    return { key, colour: seat.colour, number: plane + 1, route, duration: 290, delay: duration + index * 32, stacked: slot >= 0 };
  })];
});

watch(flights, (active, _previous, onCleanup) => {
  const travellers = flightLayer.value?.querySelectorAll<HTMLElement>('.flight-traveller');
  if (!active.length || !travellers) return;
  const animations = active.map(({ route, duration, delay, stacked }, index) =>
    travellers[index].animate(route.map(([x, y], step) => {
      const landed = step === route.length - 1;
      const fullSize = stacked ? .86 / .5 : 1;
      const size = step === 0 ? 1 : fullSize * (landed ? 1 : 1.15);
      return { transform: `translate(${x * 100}%, ${y * 100}%) scale(${size})` };
    }), { duration, delay, easing: 'cubic-bezier(.28,.08,.22,1)', fill: 'both' }),
  );
  onCleanup(() => { animations.forEach(animation => animation.cancel()); });
  void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
    if (flights.value === active) flights.value = [];
  });
}, { flush: 'post' });

const heading = computed(() => {
  if (winner.value) return winner.value.id === mySeat.value?.id ? '你赢得本局' : `${winner.value.name} 赢得本局`;
  if (table.value.frozen) return '牌桌已暂停';
  if (yours.value) return canRoll.value ? '轮到你掷骰' : `掷出 ${die.value} 点，选择飞机`;
  if (turn.value) return table.value.phase === 'await_move' ? `${turn.value.name} 掷出 ${die.value} 点，正在选飞机` : `等待 ${turn.value.name} 掷骰`;
  return '飞行棋';
});

const turnDetail = computed(() => {
  if (winner.value) return table.value.endReason === 'resign' ? '其余玩家已认输。' : '四架飞机全部抵达终点。';
  if (mySeat.value?.resigned) return '你已认输，可以继续观战。';
  if (table.value.frozen || table.value.phase !== 'await_move') return last.value?.text ?? '掷出 6 点即可起飞。';
  return '';
});

const stacks = computed(() => planeStacks(seats.value));

const target = computed(() => {
  const move = moves.value.find(entry => entry.plane === preview.value);
  return move && mySeat.value ? pointFor(mySeat.value.colour, move.to, move.plane - 1) : null;
});

function canFly(token: Token): boolean {
  return token.seat.id === mySeat.value?.id && moves.value.some(move => move.plane === token.number);
}

function finished(seat: Seat): number { return seat.planes.filter(progress => progress === FINISH).length; }

async function submit(action: 'roll' | 'move' | 'resign', plane?: number): Promise<void> {
  if (busy.value || !yours.value) return;
  if (action === 'roll' && !canRoll.value) return;
  if (action === 'move' && !moves.value.some(move => move.plane === plane)) return;
  busy.value = true;
  preview.value = null;
  try {
    await props.ctx.act({ type: 'aeroplane_action', action, ...(plane === undefined ? {} : { plane }) });
  } finally {
    busy.value = false;
  }
}

function resign(): void {
  if (!yours.value || busy.value) return;
  const message = flyingSeats.value.length === 2
    ? '认输后对手赢得本局。确定认输吗？'
    : '认输后你的飞机会退出本局，其余玩家继续。确定认输吗？';
  if (window.confirm(message)) void submit('resign');
}
</script>

<template>
  <section class="aeroplane-layout">
    <section ref="flightControl" class="flight-control" :class="[colourClass, { 'your-turn': yours }]"
      :style="flights.length ? { '--flight-control-min-height': `${flightControlHeight}px` } : undefined" aria-label="飞行棋回合">
      <div v-if="!winner" class="flight-roll">
        <div class="flight-dice" :class="{ 'fresh-roll': table.phase === 'await_move' }"
          :key="table.phase === 'await_move' ? table.revision : 'idle'"
          role="img" :aria-label="pips.length ? `${previousRoll ? '上一掷 ' : '掷出 '}${die} 点` : '尚未掷骰'">
          <i v-for="pip in pips" :key="pip" :style="{ gridArea: `pip-${pip}` }" aria-hidden="true" />
          <span v-if="!pips.length" aria-hidden="true">–</span>
        </div>
        <small v-if="previousRoll" aria-hidden="true">上一掷</small>
      </div>
      <div v-else class="flight-result" aria-hidden="true">✦</div>
      <div class="flight-turn" role="status">
        <strong>{{ heading }}</strong>
        <span v-if="turnDetail">{{ turnDetail }}</span>
      </div>
      <button v-if="canRoll" type="button" class="btn primary flight-action" :disabled="busy" @click="submit('roll')">掷骰</button>
      <div v-if="moves.length" class="flight-moves">
        <button v-for="move in moves" :key="move.plane" type="button" class="btn ghost flight-move" :disabled="busy"
          @click="submit('move', move.plane)" @pointerenter="preview = move.plane" @pointerleave="preview = null"
          @focus="preview = move.plane" @blur="preview = null">
          <b>{{ move.plane }} 号机</b>
          <span>{{ move.from === HANGAR ? '起飞' : positionText(move.to) }}{{ move.captures ? ` · 撞 ${move.captures} 架` : '' }}</span>
        </button>
      </div>
      <button v-if="yours" type="button" class="link flight-resign" :disabled="busy" @click="resign">认输</button>
      <button v-if="winner && mySeat" type="button" class="btn primary flight-action" @click="ctx.rematch()">再来一局</button>
    </section>

    <div class="flight-frame">
      <div class="flight-board" role="group" aria-label="飞行棋棋盘">
        <div v-for="colour in colours" :key="colour.id" class="hangar" :class="colour.className"
          :style="grid(hangars[colour.id], 6)" aria-hidden="true">
          <span>{{ colour.name }}</span>
        </div>
        <template v-for="colour in colours" :key="`parking-${colour.id}`">
          <div v-for="plane in PLANES_PER_SEAT" :key="plane" class="parking" :class="colour.className"
            :style="grid(pointFor(colour.id, HANGAR, plane - 1))" aria-hidden="true" />
        </template>
        <div v-for="cell in cells" :key="cell.point.join(',')" class="track" :class="[cell.className, { runway: cell.mark }]"
          :style="grid(cell.point)" aria-hidden="true">{{ cell.mark }}</div>
        <div v-for="cell in lanes" :key="cell.point.join(',')" class="lane" :class="[cell.className, { arrival: cell.mark }]"
          :style="grid(cell.point)" aria-hidden="true">{{ cell.mark }}</div>
        <div class="hub" :style="grid([7, 7])" aria-hidden="true"><i /></div>
        <div v-if="target" class="flight-target" :style="grid(target)" aria-hidden="true" />
        <div v-for="[cell, stack] in stacks" :key="cell" class="plane-stack"
          :class="{ stacked: stack.tokens.length > 1 }" :style="grid(stack.point)">
          <template v-for="token in stack.tokens" :key="token.key">
            <button v-if="canFly(token)" type="button" class="plane flyable"
              :class="[colours[token.seat.colour].className, { 'in-flight': flyingKeys.has(token.key) }]"
              :aria-label="`飞 ${token.number} 号机`" :disabled="busy" tabindex="-1"
              @click="submit('move', token.number)" @pointerenter="preview = token.number" @pointerleave="preview = null">
              <span>{{ token.number }}</span>
            </button>
            <span v-else class="plane" :class="[colours[token.seat.colour].className, { 'in-flight': flyingKeys.has(token.key) }]"
              :title="`${token.seat.name}的 ${token.number} 号机`"><span>{{ token.number }}</span></span>
          </template>
        </div>
        <div ref="flightLayer" class="flight-layer" aria-hidden="true">
          <template v-if="flights.length">
            <svg class="flight-trail" :class="colours[flights[0].colour].className" viewBox="0 0 15 15"
              :style="{ animationDuration: `${flights[0].duration}ms` }">
              <polyline :points="flights[0].route.map(([x, y]) => `${x + .5},${y + .5}`).join(' ')" />
            </svg>
            <div v-for="flight in flights" :key="flight.key" class="flight-traveller"
              :class="[colours[flight.colour].className, { stacked: flight.stacked }]">
              <span class="plane"><span>{{ flight.number }}</span></span>
            </div>
          </template>
        </div>
      </div>
    </div>

    <section class="flight-roster" aria-label="玩家与抵达进度">
      <ul class="flight-seats">
        <li v-for="seat in seats" :key="seat.id" :class="[colours[seat.colour].className, {
          current: turn?.id === seat.id && !table.frozen, resigned: seat.resigned,
        }]">
          <span class="seat-emblem" :title="colours[seat.colour].name" aria-hidden="true"><i /></span>
          <div class="seat-entry">
            <strong>{{ seat.name }}<small v-if="mySeat?.id === seat.id">你</small></strong>
            <span v-if="seat.resigned" class="seat-count">已认输</span>
            <div v-else class="seat-progress">
              <span class="seat-segments" aria-hidden="true">
                <i v-for="slot in PLANES_PER_SEAT" :key="slot" :class="{ landed: slot <= finished(seat) }" />
              </span>
              <span class="seat-count">{{ finished(seat) }}/{{ PLANES_PER_SEAT }} 抵达</span>
            </div>
          </div>
        </li>
      </ul>
      <details class="flight-rules">
        <summary>飞行规则</summary>
        <ul><li v-for="rule in AEROPLANE_RULES" :key="rule">{{ rule }}</li></ul>
      </details>
    </section>
  </section>
</template>

<style scoped>
.aeroplane-layout {
  --flight-ink: #243c53;
  --flight-tint: #d9e4ee;
  --flight-pale: #f0f5f9;
  display: grid;
  grid-template-columns: minmax(0, 570px) minmax(226px, 292px);
  grid-template-areas: "board control" "board roster" "board .";
  grid-template-rows: auto auto 1fr;
  align-items: start;
  justify-content: center;
  gap: 12px clamp(12px, 2vw, 22px);
  width: 100%;
  margin-inline: auto;
}

.colour-0 { --flight-ink: #983b3b; --flight-token: #b94444; --flight-tint: #f3c3bb; --flight-pale: #fbe6e1; }
.colour-1 { --flight-ink: #215d8e; --flight-token: #236a9e; --flight-tint: #beddf1; --flight-pale: #e2f0fa; }
.colour-2 { --flight-ink: #21634f; --flight-token: #24765d; --flight-tint: #b8ddcc; --flight-pale: #e0f1e8; }
.colour-3 { --flight-ink: #78500b; --flight-token: #8c5b0b; --flight-tint: #f2d697; --flight-pale: #fbefd0; }

.flight-frame {
  grid-area: board;
  min-width: 0;
  padding: clamp(7px, 1.5vw, 14px);
  border: 1px solid #805642;
  border-radius: var(--r-4);
  background: linear-gradient(145deg, #a37255, #674332);
  box-shadow: 0 4px 0 #4b3228, 0 12px 24px #51322435;
}

.flight-board {
  position: relative;
  isolation: isolate;
  display: grid;
  grid-template: repeat(15, minmax(0, 1fr)) / repeat(15, minmax(0, 1fr));
  width: 100%;
  aspect-ratio: 1;
  container-type: inline-size;
  border-radius: var(--r-2);
  overflow: hidden;
  background-color: #faf1dd;
  background-image: linear-gradient(#ac895522 1px, transparent 1px), linear-gradient(90deg, #ac895522 1px, transparent 1px);
  background-size: calc(100% / 15) calc(100% / 15);
  box-shadow: inset 0 0 0 1px #8b633958, inset 0 0 24px #aa793b26;
}

.hangar {
  position: relative;
  display: grid;
  justify-items: center;
  align-content: start;
  margin: 5.5%;
  padding-block-start: 9%;
  overflow: hidden;
  border-radius: 10%;
  border: 1px solid color-mix(in srgb, var(--flight-ink) 65%, var(--flight-tint));
  background: linear-gradient(145deg, var(--flight-pale), var(--flight-tint));
  box-shadow: inset 0 0 0 3px #fff6;
  color: var(--flight-ink);
  font-size: clamp(11px, 3.1cqi, 17px);
  font-weight: 800;
  letter-spacing: .12em;
}

.hangar::before {
  content: '';
  position: absolute;
  inset: auto 12% 10%;
  height: 5%;
  border-block: 1px solid currentColor;
  background: repeating-linear-gradient(125deg, currentColor 0 3px, transparent 3px 8px);
  opacity: .35;
}

.parking {
  margin: 5%;
  border-radius: 24%;
  border: 1px dashed color-mix(in srgb, var(--flight-ink) 60%, transparent);
  background: #fff5;
}

.track, .lane, .hub {
  display: grid;
  place-items: center;
  margin: 1px;
  border-radius: 18%;
  color: var(--flight-ink);
  font-size: clamp(10px, 4cqi, 22px);
  font-weight: 800;
  line-height: 1;
}

.track {
  background: linear-gradient(150deg, var(--flight-pale), var(--flight-tint) 73%);
  box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--flight-ink) 32%, transparent);
}
.track.runway, .lane.arrival, .hub { background: var(--flight-ink); color: #fff; }
.track.runway { box-shadow: inset 0 0 0 1px #fff7; }
.lane { background: var(--flight-tint); border: 1px solid color-mix(in srgb, var(--flight-ink) 37%, var(--flight-tint)); }
.hub {
  background: #674634;
  color: #f7deb0;
  border-radius: var(--r-round);
  border: 1px solid #75543b;
  box-shadow: inset 0 0 0 2px #f7deb059;
}
.hub i {
  width: 72%;
  aspect-ratio: 1;
  background: currentColor;
  clip-path: polygon(50% 0, 61% 39%, 100% 50%, 61% 61%, 50% 100%, 39% 61%, 0 50%, 39% 39%);
}

.plane-stack {
  z-index: 3;
  display: grid;
  place-items: center;
  min-width: 0;
  min-height: 0;
  pointer-events: none;
}

.plane-stack.stacked { grid-template: repeat(2, minmax(0, 1fr)) / repeat(2, minmax(0, 1fr)); }

.plane {
  position: relative;
  display: grid;
  place-items: center;
  width: 86%;
  aspect-ratio: 1;
  padding: 0;
  border: 1px solid #fff9;
  border-radius: 26%;
  background: linear-gradient(145deg, var(--flight-token), var(--flight-ink));
  color: #fff;
  box-shadow: 0 2px 3px #50352060, inset 0 1px 0 #fff3;
  font: inherit;
  font-size: clamp(8px, 2cqi, 11px);
  font-weight: 800;
  line-height: 1;
}

.plane::before, .seat-emblem i {
  background: currentColor;
  mask: url('../../assets/aeroplane-token.svg') center / contain no-repeat;
}

.plane::before {
  content: '';
  position: absolute;
  inset: 4% 13% 17% 3%;
  transform: rotate(-42deg);
}

.plane > span {
  position: absolute;
  right: -1px;
  bottom: -1px;
  display: grid;
  place-items: center;
  width: 50%;
  min-width: 9px;
  aspect-ratio: 1;
  border-radius: 65% 0 28% 0;
  background: #fff4db;
  color: var(--flight-ink);
}

.stacked .plane { width: 100%; font-size: clamp(7px, 2cqi, 11px); }
.stacked .plane::before { display: none; }
.stacked .plane > span { position: static; width: auto; min-width: 0; aspect-ratio: auto; background: transparent; color: inherit; }
.plane.in-flight { visibility: hidden; }

.flight-layer {
  position: absolute;
  inset: 0;
  z-index: 4;
  pointer-events: none;
}

.flight-traveller {
  position: absolute;
  top: 0;
  left: 0;
  display: grid;
  place-items: center;
  width: calc(100% / 15);
  height: calc(100% / 15);
}
.flight-traveller .plane { filter: drop-shadow(0 3px 3px #51322460); }
.flight-traveller.stacked .plane { width: 50%; }
.flight-trail {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  fill: none;
  stroke: var(--flight-ink);
  stroke-width: .095;
  stroke-dasharray: .18 .16;
  stroke-linecap: round;
  animation: flight-trail-fade ease-out both;
}
@keyframes flight-trail-fade {
  0%, 14% { opacity: 0; }
  35% { opacity: .75; }
  100% { opacity: 0; }
}

.flyable {
  pointer-events: auto;
  cursor: pointer;
  outline: 1px solid #193345;
  box-shadow: 0 0 0 2px #fff, 0 0 0 3px #193345;
}

.flyable:disabled { cursor: wait; opacity: .7; }
.flyable:hover, .flyable:focus-visible { z-index: 1; filter: brightness(1.16); }
.flyable:active:not(:disabled) { transform: scale(.94); }

.flight-target {
  z-index: 2;
  margin: 1px;
  border: 2px solid #263f52;
  border-radius: 25%;
  background: #ffffff40;
  box-shadow: 0 0 0 2px #fff;
  pointer-events: none;
}

.flight-control, .flight-roster { min-width: 0; color: #24394a; }
.flight-control {
  grid-area: control;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 10px 13px;
  padding: 15px;
  border: 1px solid #d5dfe6;
  border-top: 3px solid var(--flight-ink);
  border-radius: var(--r-4);
  background: #fcfdff;
  box-shadow: 0 3px 12px #233b5012;
}

.flight-control.your-turn { background: linear-gradient(145deg, var(--flight-pale), #fcfdff 72%); }
.flight-roll { display: grid; justify-items: center; gap: 3px; }
.flight-roll small { color: #536675; font-size: 10px; }

.flight-dice, .flight-result {
  width: 46px;
  aspect-ratio: 1;
  box-sizing: border-box;
  border: 1px solid #d5dfe6;
  border-radius: var(--r-3);
}

.flight-dice {
  display: grid;
  grid-template-areas: "pip-1 pip-2 pip-3" "pip-4 pip-5 pip-6" "pip-7 pip-8 pip-9";
  grid-template-columns: repeat(3, 1fr);
  grid-template-rows: repeat(3, 1fr);
  place-items: center;
  padding: 8px;
  background: #fff;
  color: var(--flight-ink);
  box-shadow: 0 2px 0 #bdccd7;
}

.flight-dice i { width: 6px; height: 6px; border-radius: var(--r-round); background: currentColor; }
.flight-dice span { grid-area: pip-5; font-weight: 800; line-height: 1; }
.flight-dice.fresh-roll { animation: flight-dice-in 230ms ease-out; }
@keyframes flight-dice-in { from { transform: rotate(-12deg) scale(.82); } to { transform: none; } }

.flight-result {
  display: grid;
  place-items: center;
  border-color: var(--flight-tint);
  background: var(--flight-pale);
  color: var(--flight-ink);
  font-size: 23px;
}

.flight-turn { display: grid; gap: 3px; overflow-wrap: anywhere; }
.flight-turn strong { font-size: clamp(15px, 1.4vw, 19px); line-height: 1.3; }
.flight-turn span { color: #536675; font-size: 12px; line-height: 1.5; }

.flight-action, .flight-moves, .flight-resign { grid-column: 1 / -1; }
.flight-control .btn {
  height: auto;
  min-height: var(--control-touch);
}

.flight-action {
  --button-accent: var(--flight-ink);
  --button-accent-ink: #fff;
  box-shadow: 0 2px 0 color-mix(in srgb, var(--flight-ink), #000 30%);
}

.flight-moves { display: grid; gap: 6px; min-width: 0; }

.flight-control .flight-move {
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 2px var(--space-2);
  padding: var(--space-1) var(--space-2);
  border-color: var(--flight-tint);
  background: #fff;
  color: var(--flight-ink);
  text-align: left;
  overflow-wrap: anywhere;
}

.flight-move span { font-size: 12px; }

.flight-control .flight-resign {
  justify-self: end;
  min-height: var(--control-touch);
  padding: 0 var(--space-3);
  color: #873c37;
  font-size: 12px;
}

.flight-control .flight-move:is(:hover:not(:disabled), :focus-visible) { background: var(--flight-pale); }
.flight-control .flight-resign:hover:not(:disabled) { text-decoration: underline; }
.flight-control button:focus-visible { outline: 2px solid #234968; outline-offset: 2px; }
.flight-control button:disabled { opacity: .65; cursor: wait; }

.flight-roster {
  grid-area: roster;
  overflow: hidden;
  border: 1px solid #d5dfe6;
  border-radius: var(--r-4);
  background: #fcfdff;
}

.flight-seats {
  display: grid;
  gap: 5px;
  margin: 0;
  padding: 8px;
  list-style: none;
}

.flight-seats li {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 6px;
  border: 1px solid transparent;
  border-radius: var(--r-2);
}

.flight-seats li.current { border-color: var(--flight-tint); background: var(--flight-pale); }
.flight-seats li.resigned { --flight-pale: #edf1f4; --flight-ink: #536675; }

.seat-emblem {
  display: grid;
  place-items: center;
  width: 28px;
  aspect-ratio: 1;
  border-radius: var(--r-2);
  background: var(--flight-pale);
  color: var(--flight-ink);
}

.seat-emblem i {
  width: 16px;
  height: 16px;
  transform: rotate(-42deg);
}

.seat-entry { min-width: 0; display: grid; gap: 4px; }
.seat-entry strong { font-size: 13px; line-height: 1.2; overflow-wrap: anywhere; }
.seat-entry small {
  margin-inline-start: 5px;
  padding: 1px 4px;
  border-radius: var(--r-1);
  background: var(--flight-pale);
  color: var(--flight-ink);
  font-size: 10px;
}

.seat-progress { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
.seat-segments { display: flex; gap: 3px; }
.seat-segments i { width: 9px; height: 5px; border-radius: var(--r-1); background: #dde6ec; }
.seat-segments .landed { background: var(--flight-ink); }
.seat-count { color: #536675; font-size: 11px; line-height: 1; white-space: nowrap; }

.flight-rules { border-top: 1px solid #e0e8ee; color: #536675; font-size: 12px; }
.flight-rules summary { padding: 10px 13px; cursor: pointer; }
.flight-rules ul { margin-block: 0 12px; padding-inline: 28px 12px; }
.flight-rules li { margin-block: 5px; }

@media (max-width: 760px) {
  .aeroplane-layout {
    grid-template-columns: minmax(0, 570px);
    grid-template-areas: "control" "board" "roster";
    grid-template-rows: auto;
    gap: 12px;
  }
  .flight-control {
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-content: start;
    min-height: var(--flight-control-min-height, 0px);
    padding: 10px;
  }
  .flight-control:has(.flight-resign) .flight-action { grid-column: 3; grid-row: 1; padding-inline: 14px; }
  .flight-moves, .flight-seats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .flight-resign { min-height: 36px; }
  .flight-control:has(.flight-moves) .flight-resign { grid-column: 3; grid-row: 1; }
  .seat-segments i { width: 7px; }
}

@media (prefers-reduced-motion: reduce) {
  .flight-dice.fresh-roll { animation: none; }
  .flight-layer { display: none; }
  .plane.in-flight { visibility: visible; }
}
</style>
