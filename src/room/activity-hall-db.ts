import type { Db } from './db.ts';
import {
  ACTIVITY_INTRO, ACTIVITY_SURVEY_ID, ACTIVITY_TITLE,
  type ActivityAnswers, type ActivityHall, type ActivityPeriod, type ActivityRole,
  type ActivitySurveyResponse, type ActivitySurveyResults,
} from './activity-survey-protocol.ts';

const DAY_MS = 86_400_000;
const OPERATOR_PAGE_SIZE = 50;

export interface ActivitySchedule {
  opensAt: number;
  closesAt: number;
}

export interface ActivityActor {
  role: ActivityRole;
  id: string;
}

export function parseActivitySchedule(open: string | undefined, close: string | undefined): ActivitySchedule | undefined {
  if (!open && !close) return undefined;
  const parseDate = (value: string | undefined) => {
    if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
    const date = value.slice(0, 10);
    const midnight = new Date(date + 'T00:00:00Z');
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) return NaN;
    return Date.parse(value);
  };
  const opensAt = parseDate(open);
  const closesAt = close ? parseDate(close) : opensAt + 7 * DAY_MS;
  if (!Number.isFinite(opensAt) || !Number.isFinite(closesAt) || closesAt <= opensAt) {
    throw new Error('活动厅日期须为带时区的 ISO 时间，且截止时间晚于开场时间');
  }
  return { opensAt, closesAt };
}

interface ResultRow {
  role: ActivityRole;
  question_id: string | null;
  choice_id: string | null;
  question_group: number;
  choice_group: number;
  total: number;
}

function periodStatus(schedule: ActivitySchedule | undefined, now: number): ActivityPeriod['status'] {
  if (!schedule || now < schedule.opensAt) return 'upcoming';
  return now < schedule.closesAt ? 'open' : 'closed';
}

export class ActivityHallDb {
  private resultCache: { until: number; pending: Promise<ActivitySurveyResults> } | undefined;
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number) {
    this.db = db;
    this.now = now;
  }

  async configure(schedule: ActivitySchedule | undefined): Promise<void> {
    if (!schedule) return;
    await this.db.prepare(`INSERT INTO activity_periods (id, opens_at, closes_at) VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET opens_at = excluded.opens_at, closes_at = excluded.closes_at
      WHERE activity_periods.opens_at > ?`)
      .run(ACTIVITY_SURVEY_ID, schedule.opensAt, schedule.closesAt, this.now());
  }

  private async schedule(): Promise<ActivitySchedule | undefined> {
    return await this.db.prepare('SELECT opens_at AS "opensAt", closes_at AS "closesAt" FROM activity_periods WHERE id = ?')
      .get<ActivitySchedule>(ACTIVITY_SURVEY_ID);
  }

  async status(at: number): Promise<ActivityPeriod['status']> {
    return periodStatus(await this.schedule(), at);
  }

  async hall(): Promise<ActivityHall> {
    const schedule = await this.schedule();
    const now = this.now();
    const period: ActivityPeriod = {
      id: ACTIVITY_SURVEY_ID,
      title: '第 0 期 · ' + ACTIVITY_TITLE,
      description: ACTIVITY_INTRO,
      surveyId: ACTIVITY_SURVEY_ID,
      status: periodStatus(schedule, now),
      opensAt: schedule?.opensAt ?? null,
      closesAt: schedule?.closesAt ?? null,
    };
    if (period.status !== 'closed') return { current: period, past: [], feedbackOpen: true, serverNow: now };
    if (!this.resultCache || this.resultCache.until <= now) {
      const pending = this.results();
      this.resultCache = { until: now + 30_000, pending };
      void pending.catch(() => {
        if (this.resultCache?.pending === pending) this.resultCache = undefined;
      });
    }
    period.results = await this.resultCache.pending;
    return { current: null, past: [period], feedbackOpen: true, serverNow: now };
  }

  async response(actor: ActivityActor): Promise<ActivitySurveyResponse | null> {
    return await this.db.prepare(`SELECT answers, submitted_at AS "submittedAt"
      FROM activity_answers WHERE survey_id = ? AND role = ? AND respondent_id = ?`)
      .get<ActivitySurveyResponse>(ACTIVITY_SURVEY_ID, actor.role, actor.id) ?? null;
  }

  async submit(actor: ActivityActor, answers: ActivityAnswers, submittedAt: number): Promise<ActivitySurveyResponse> {
    const saved = await this.db.prepare(`INSERT INTO activity_answers (survey_id, role, respondent_id, answers, submitted_at)
      VALUES (?, ?, ?, ?::jsonb, ?)
      ON CONFLICT (survey_id, role, respondent_id) DO UPDATE
      SET answers = excluded.answers, submitted_at = excluded.submitted_at
      WHERE activity_answers.submitted_at <= excluded.submitted_at
      RETURNING answers, submitted_at AS "submittedAt"`)
      .get<ActivitySurveyResponse>(ACTIVITY_SURVEY_ID, actor.role, actor.id, JSON.stringify(answers), submittedAt);
    this.resultCache = undefined;
    if (saved) return saved;
    const current = await this.response(actor);
    if (!current) throw new Error('找不到并发提交的答卷');
    return current;
  }

  async addFeedback(actor: ActivityActor, message: string): Promise<void> {
    await this.db.prepare(`INSERT INTO activity_feedback (role, respondent_id, message, created_at)
      VALUES (?, ?, ?, ?)`).run(actor.role, actor.id, message, this.now());
  }

  async operatorFeedback(before: number) {
    const rows = await this.db.prepare(`SELECT id, role, message, created_at AS "createdAt"
      FROM activity_feedback WHERE id < ? ORDER BY id DESC LIMIT ?`)
      .all<{ id: number; role: ActivityRole; message: string; createdAt: number }>(before, OPERATOR_PAGE_SIZE + 1);
    const feedback = rows.slice(0, OPERATOR_PAGE_SIZE);
    return { feedback, next: rows.length > OPERATOR_PAGE_SIZE ? feedback.at(-1)!.id : null };
  }

  async operatorNotes(before: number) {
    const rows = await this.db.prepare(`SELECT receipt_no AS id, role,
      (SELECT jsonb_object_agg(key, value->>'note') FROM jsonb_each(answers) WHERE value->>'note' IS NOT NULL) AS notes
      FROM activity_answers WHERE survey_id = ? AND receipt_no < ? AND jsonb_path_exists(answers, '$.*.note')
      ORDER BY receipt_no DESC LIMIT ?`)
      .all<{ id: number; role: ActivityRole; notes: Record<string, string> }>(ACTIVITY_SURVEY_ID, before, OPERATOR_PAGE_SIZE + 1);
    const page = rows.slice(0, OPERATOR_PAGE_SIZE);
    return {
      notes: page.map(({ role, notes }) => ({ role, notes })),
      next: rows.length > OPERATOR_PAGE_SIZE ? page.at(-1)!.id : null,
    };
  }

  private async results(): Promise<ActivitySurveyResults> {
    const rows = await this.db.prepare(`SELECT role, question_id, choice_id,
      grouping(question_id) AS question_group, grouping(choice_id) AS choice_group,
      count(DISTINCT receipt_no) AS total
      FROM activity_answers
      LEFT JOIN LATERAL jsonb_each(answers) AS questions(question_id, answer) ON true
      LEFT JOIN LATERAL jsonb_array_elements_text(answer->'choices') AS choices(choice_id) ON true
      WHERE survey_id = ?
      GROUP BY GROUPING SETS ((role), (role, question_id), (role, question_id, choice_id))
      ORDER BY grouping(question_id) DESC, grouping(choice_id) DESC`).all<ResultRow>(ACTIVITY_SURVEY_ID);
    const results: ActivitySurveyResults = {
      parent: { total: 0, questions: {} },
      coo: { total: 0, questions: {} },
    };
    for (const row of rows) {
      const role = results[row.role];
      if (row.question_group === 1) {
        role.total = row.total;
        continue;
      }
      if (row.question_id === null) continue;
      if (row.choice_group === 1) role.questions[row.question_id] = { total: row.total, counts: {} };
      else if (row.choice_id !== null) role.questions[row.question_id]!.counts[row.choice_id] = row.total;
    }
    return results;
  }
}
