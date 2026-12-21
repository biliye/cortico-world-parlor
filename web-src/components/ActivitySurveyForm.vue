<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import {
  ACTIVITY_NOTE_LIMIT,
  filterActivityAnswers,
  getActivitySurveySteps,
  type ActivityAnswers,
  type ActivityOption,
  type ActivitySurveySession,
} from '../../src/protocol/activity-survey-protocol.ts';

const props = defineProps<{ session: ActivitySurveySession; busy: boolean; error: string; closed: boolean }>();
const emit = defineEmits<{ submit: [answers: ActivityAnswers]; back: [] }>();
const survey = props.session.survey;
const answers = ref<ActivityAnswers>({ ...props.session.response?.answers });
const index = ref(0);
const fieldError = ref('');
const heading = ref<HTMLHeadingElement | null>(null);
const steps = computed(() => getActivitySurveySteps(survey, answers.value));
const item = computed(() => steps.value[index.value]);
const choices = computed(() => answers.value[item.value.id]?.choices ?? []);
const last = computed(() => index.value === steps.value.length - 1);
const description = computed(() => {
  const commonIndex = survey.common.findIndex(question => question.id === item.value.id);
  if (commonIndex >= 0) return `主问卷 · 第 ${commonIndex + 1} / ${survey.common.length} 题`;
  if (item.value.id === survey.drawing.id) return '你画我猜 · 玩法追问';
  if (item.value.id === survey.speechIntro.id) return '去鱼八股大作战 · 选答专题';
  const speechIndex = survey.speech.findIndex(question => question.id === item.value.id);
  return `接话专题 · 第 ${speechIndex + 1} / ${survey.speech.length} 题`;
});
const note = computed({
  get: () => answers.value[item.value.id]?.note ?? '',
  set: (value: string) => {
    answers.value[item.value.id] = { ...answers.value[item.value.id], note: value };
    fieldError.value = '';
  },
});
const noteLength = computed(() => [...note.value].length);
onMounted(() => heading.value?.focus());

function preventChoice(option: ActivityOption): boolean {
  return !!item.value.maxChoices && choices.value.length >= item.value.maxChoices
    && !choices.value.includes(option.id) && !option.exclusive;
}

function choose(option: ActivityOption): void {
  const previous = choices.value;
  const replacing = (item.value.options ?? []).filter(candidate => candidate.exclusive).map(candidate => candidate.id);
  const updated = item.value.kind === 'single' ? [option.id]
    : previous.includes(option.id) ? previous.filter(id => id !== option.id)
    : option.exclusive ? [option.id]
    : [...previous.filter(id => !replacing.includes(id)), option.id];
  answers.value[item.value.id] = { ...answers.value[item.value.id], choices: updated };
  fieldError.value = '';
}

async function move(target: number): Promise<void> {
  index.value = target;
  fieldError.value = '';
  await nextTick();
  heading.value?.focus();
}

function advance(): void {
  if (props.busy || props.closed) return;
  if (item.value.required && !choices.value.length) {
    fieldError.value = '请先选择一项。';
    return;
  }
  if (noteLength.value > ACTIVITY_NOTE_LIMIT) {
    fieldError.value = `请把补充说明缩到 ${ACTIVITY_NOTE_LIMIT} 字以内。`;
    return;
  }
  if (last.value) emit('submit', filterActivityAnswers(survey, answers.value));
  else void move(index.value + 1);
}
</script>

<template>
  <form class="survey-form" aria-labelledby="activity-question" @submit.prevent="advance">
    <header class="survey-head">
      <p class="survey-step">{{ description }}</p>
      <h2 id="activity-question" ref="heading" tabindex="-1">{{ item.prompt }}</h2>
      <p v-if="item.hint" class="survey-hint">{{ item.hint }}</p>
    </header>

    <fieldset v-if="item.options?.length" :key="item.id" class="survey-options" aria-labelledby="activity-question"
      :aria-describedby="item.kind === 'multiple' ? 'activity-choice-hint' : undefined" :disabled="busy || closed">
      <p v-if="item.kind === 'multiple'" id="activity-choice-hint" class="survey-hint">
        {{ item.maxChoices ? `最多选 ${item.maxChoices} 项` : '可多选' }}
      </p>
      <label v-for="option in item.options" :key="option.id" class="survey-option" :class="{ selected: choices.includes(option.id) }">
        <input :type="item.kind === 'multiple' ? 'checkbox' : 'radio'" :name="item.id" :value="option.id"
          :checked="choices.includes(option.id)" :disabled="preventChoice(option)" @change="choose(option)">
        <span>{{ option.label }}</span>
      </label>
    </fieldset>

    <div class="survey-note">
      <label for="activity-note">{{ item.kind === 'text' ? '你的回答（选填）' : '补充说明（选填）' }}</label>
      <p v-if="item.notePrompt" id="activity-note-hint" class="survey-hint">{{ item.notePrompt }}</p>
      <textarea id="activity-note" :key="item.id" v-model="note" rows="3" :maxlength="ACTIVITY_NOTE_LIMIT * 2"
        :aria-describedby="item.notePrompt ? 'activity-note-hint' : undefined" :disabled="busy || closed" />
      <span class="survey-count" :class="{ 'survey-error': noteLength > ACTIVITY_NOTE_LIMIT }">
        {{ noteLength }} / {{ ACTIVITY_NOTE_LIMIT }} 字
      </span>
    </div>

    <p v-if="closed" class="survey-hint" role="status">本期已收卷。</p>
    <p v-else-if="fieldError || error" class="survey-error" role="alert">{{ fieldError || error }}</p>
    <div class="survey-actions">
      <button v-if="index > 0 && !closed" class="btn ghost" type="button" :disabled="busy" @click="move(index - 1)">上一题</button>
      <button v-else class="btn ghost" type="button" :disabled="busy" @click="emit('back')">返回活动厅</button>
      <button v-if="!closed" class="btn primary" type="submit" :disabled="busy">
        {{ busy ? '提交中…' : last ? '提交答卷' : '下一题' }}
      </button>
    </div>
  </form>
</template>

<style scoped>
.survey-form { max-width: 40rem; }
.survey-head h2 { margin: .25rem 0 .5rem; font-size: clamp(1.35rem, 3.5vw, 1.85rem); line-height: 1.35; }
.survey-step { margin: 0; color: var(--accent); font-size: .85rem; font-weight: 600; }
.survey-hint { margin: 0; color: var(--muted); font-size: .9rem; line-height: 1.55; }
.survey-options { display: grid; gap: .5rem; padding: 0; border: 0; margin: 1rem 0 0; min-inline-size: 0; }
.survey-option { display: flex; align-items: center; gap: var(--space-2); min-height: var(--control-touch); padding: var(--space-2) var(--space-3); border: 1px solid var(--line); border-radius: var(--r-2); background: var(--panel); cursor: pointer; }
.survey-option.selected { background: var(--accent-soft); border-color: var(--accent-border); }
.survey-option:focus-within { outline: 2px solid var(--focus); outline-offset: 2px; }
.survey-option:has(input:disabled) { cursor: default; opacity: .65; }
.survey-option input {
  flex: none;
  width: 1rem;
  height: 1rem;
  min-height: 0;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
  accent-color: var(--accent);
}
.survey-note { display: grid; gap: .35rem; margin-block: 1.1rem; }
.survey-note textarea { box-sizing: border-box; width: 100%; min-height: 5rem; padding: var(--space-2) var(--space-3); resize: vertical; border: 1px solid var(--line); border-radius: var(--r-2); color: var(--text); background: var(--panel); }
.survey-note textarea:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.survey-count { justify-self: end; color: var(--muted); font-size: .8rem; }
.survey-error { color: var(--bad); }
.survey-actions { display: flex; gap: .5rem; justify-content: space-between; flex-wrap: wrap; margin-top: 1rem; }
.survey-actions .btn { min-height: 44px; }
</style>
