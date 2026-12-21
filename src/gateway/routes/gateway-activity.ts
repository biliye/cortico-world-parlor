import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ActivityActor, ActivityHallDb } from '../db/activity-hall-db.ts';
import {
  ACTIVITY_FEEDBACK_LIMIT, ACTIVITY_SURVEY_ID, getActivitySurvey, validateActivityAnswers,
  type ActivityAnswers, type ActivitySurveySession,
} from '../../protocol/activity-survey-protocol.ts';
import { HttpError, json, readJson } from '../http/http.ts';

export interface ActivityRouteContext {
  activity: ActivityHallDb;
  actor(): Promise<ActivityActor>;
  checkHallRate(): void;
  checkWriter(actor: ActivityActor): void;
  checkFeedbackRate(key: string): void;
  checkOperator(): void;
  now(): number;
}

export async function serveActivityRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: ActivityRouteContext,
): Promise<void> {
  const path = url.pathname.slice('/v1/activity/'.length);
  res.setHeader('cache-control', 'no-store');
  if (req.method === 'GET' && path === 'hall') {
    ctx.checkHallRate();
    json(res, 200, await ctx.activity.hall());
    return;
  }
  if (req.method === 'GET' && (path === 'operator/feedback' || path === 'operator/notes')) {
    ctx.checkOperator();
    const cursor = url.searchParams.get('before');
    const before = cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
    if (!Number.isSafeInteger(before) || before < 1) throw new HttpError(400, '分页参数无效');
    json(res, 200, path === 'operator/notes'
      ? await ctx.activity.operatorNotes(before)
      : await ctx.activity.operatorFeedback(before));
    return;
  }

  const surveyPath = path === 'survey/' + ACTIVITY_SURVEY_ID;
  const isRead = req.method === 'GET' && (path === 'identity' || surveyPath);
  const isWrite = req.method === 'POST' && (path === 'feedback' || surveyPath);
  if (!isRead && !isWrite) throw new HttpError(404, '没有这个活动厅接口');

  const actor = await ctx.actor();
  const respondentKey = createHash('sha256').update(actor.role + ':' + actor.id).digest('base64url');
  if (isRead) {
    if (surveyPath) {
      const session: ActivitySurveySession = {
        survey: getActivitySurvey(actor.role), response: await ctx.activity.response(actor), respondentKey,
      };
      json(res, 200, session);
    } else {
      json(res, 200, { respondentKey });
    }
    return;
  }

  ctx.checkWriter(actor);
  const body = await readJson(req);
  if (body.respondentKey !== respondentKey) throw new HttpError(409, '答题身份已切换，请重新打开活动厅');
  if (path === 'feedback') {
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message || [...message].length > ACTIVITY_FEEDBACK_LIMIT || message.includes('\0') || /[\uD800-\uDFFF]/u.test(message)) {
      throw new HttpError(400, `请填写 1 至 ${ACTIVITY_FEEDBACK_LIMIT} 字的反馈`);
    }
    ctx.checkFeedbackRate(respondentKey);
    await ctx.activity.addFeedback(actor, message);
    json(res, 200, { ok: true });
    return;
  }

  const submittedAt = ctx.now();
  const status = await ctx.activity.status(submittedAt);
  if (status !== 'open') {
    throw new HttpError(409, status === 'upcoming' ? '活动尚未开放' : '问卷已截止');
  }
  let answers: ActivityAnswers;
  try {
    answers = validateActivityAnswers(getActivitySurvey(actor.role), body.answers);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : '答卷格式不正确');
  }
  json(res, 200, { response: await ctx.activity.submit(actor, answers, submittedAt) });
}
