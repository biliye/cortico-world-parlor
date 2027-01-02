<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { GameCtx, GameView } from '../../lib/game-types.ts';
import { QUESTION_LIMIT, STORY_LINES, WORD_LIMITS, type WordEntry, type WordMove } from '../../../src/protocol/games/word-games.ts';

const props = defineProps<{ view: GameView; ctx: GameCtx }>();
type WordBoard = GameView['table'] & { entries: WordEntry[]; turnNo?: number };
const table = computed(() => props.view.table as WordBoard);
const story = computed(() => table.value.game === 'story-chain');
const ended = computed(() => table.value.status === 'ended');
const entries = computed(() => table.value.entries ?? []);
const moves = computed(() => props.view.priv?.canAct && table.value.turn === props.view.me.id
  ? props.view.priv.moves as WordMove[] : []);
const input = ref('');
const busy = ref(false);
const guessing = ref(false);
const mode = computed(() => story.value ? 'write' : moves.value.includes('secret') ? 'secret' : guessing.value ? 'guess' : 'ask');
const limit = computed(() => WORD_LIMITS[mode.value]);
const titles = { write: '写下这一句', secret: '封存谜底', ask: '提问', guess: '猜谜底' };
const placeholders = { write: '接着上一句，写下接下来发生的事', secret: '想一个具体的事物，仅自己可见', ask: '它能放进口袋吗？', guess: '直接填写名称，如「怀表」' };
const results = { yes: '是', no: '否', correct: '猜中了', wrong: '没猜中', timeout: '超时' };
const section = computed(() => Math.floor(entries.value.length / 3) + 1);
const progress = computed(() => story.value
  ? entries.value.length + ' / ' + STORY_LINES + ' 行'
  : '已用 ' + entries.value.length + ' / ' + QUESTION_LIMIT + ' 次');
const author = (id: string) => props.view.names.get(id) || '玩家';

watch([() => table.value.turnNo, () => props.view.me.id], () => {
  input.value = '';
  guessing.value = false;
});

async function send(move: WordMove) {
  if (busy.value || !moves.value.includes(move)) return;
  const text = input.value.trim();
  const writing = move === mode.value;
  if (writing && (!text || text.length > limit.value)) return;
  busy.value = true;
  try {
    const receipt = await props.ctx.act({
      type: story.value ? 'story_chain_action' : 'twenty_questions_action',
      move, turnNo: table.value.turnNo, table: table.value.id, revision: table.value.revision,
      ...(writing ? { text } : {}),
    });
    if (receipt) input.value = '';
  } catch { /* 由发送层显示失败原因，保留草稿 */ }
  finally { busy.value = false; }
}
</script>

<template>
  <section class="panel word-game">
    <header>
      <strong>{{ ended ? (story ? '故事终篇' : '揭晓时刻') : story ? '第' + section + '段' : '线索簿' }}</strong>
      <span class="muted">{{ progress }}</span>
    </header>
    <p class="status" role="status">{{ table.text }}</p>
    <div v-if="ended" class="actions">
      <button class="btn primary" type="button" @click="ctx.rematch()">再来一局</button>
      <button class="btn ghost" type="button" @click="ctx.showLobby()">回客厅</button>
    </div>
    <template v-else>
      <p v-if="view.priv?.secret && view.me.id === table.host" class="secret">仅你可见 · 谜底「{{ view.priv.secret }}」</p>
      <div v-if="moves.includes('yes')" class="answer">
        <p>{{ entries.at(-1)?.text }}</p>
        <div class="actions">
          <button class="btn primary" type="button" :disabled="busy" @click="send('yes')">是</button>
          <button class="btn" type="button" :disabled="busy" @click="send('no')">否</button>
        </div>
      </div>
      <form v-else-if="moves.length" @submit.prevent="send(mode)">
        <div v-if="moves.includes('guess')" class="actions">
          <button v-for="item in [false, true]" :key="String(item)" type="button" class="btn small"
            :aria-pressed="guessing === item" :disabled="busy" @click="guessing = item">
            {{ item ? '直接猜' : '问一个问题' }}
          </button>
          <small class="muted">每次消耗一次机会</small>
        </div>
        <label class="writing">
          <input v-model="input" type="text" :aria-label="titles[mode]" autocomplete="off"
            :placeholder="placeholders[mode]" :maxlength="limit" :disabled="busy" />
          <small :class="{ warn: input.length > limit }">{{ input.length }}/{{ limit }}</small>
        </label>
        <div class="actions">
          <button type="submit" class="btn primary" :disabled="busy || !input.trim() || input.length > limit">{{ titles[mode] }}</button>
          <button v-if="moves.includes('pass')" type="button" class="btn ghost" :disabled="busy" @click="send('pass')">{{ story ? '留白' : '跳过' }}</button>
        </div>
      </form>
      <p v-if="story" class="muted">每人一句，三行一段。留白也占一行。</p>
      <p v-else class="muted">提问、猜谜底和跳过各占一次。直接猜需与谜底文字相同，忽略大小写、全半角和空白。</p>
    </template>

    <div v-if="story" class="manuscript">
      <section v-for="part in 3" :key="part" :class="{ future: part > section }">
        <h3>第{{ ['一','二','三'][part-1] }}段</h3>
        <div v-for="(line, i) in entries.slice(3*part-3, 3*part)" :key="i" class="line">
          <small>{{ author(line.seat) }}</small>
          <span>{{ line.text || (line.result ? '（超时留白）' : '（留白）') }}</span>
        </div>
        <p v-if="!ended && part === section" class="pending">{{ author(String(table.turn)) }} 正在落笔…</p>
      </section>
    </div>
    <ol v-else-if="entries.length" class="clues" reversed>
      <li v-for="(entry, index) in [...entries].reverse()" :key="entries.length - index">
        <small>{{ author(entry.seat) }} · {{ entry.move === 'ask' ? '问' : entry.move === 'guess' ? '猜' : '跳过' }}</small>
        <div class="clue">
          <span>{{ entry.text }}</span>
          <b v-if="entry.result">{{ results[entry.result] }}</b>
          <b v-else-if="entry.move === 'ask'">待回答</b>
        </div>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.word-game { width: min(100%, 820px); margin: 0 auto; overflow-wrap: anywhere; color: var(--text); }
header, .actions, .writing, .clue { display: flex; gap: 10px; align-items: center; }
header, .clue { justify-content: space-between; }
header strong { font-size: 1.25rem; }
.status, .secret, .answer p { margin: 12px 0; line-height: 1.6; }
.secret, .pending, .clue b, h3 { color: var(--accent); }
.actions { flex-wrap: wrap; }
.actions [aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
.writing { margin: 12px 0; }
.writing input { flex: 1; width: 0; min-width: 0; padding: 12px; font-size: 16px; color: inherit; background: transparent; border: 1px solid var(--muted); border-radius: var(--r-2); }
small, .muted { color: var(--muted); font-size: .85rem; }
.manuscript { margin-top: 20px; }
.manuscript section { border-top: 1px solid var(--line); padding: 16px 0; }
h3 { font-size: .92rem; font-weight: 600; letter-spacing: .25em; margin: 0 0 8px; }
.line { display: grid; grid-template-columns: minmax(56px, 15%) 1fr; gap: 12px; padding: 5px 0; line-height: 1.85; }
.line span { font-family: "Songti SC", "SimSun", serif; font-size: 1.1rem; }
.future { opacity: .55; }
.clues { padding-left: 2rem; }
.clues li { border-top: 1px solid var(--line); padding: 12px 0; }
.clue { line-height: 1.6; }
.clue b { flex-shrink: 0; }
</style>
