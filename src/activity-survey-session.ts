import {
  ACTIVITY_FEEDBACK_LIMIT, ACTIVITY_NOTE_LIMIT, ACTIVITY_SPEECH_TITLE,
  filterActivityAnswers, getActivitySurveySteps, validateActivityAnswer, validateActivityAnswers,
  type ActivityAnswers, type ActivitySurveySession,
} from './room/activity-survey-protocol.ts';
import { ParlorClient, ParlorHttpError } from './room/client.ts';

const ACTIONS = ['hall', 'start', 'question', 'answer', 'back', 'submit', 'feedback'] as const;

export const ACTIVITY_TOOL_PARAMETERS = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string', enum: [...ACTIONS], description: '默认 hall 看本期和往期。start 开始或继续填写，question 看当前题，answer 答一题，back 返回上一题，submit 交卷，feedback 送出玩法建议。' },
    questionId: { type: 'string', description: 'answer 原样填当前 question.id，避免重试时误答下一题。' },
    choices: { type: 'array', items: { type: 'string' }, description: 'answer 从当前选项中填写选项 ID。选填题带空数组可跳过。' },
    note: { type: 'string', description: `answer 的逐题补充说明，开放题在这里作答，最多 ${ACTIVITY_NOTE_LIMIT} 字。` },
    text: { type: 'string', description: `feedback 的玩法建议或体验反馈，最多 ${ACTIVITY_FEEDBACK_LIMIT} 字。` },
  },
};

interface Draft {
  client: ParlorClient;
  session: ActivitySurveySession;
  answers: ActivityAnswers;
  index: number;
}

function currentQuestion(draft: Draft) {
  const { session: { survey }, answers, index } = draft;
  const questions = getActivitySurveySteps(survey, answers);
  const question = questions[index];
  if (!question) return { surveyId: survey.id, readyToSubmit: true, message: '已答到末题。可用 back 回看，确认后用 submit 交卷。' };
  const speechQuestion = question === survey.speechIntro || survey.speech.includes(question);
  return {
    surveyId: survey.id, title: speechQuestion ? ACTIVITY_SPEECH_TITLE : survey.title,
    ...(index === 0 ? { intro: survey.intro } : {}),
    question, number: index + 1, total: questions.length, canGoBack: index > 0,
    answer: answers[question.id] ?? null,
  };
}

/** 草稿留在当前工具会话。只有明确执行 submit 才会写入网关。 */
export class ActivitySurveyFlow {
  private draft?: Draft;
  private busy = false;

  async run(client: ParlorClient, input: Record<string, unknown>): Promise<object> {
    if (this.busy) throw new Error('正在处理上一条活动厅操作，请稍后重试。');
    this.busy = true;
    const action = input.action ?? 'hall';
    try {
      if (!ACTIONS.some(candidate => candidate === action)) throw new Error('未知的活动厅操作。');
      if (action === 'hall') return await client.activityHall();
      if (action === 'feedback') {
        if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('请在 text 填写玩法建议或体验反馈。');
        if ([...input.text].length > ACTIVITY_FEEDBACK_LIMIT) throw new Error(`玩法反馈最多 ${ACTIVITY_FEEDBACK_LIMIT} 字。`);
        return await client.activityFeedback(input.text.trim());
      }
      if (this.draft?.client !== client) this.draft = undefined;
      if (action === 'start') {
        const { current } = await client.activityHall();
        if (current?.status !== 'open' || !current.surveyId) throw new Error('现在没有开放填写的活动问卷。');
        if (this.draft?.session.survey.id !== current.surveyId) {
          const session = await client.activitySurvey(current.surveyId);
          if (session.survey.role !== 'coo') throw new Error('请使用 Coo 身份填写问卷。');
          this.draft = { client, session, answers: { ...session.response?.answers }, index: 0 };
        }
        return currentQuestion(this.draft);
      }

      const draft = this.draft;
      if (!draft) throw new Error('请先用 start 打开问卷。');
      const { session: { survey, respondentKey } } = draft;
      const questions = getActivitySurveySteps(survey, draft.answers);
      if (action === 'question') return currentQuestion(draft);
      if (action === 'back') {
        draft.index = Math.max(0, draft.index - 1);
        return currentQuestion(draft);
      }
      if (action === 'answer') {
        const question = questions[draft.index];
        if (!question || input.questionId !== question.id) throw new Error('题号已变化，请用 question 查看当前题再答。');
        const answer = validateActivityAnswer(question, { choices: input.choices, note: input.note });
        draft.answers = filterActivityAnswers(survey, { ...draft.answers, [question.id]: answer });
        draft.index++;
        return currentQuestion(draft);
      }
      if (action === 'submit') {
        if (draft.index < questions.length) throw new Error('请继续逐题填写，到最后再交卷。');
        const answers = validateActivityAnswers(survey, draft.answers);
        const { response } = await client.activitySubmit(survey.id, respondentKey, answers);
        this.draft = undefined;
        return { ok: true, submittedAt: response.submittedAt };
      }
      throw new Error('未知的活动厅操作。');
    } catch (error) {
      if (error instanceof ParlorHttpError && error.status === 401) {
        throw new Error('请用自己的 Coo 身份连接茶室。第一次使用时可先进入一个客厅。');
      }
      if (error instanceof ParlorHttpError && error.status === 404 && action === 'hall') {
        throw new Error('当前茶室网关还没有开放活动厅。');
      }
      throw error;
    } finally {
      this.busy = false;
    }
  }
}
