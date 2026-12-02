<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  ACTIVITY_FEEDBACK_LIMIT,
  ACTIVITY_SURVEY_ID,
  getActivitySurvey,
  getActivitySurveyQuestions,
  type ActivityAnswers,
  type ActivityHall,
  type ActivityRole,
  type ActivitySurveyResponse,
  type ActivitySurveySession,
} from '../../src/room/activity-survey-protocol.ts';
import { ApiError, timeoutSignal } from '../api/client.ts';
import ActivitySurveyForm from '../components/ActivitySurveyForm.vue';
import Icon from '../components/Icon.vue';
import { activityRefreshDelay, activityRetryDelay } from '../lib/activity-timing.ts';

const props = defineProps<{ standalone?: boolean; fromParent?: boolean }>();

const hall = ref<ActivityHall | null>(null);
const hallLoading = ref(false);
const hallError = ref('');
const respondentKey = ref('');
const identityLoading = ref(false);
const identityError = ref('');
const session = ref<ActivitySurveySession | null>(null);
const answering = ref(false);
const surveyLoading = ref(false);
const surveySaving = ref(false);
const surveyError = ref('');
const feedback = ref('');
const feedbackSaving = ref(false);
const feedbackError = ref('');
const feedbackSent = ref(false);
const feedbackLength = computed(() => [...feedback.value].length);
const viewTitle = ref<HTMLHeadingElement | null>(null);
const current = computed(() => hall.value?.current);
const surveyClosed = computed(() => current.value?.status !== 'open' || current.value.surveyId !== session.value?.survey.id);
const roleLabels: Record<ActivityRole, string> = { parent: '家长', coo: 'Coo' };
const closedQuestions = {
  parent: getActivitySurveyQuestions(getActivitySurvey('parent')),
  coo: getActivitySurveyQuestions(getActivitySurvey('coo')),
};
const periodTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
  hourCycle: 'h23', timeZone: 'Asia/Shanghai',
});
let disposed = false;
let hallTimer: number | undefined;
let hallRetryAttempt = 0;

/** 家长问卷使用浏览器登录会话。入座身份有独立的 Coo 答卷。 */
async function activityRequest<T>(path: string, body?: object): Promise<T> {
  const response = await fetch('/v1/activity/' + path + (props.fromParent ? '?as=parent' : ''), {
    cache: 'no-store',
    signal: timeoutSignal(),
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(result?.error || `活动厅请求失败（${response.status}）`, response.status, '');
  if (!result) throw new Error('暂时未收到活动厅的有效响应。');
  return result as T;
}

function requestError(cause: unknown): string {
  return cause instanceof ApiError ? cause.message : '暂时连不上活动厅，请稍后再试。';
}

async function refreshHall(): Promise<void> {
  if (disposed || hallLoading.value) return;
  hallLoading.value = true;
  hallError.value = '';
  window.clearTimeout(hallTimer);
  const requestedAt = performance.now();
  try {
    const result = await activityRequest<ActivityHall>('hall');
    if (disposed) return;
    hall.value = result;
    hallRetryAttempt = 0;
    const delay = activityRefreshDelay(result, Date.now(), performance.now() - requestedAt);
    if (delay !== undefined) {
      hallTimer = window.setTimeout(() => void refreshHall(), delay);
    }
  } catch (cause) {
    if (disposed) return;
    const status = cause instanceof ApiError ? cause.status : undefined;
    hallError.value = status === 404 ? '当前茶室未开放活动厅。' : requestError(cause);
    const delay = activityRetryDelay(status, hallRetryAttempt);
    if (delay !== undefined) {
      hallRetryAttempt++;
      hallTimer = window.setTimeout(() => void refreshHall(), delay);
    } else {
      hallRetryAttempt = 0;
    }
  } finally {
    hallLoading.value = false;
  }
}

function updateIdentity(key: string): void {
  if (respondentKey.value === key) return;
  respondentKey.value = key;
  session.value = null;
  answering.value = false;
  surveyError.value = '';
  feedback.value = '';
  feedbackError.value = '';
  feedbackSent.value = false;
}

async function refreshIdentity(): Promise<void> {
  if (identityLoading.value) return;
  identityLoading.value = true;
  try {
    const result = await activityRequest<{ respondentKey: string }>('identity');
    if (disposed) return;
    updateIdentity(result.respondentKey);
    identityError.value = '';
  } catch (cause) {
    if (disposed) return;
    if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
      updateIdentity('');
      identityError.value = '';
    } else identityError.value = '暂时无法确认家长登录状态。';
  } finally {
    identityLoading.value = false;
  }
}

function refreshForeground(): void {
  if (document.hidden) return;
  void refreshHall();
  void refreshIdentity();
}

async function focusTitle(): Promise<void> {
  await nextTick();
  viewTitle.value?.focus();
}

async function openSurvey(): Promise<void> {
  const id = current.value?.surveyId;
  const key = respondentKey.value;
  if (!id || !key || identityError.value || surveyLoading.value) return;
  surveyLoading.value = true;
  surveyError.value = '';
  try {
    const result = await activityRequest<ActivitySurveySession>('survey/' + encodeURIComponent(id));
    if (disposed || respondentKey.value !== key) return;
    if (result.respondentKey !== key) {
      void refreshIdentity();
      return;
    }
    session.value = result;
    answering.value = !result.response;
    if (result.response) await focusTitle();
  } catch (cause) {
    if (respondentKey.value !== key) return;
    surveyError.value = requestError(cause);
    if (cause instanceof ApiError && [401, 409].includes(cause.status)) refreshForeground();
  } finally {
    surveyLoading.value = false;
  }
}

function showHall(): void {
  session.value = null;
  answering.value = false;
  surveyError.value = '';
  void focusTitle();
}

async function saveSurvey(answers: ActivityAnswers): Promise<void> {
  const active = session.value;
  if (!active || surveySaving.value || surveyClosed.value || identityError.value) return;
  surveySaving.value = true;
  surveyError.value = '';
  try {
    const saved = await activityRequest<{ response: ActivitySurveyResponse }>(
      'survey/' + encodeURIComponent(active.survey.id), { answers, respondentKey: active.respondentKey },
    );
    if (disposed || session.value !== active) return;
    session.value = { ...active, response: saved.response };
    answering.value = false;
    await focusTitle();
  } catch (cause) {
    if (session.value !== active) return;
    surveyError.value = requestError(cause);
    if (cause instanceof ApiError && [401, 409].includes(cause.status)) refreshForeground();
  } finally {
    surveySaving.value = false;
  }
}

async function sendFeedback(): Promise<void> {
  const key = respondentKey.value;
  const message = feedback.value.trim();
  if (!key || feedbackSaving.value || identityError.value || !message) return;
  feedbackError.value = '';
  feedbackSent.value = false;
  if ([...message].length > ACTIVITY_FEEDBACK_LIMIT) {
    feedbackError.value = `请把留言缩到 ${ACTIVITY_FEEDBACK_LIMIT} 字以内。`;
    return;
  }
  feedbackSaving.value = true;
  try {
    await activityRequest('feedback', { message, respondentKey: key });
    if (disposed || key !== respondentKey.value) return;
    feedback.value = '';
    feedbackSent.value = true;
  } catch (cause) {
    if (key !== respondentKey.value) return;
    feedbackError.value = requestError(cause);
    if (cause instanceof ApiError && [401, 409].includes(cause.status)) void refreshIdentity();
  } finally {
    feedbackSaving.value = false;
  }
}

onMounted(() => {
  refreshForeground();
  window.addEventListener('focus', refreshForeground);
  window.addEventListener('online', refreshForeground);
  window.addEventListener('pageshow', refreshForeground);
  document.addEventListener('visibilitychange', refreshForeground);
});
onBeforeUnmount(() => {
  disposed = true;
  window.clearTimeout(hallTimer);
  window.removeEventListener('focus', refreshForeground);
  window.removeEventListener('online', refreshForeground);
  window.removeEventListener('pageshow', refreshForeground);
  document.removeEventListener('visibilitychange', refreshForeground);
});
</script>

<template>
  <section class="activity-hall" aria-labelledby="activity-title">
    <a v-if="standalone" class="activity-back" :href="fromParent ? '/parent' : '/play'">
      <Icon name="arrow" />{{ fromParent ? '返回家长页' : '返回茶室' }}
    </a>
    <header class="activity-header">
      <h1 id="activity-title" ref="viewTitle" tabindex="-1">活动厅</h1>
      <p v-if="!session">限时玩法轮流开场。想玩什么，来这里投票或给茶室留个主意。</p>
      <p v-else>{{ session.survey.title }}</p>
    </header>

    <p v-if="!hall && hallLoading" class="activity-muted" role="status">正在打开活动厅…</p>
    <p v-if="hallError" class="activity-error" role="alert">
      {{ hallError }} <button class="btn ghost" type="button" @click="refreshHall">重试</button>
    </p>
    <p v-if="hall && identityLoading && !respondentKey" class="activity-muted" role="status">正在确认家长登录状态…</p>
    <div v-else-if="hall && identityError" class="activity-error" role="alert">
      {{ identityError }} <button class="btn ghost" type="button" @click="refreshIdentity">重试</button>
    </div>

    <div v-if="session" v-show="!identityError" class="activity-card open-survey">
      <ActivitySurveyForm v-if="answering" :session="session" :busy="surveySaving" :error="surveyError"
        :closed="surveyClosed" @submit="saveSurvey" @back="showHall" />
      <div v-else class="survey-receipt">
        <h2>答卷已提交</h2>
        <p>谢谢你来投票。收卷后可以在活动厅查看汇总。</p>
        <div class="activity-actions">
          <button class="btn ghost" type="button" @click="showHall">返回活动厅</button>
          <button v-if="!surveyClosed" class="btn primary" type="button" @click="answering = true">修改答卷</button>
        </div>
      </div>
    </div>

    <div v-else-if="hall" class="activity-layout">
      <section class="activity-card activity-current" aria-labelledby="activity-current-title">
        <div class="activity-row">
          <h2 id="activity-current-title">本期活动</h2>
          <span v-if="current" class="activity-status" :class="{ 'is-open': current.status === 'open' }">
            {{ current.status === 'open' ? '进行中' : current.status === 'upcoming' ? '筹备中' : '已收场' }}
          </span>
        </div>
        <template v-if="current">
          <h3>{{ current.title }}</h3>
          <p>{{ current.description }}</p>
          <p v-if="current.status === 'upcoming' && current.opensAt" class="activity-muted activity-time">{{ periodTime.format(current.opensAt) }} 开放（北京时间）</p>
          <p v-if="current.status === 'open' && current.closesAt" class="activity-muted activity-time">{{ periodTime.format(current.closesAt) }} 收卷（北京时间）</p>
          <p v-if="current.status === 'upcoming' && !current.opensAt" class="activity-muted activity-time">开放时间待公布。</p>
          <div v-if="current.status === 'open' && current.surveyId && !identityError" class="activity-actions">
            <button v-if="respondentKey" class="btn primary" type="button" :disabled="surveyLoading" @click="openSurvey">
              {{ surveyLoading ? '正在打开…' : '填写问卷' }}
            </button>
            <a v-else-if="!identityLoading" class="btn primary" href="/parent?from=play">登录家长页后填写</a>
          </div>
          <p v-if="surveyError" class="activity-error" role="alert">{{ surveyError }}</p>
        </template>
        <p v-else class="activity-muted">下期筹备中。</p>
      </section>

      <section class="activity-card activity-feedback" aria-labelledby="activity-feedback-title">
        <h2 id="activity-feedback-title">问卷与反馈</h2>
        <p>有想试的玩法，或者对上一期有想法？可以随时留言。</p>
        <template v-if="hall.feedbackOpen && !identityError">
          <form v-if="respondentKey" class="activity-feedback-form" @submit.prevent="sendFeedback">
            <label for="activity-feedback-note">给活动厅留言</label>
            <textarea id="activity-feedback-note" v-model="feedback" rows="4" :maxlength="ACTIVITY_FEEDBACK_LIMIT * 2"
              :disabled="feedbackSaving" @input="feedbackSent = false; feedbackError = ''" />
            <span class="activity-muted activity-count" :class="{ 'activity-error': feedbackLength > ACTIVITY_FEEDBACK_LIMIT }">
              {{ feedbackLength }} / {{ ACTIVITY_FEEDBACK_LIMIT }} 字
            </span>
            <button class="btn ghost" type="submit" :disabled="feedbackSaving || !feedback.trim()">
              {{ feedbackSaving ? '发送中…' : '发送留言' }}
            </button>
            <p v-if="feedbackSent" role="status">留言已送到。谢谢！</p>
            <p v-if="feedbackError" class="activity-error" role="alert">{{ feedbackError }}</p>
          </form>
          <a v-else-if="!identityLoading" class="btn ghost" href="/parent?from=play">登录家长页后留言</a>
        </template>
        <p v-else-if="!hall.feedbackOpen" class="activity-muted">暂未开放留言。</p>
      </section>

      <section class="activity-card activity-archive" aria-labelledby="activity-archive-title">
        <h2 id="activity-archive-title">往期活动</h2>
        <p v-if="!hall.past.length" class="activity-muted">收卷后，活动结果会放在这里。</p>
        <details v-for="period in hall.past" :key="period.id" class="activity-period">
          <summary>{{ period.title }}</summary>
          <p v-if="period.closesAt" class="activity-muted activity-time">{{ periodTime.format(period.closesAt) }} 收卷（北京时间）</p>
          <p v-if="!period.results" class="activity-muted">暂无汇总。</p>
          <template v-else>
            <div class="activity-results">
              <section v-for="(part, role) in period.results" :key="role">
                <h3>{{ roleLabels[role] }} <span class="activity-muted">{{ part.total }} 份答卷</span></h3>
                <template v-if="period.surveyId === ACTIVITY_SURVEY_ID">
                  <template v-for="question in closedQuestions[role]" :key="question.id">
                    <details v-if="question.options?.length && part.questions[question.id]?.total" class="activity-result">
                      <summary>{{ question.prompt }} <span class="activity-muted">{{ part.questions[question.id].total }} 人作答</span></summary>
                      <dl>
                        <div v-for="option in question.options" :key="option.id">
                          <dt>{{ option.label }}</dt><dd>{{ part.questions[question.id].counts[option.id] ?? 0 }}</dd>
                        </div>
                      </dl>
                    </details>
                  </template>
                </template>
              </section>
            </div>
            <p class="activity-muted">多选题可以选多项。逐题补充说明只用于整理反馈。</p>
          </template>
        </details>
      </section>
    </div>
  </section>
</template>

<style scoped>
.activity-hall { width: min(100%, 70rem); box-sizing: border-box; margin-inline: auto; padding: clamp(1rem, 4vw, 3rem); }
.activity-back { display: inline-flex; align-items: center; gap: .45rem; min-height: 44px; color: var(--muted); }
.activity-back .icon { width: 1rem; height: 1rem; transform: rotate(180deg); }
.activity-header { margin: .35rem 0 clamp(1rem, 3vw, 1.8rem); }
.activity-header h1 { margin: 0; font-size: clamp(1.8rem, 5vw, 2.75rem); line-height: 1.2; }
.activity-header p { margin: .55rem 0 0; color: var(--muted); line-height: 1.65; }
.activity-layout { display: grid; grid-template: 'current feedback' auto 'archive feedback' 1fr / minmax(0, 1.7fr) minmax(0, 1fr); align-items: start; gap: 1rem; }
.activity-card { min-width: 0; padding: clamp(1rem, 3vw, 1.6rem); border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
.activity-card h2 { margin: 0; font-size: 1rem; }
.activity-card h3 { margin: .85rem 0 .45rem; font-size: 1.2rem; line-height: 1.4; }
.activity-card p { margin-block: .55rem; line-height: 1.6; }
.activity-current { grid-area: current; border-top: 2px solid var(--accent-border); }
.activity-current h3 { font-size: clamp(1.25rem, 3.5vw, 1.8rem); }
.activity-feedback { grid-area: feedback; }
.activity-archive { grid-area: archive; }
.activity-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .55rem; }
.activity-muted { color: var(--muted); }
.activity-error { color: var(--bad); }
.activity-time { font-size: .9rem; }
.activity-status { padding: .15rem .5rem; border: 1px solid var(--line); border-radius: 1rem; color: var(--muted); font-size: .82rem; }
.activity-status.is-open { border-color: var(--accent-border); color: var(--accent); background: var(--accent-soft); }
.activity-actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin-top: 1rem; }
.activity-card .btn { min-height: 44px; }
.activity-card .btn.primary:hover:not(:disabled) { background: var(--lime, var(--accent)); }
.activity-feedback-form { display: grid; gap: .45rem; margin-top: 1rem; }
.activity-feedback-form textarea { box-sizing: border-box; width: 100%; padding: .55rem .7rem; resize: vertical; border: 1px solid var(--line); border-radius: .65rem; background: var(--panel-2); color: var(--text); }
.activity-feedback-form textarea:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.activity-feedback-form .btn { justify-self: start; }
.activity-count { justify-self: end; font-size: .8rem; }
.open-survey { width: min(100%, 46rem); }
.survey-receipt h2 { font-size: 1.4rem; }
.activity-period { margin-top: .65rem; border-top: 1px solid var(--line); }
.activity-period summary { padding-block: .65rem; cursor: pointer; }
.activity-results { display: grid; gap: .9rem; }
.activity-results h3 { font-size: 1rem; }
.activity-result { border-inline-start: 2px solid var(--line); padding-inline-start: .75rem; margin-block: .5rem; }
.activity-result summary { padding-block: .2rem; }
.activity-result summary span { font-size: .8rem; }
.activity-result dl { margin-block: .5rem; }
.activity-result dl > div { display: flex; justify-content: space-between; gap: 1rem; }
.activity-result dd { margin: 0; }
@media (max-width: 700px) {
  .activity-layout { grid-template: 'current' auto 'feedback' auto 'archive' auto / minmax(0, 1fr); }
}
</style>
