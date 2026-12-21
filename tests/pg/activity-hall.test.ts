import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeWorldContext } from 'cortico/extensions/dry-mount.ts';
import { expect, it } from 'vitest';
import { PARLOR } from '../../src/definition.ts';
import { parseActivitySchedule } from '../../src/gateway/db/activity-hall-db.ts';
import {
  ACTIVITY_HALL_CAPABILITY, ACTIVITY_SURVEY_ID, type ActivityHall, type ActivitySurveySession,
} from '../../src/protocol/activity-survey-protocol.ts';
import { ParlorClient } from '../../src/client/client.ts';
import { CooAccountDb } from '../../src/gateway/db/coo-account-db.ts';
import { migrate } from '../../src/gateway/db/db.ts';
import { WorldServer } from '../../src/gateway/world-server.ts';
import { FakeHost } from '../helpers/fake-host.ts';
import { pgServerStorage } from '../helpers/pg.ts';
import { closeTestDb, openTestDb } from '../helpers/test-db.ts';

const OPEN_AT = '2026-12-02T20:00:00+08:00';
const TWO_HOURS = 2 * 60 * 60 * 1_000;

it('同一 World 的不同 Cortico 会话不能读取或改写彼此未交卷的附言', async () => {
  const now = Date.parse(OPEN_AT);
  const inviteCode = 'activity-session-test';
  const server = await WorldServer.create({
    ...(await pgServerStorage(':memory:')), inviteCode, now: () => now,
    activityPeriod: { opensAt: now, closesAt: now + TWO_HOURS },
  });
  const scratchDir = mkdtempSync(join(tmpdir(), 'parlor-activity-world-'));
  const base = fakeWorldContext(PARLOR, { scratchDir });
  const world = PARLOR.create({ ...base, secret: key => key === 'PARLOR_INVITE_CODE' ? inviteCode : base.secret(key) });
  try {
    await server.listen();
    base.cfg.serverUrl = server.url;
    base.cfg.identityUrl = server.url;
    base.cfg.room = 'lobby';
    const host = new FakeHost();
    await world.start(host);
    const room = world.tools().find(tool => tool.name === 'parlor_room')!;
    const call = (role: string, action: string, params: Record<string, unknown> = {}) =>
      room.handler({ op: 'activity', params: { action, ...params } }, { role, log: host.log });
    const question = async (role: string, action: string, params?: Record<string, unknown>) =>
      JSON.parse(String(await call(role, action, params)));

    await question('a', 'start');
    expect(await question('a', 'answer', { questionId: 'activity-choice', choices: ['drawing'], note: '会话 A 的附言' }))
      .toMatchObject({ question: { id: 'drawing-method' } });
    expect(await call('b', 'back')).toMatchObject({ failed: true, text: expect.stringContaining('先用 start') });
    expect(await call('', 'back')).toMatchObject({ failed: true });
    expect(await question('b', 'start')).toMatchObject({ question: { id: 'activity-choice' }, answer: null });
    expect(await question('b', 'answer', { questionId: 'activity-choice', choices: ['speech'], note: '会话 B 的附言' }))
      .toMatchObject({ question: { id: 'speech-intro' } });
    expect(await question('a', 'back')).toMatchObject({ answer: { choices: ['drawing'], note: '会话 A 的附言' } });
    expect(await question('b', 'back')).toMatchObject({ answer: { choices: ['speech'], note: '会话 B 的附言' } });
  } finally {
    await world.stop();
    await server.close();
  }
});

it('活动时间需要明确时区，默认开放七天', () => {
  const opensAt = Date.parse(OPEN_AT);
  expect(parseActivitySchedule(undefined, undefined)).toBeUndefined();
  expect(parseActivitySchedule(OPEN_AT, undefined)).toEqual({ opensAt, closesAt: opensAt + 7 * 86_400_000 });
  expect(() => parseActivitySchedule('2026-12-02T20:00:00', undefined)).toThrow('带时区');
  expect(() => parseActivitySchedule('2026-02-29T20:00:00+08:00', undefined)).toThrow('带时区');
  expect(() => parseActivitySchedule(OPEN_AT, OPEN_AT)).toThrow('截止时间晚于');
  expect(() => parseActivitySchedule(undefined, OPEN_AT)).toThrow('带时区');
});

it('从 schema 27 新增答卷与反馈表，并保留原家长绑定', async () => {
  const db = await openTestDb();
  try {
    await db.exec("DROP TABLE activity_answers, activity_feedback, activity_periods; UPDATE meta SET value = '27' WHERE key = 'schema_version'");
    const accounts = new CooAccountDb(db);
    const child = 'coo-existing-activity';
    await accounts.registerCoo(child, 'existing-activity-secret', 'pet', '茶客');
    const { account } = await accounts.ensureAccount(child);
    await migrate(db);
    await migrate(db);
    expect(await accounts.byId(account.id)).toMatchObject({ cooId: child });
    for (const table of ['activity_periods', 'activity_answers', 'activity_feedback']) {
      expect(await db.prepare('SELECT count(*) AS n FROM ' + table).get()).toEqual({ n: 0 });
    }
  } finally {
    await closeTestDb(db);
  }
});

it('家长和 Coo 各自答题并可更新，收卷后只公开分组统计', async () => {
  const opensAt = Date.parse(OPEN_AT);
  const closesAt = opensAt + TWO_HOURS;
  let now = opensAt - 1;
  const server = await WorldServer.create({
    ...(await pgServerStorage(':memory:')), inviteCode: 'activity-survey',
    activityPeriod: { opensAt, closesAt }, now: () => now, operatorKey: 'activity-operator',
  });
  try {
    await server.listen();
    const get = (path: string, headers: Record<string, string> = {}) =>
      fetch(server.url + '/v1/activity/' + path, { headers });
    const post = (path: string, data: unknown, headers: Record<string, string> = {}) =>
      fetch(server.url + '/v1/activity/' + path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data),
      });
    const survey = 'survey/' + ACTIVITY_SURVEY_ID;
    const hall = async () => await (await get('hall')).json() as ActivityHall;
    const receipt = async (headers: Record<string, string>) => await (await get(survey, headers)).json() as ActivitySurveySession;
    const login = async (id: string, secret: string) => {
      const client = new ParlorClient(server.url, { cooId: id, cooSecret: secret });
      const joined = await client.join('activity-survey', { name: id, kind: 'pet' }, 'lobby');
      const session = await fetch(server.url + '/v1/parent/session', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: joined.ownerKey }),
      });
      expect(session.status).toBe(200);
      return { cookie: session.headers.get('set-cookie')!.split(';')[0]! };
    };
    const cooId = 'coo-activity-one';
    const cooSecret = 'activity-hall-child-secret';
    const coo = { 'x-parlor-coo': cooId, 'x-parlor-coo-secret': cooSecret };
    const parent = await login(cooId, cooSecret);
    const another = await login('coo-activity-two', 'activity-hall-another-secret');
    expect(await (await fetch(server.url + '/healthz')).json()).toMatchObject({
      capabilities: expect.arrayContaining([ACTIVITY_HALL_CAPABILITY]),
    });
    expect(await hall()).toMatchObject({ current: { status: 'upcoming', opensAt, closesAt }, past: [], serverNow: now });
    expect((await get(survey)).status).toBe(401);
    expect((await get(survey, { ...coo, 'x-parlor-coo-secret': 'activity-hall-invalid-secret' })).status).toBe(401);

    const parentSession = await receipt(parent);
    const cooSession = await receipt(coo);
    expect(parentSession).toMatchObject({ survey: { role: 'parent' }, response: null });
    expect(cooSession).toMatchObject({ survey: { role: 'coo' }, response: null });
    expect(parentSession.respondentKey).not.toBe(cooSession.respondentKey);
    expect(parentSession.survey.speech).toHaveLength(10);
    expect(cooSession.survey.speech).toHaveLength(10);
    const webInvite = await fetch(server.url + '/v1/web/invites', {
      method: 'POST', headers: { ...parent, 'content-type': 'application/json' }, body: '{}',
    });
    const { code } = await webInvite.json() as { code: string };
    expect(webInvite.status).toBe(200);
    const guest = await fetch(server.url + '/v1/web/redeem', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: '活动访客' }),
    });
    expect(guest.status).toBe(200);
    const guestSession = { cookie: guest.headers.get('set-cookie')!.split(';')[0]! };
    const bothSessions = { cookie: [guestSession.cookie, parent.cookie].join('; ') };
    expect((await get('identity', guestSession)).status).toBe(401);
    expect(await (await get('identity', bothSessions)).json()).toEqual({ respondentKey: parentSession.respondentKey });
    expect(await receipt(bothSessions)).toMatchObject({ respondentKey: parentSession.respondentKey });
    expect(await (await get(survey + '?as=parent', bothSessions)).json()).toMatchObject({
      respondentKey: parentSession.respondentKey,
    });
    const parentVote = {
      'activity-choice': { choices: ['drawing'], note: '家长补充只有自己可读' },
      'drawing-method': { choices: ['by-coo'] },
    };
    const parentBody = { respondentKey: parentSession.respondentKey, answers: parentVote };
    expect((await post(survey, parentBody, parent)).status).toBe(409);
    now = opensAt;
    expect(await hall()).toMatchObject({ current: { status: 'open' }, past: [], serverNow: now });
    expect((await post(survey, parentBody, another)).status).toBe(409);
    expect((await post(survey, parentBody, { ...parent, origin: 'https://example.test' })).status).toBe(403);
    expect((await post(survey, {
      ...parentBody,
      answers: { ...parentVote, 'speech-intro': { choices: ['start'] } },
    }, parent)).status).toBe(400);
    expect((await post(survey, parentBody, bothSessions)).status).toBe(200);
    expect((await receipt(parent)).response).toEqual({ answers: parentVote, submittedAt: now });
    expect((await receipt(another)).response).toBeNull();
    expect((await receipt(coo)).response).toBeNull();

    now += 1;
    const updatedVote = {
      ...parentVote, 'drawing-method': { choices: ['image-ai'] },
      availability: { choices: ['weekday-evening', 'weekend-evening'] },
    };
    expect((await post(survey, { ...parentBody, answers: updatedVote }, parent)).status).toBe(200);
    const speechNote = cooSession.survey.speech.find(item => item.kind === 'text')!.id;
    const cooVote = {
      'activity-choice': { choices: ['speech'] },
      'speech-intro': { choices: ['start'] },
      [speechNote]: { note: 'Coo 补充只有自己可读' },
    };
    expect((await post(survey, { respondentKey: cooSession.respondentKey, answers: cooVote }, coo)).status).toBe(200);
    expect((await hall()).current?.results).toBeUndefined();

    now = closesAt;
    expect((await post(survey, parentBody, parent)).status).toBe(409);
    expect((await receipt(parent)).response?.answers).toEqual(updatedVote);
    const closed = await hall();
    expect(closed).toMatchObject({
      current: null,
      past: [{ status: 'closed', opensAt, closesAt, results: {
        parent: { total: 1, questions: {
          'activity-choice': { total: 1, counts: { drawing: 1 } },
          'drawing-method': { total: 1, counts: { 'image-ai': 1 } },
          availability: { total: 1, counts: { 'weekday-evening': 1, 'weekend-evening': 1 } },
        } },
        coo: { total: 1, questions: {
          'activity-choice': { total: 1, counts: { speech: 1 } },
          [speechNote]: { total: 1, counts: {} },
        } },
      } }],
    });
    expect(closed.past[0]?.results?.parent.questions['drawing-method']?.counts).toEqual({ 'image-ai': 1 });
    expect(JSON.stringify(closed)).not.toContain('只有自己可读');
    expect(JSON.stringify(closed)).not.toContain(parentSession.respondentKey);
    expect((await get('operator/notes', parent)).status).toBe(403);
    const operator = { authorization: 'Bearer activity-operator' };
    expect(await (await get('operator/notes', operator)).json()).toEqual({
      notes: [
        { role: 'coo', notes: { [speechNote]: 'Coo 补充只有自己可读' } },
        { role: 'parent', notes: { 'activity-choice': '家长补充只有自己可读' } },
      ],
      next: null,
    });
  } finally {
    await server.close();
  }
});

it('网关重启后保留活动档期，已开场的活动沿用原截止时间', async () => {
  const storage = await pgServerStorage(':memory:');
  const opensAt = Date.parse(OPEN_AT);
  const closesAt = opensAt + TWO_HOURS;
  const withServer = async (now: number, activityPeriod: { opensAt: number; closesAt: number } | undefined, status: string) => {
    const server = await WorldServer.create({ ...storage, activityPeriod, now: () => now });
    try {
      await server.listen();
      const hall = await (await fetch(server.url + '/v1/activity/hall')).json() as ActivityHall;
      const period = hall.current ?? hall.past[0];
      expect(period).toMatchObject({ opensAt, closesAt, status });
    } finally {
      await server.close();
    }
  };
  await withServer(opensAt - 1, { opensAt, closesAt }, 'upcoming');
  await withServer(opensAt, undefined, 'open');
  await withServer(closesAt, { opensAt: closesAt, closesAt: closesAt + TWO_HOURS }, 'closed');
  await withServer(closesAt + 1, undefined, 'closed');
});

it('筹备时也能交反馈，只有运营能查看内容', async () => {
  const now = Date.parse(OPEN_AT);
  const server = await WorldServer.create({
    ...(await pgServerStorage(':memory:')), operatorKey: 'activity-test-operator', now: () => now,
  });
  try {
    await server.listen();
    const id = 'coo-activity-feedback';
    const secret = 'activity-feedback-child-secret';
    await new CooAccountDb(server.dbHandle).registerCoo(id, secret, 'pet', '茶客');
    const root = server.url + '/v1/activity/';
    expect(await (await fetch(root + 'hall')).json()).toMatchObject({
      current: { status: 'upcoming', opensAt: null, closesAt: null },
    });
    const headers = { 'x-parlor-coo': id, 'x-parlor-coo-secret': secret };
    const { respondentKey } = await (await fetch(root + 'identity', { headers })).json() as { respondentKey: string };
    const feedback = (message: string) => fetch(root + 'feedback', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ respondentKey, message }),
    });
    expect((await feedback('   ')).status).toBe(400);
    expect((await feedback('字'.repeat(1_001))).status).toBe(400);
    expect((await feedback('建议多安排一两个时段 🎨')).status).toBe(200);
    expect((await fetch(root + 'operator/feedback', { headers })).status).toBe(403);
    const list = await fetch(root + 'operator/feedback', { headers: { authorization: 'Bearer activity-test-operator' } });
    expect(await list.json()).toEqual({
      feedback: [{ id: expect.any(Number), role: 'coo', message: '建议多安排一两个时段 🎨', createdAt: now }],
      next: null,
    });
    for (let count = 0; count < 4; count++) expect((await feedback('再提个建议')).status).toBe(200);
    expect((await feedback('达到限频')).status).toBe(429);
  } finally {
    await server.close();
  }
});

it('公开档期查询按来源限频，另一来源和下一时间窗仍可查询', async () => {
  let now = Date.parse(OPEN_AT);
  const server = await WorldServer.create({
    ...(await pgServerStorage(':memory:')), now: () => now, trustLoopbackProxy: true,
  });
  try {
    await server.listen();
    const statusFor = async (ip: string) => {
      const response = await fetch(server.url + '/v1/activity/hall', { headers: { 'x-forwarded-for': ip } });
      await response.json();
      return response.status;
    };
    for (let count = 0; count < 120; count++) expect(await statusFor('198.51.100.1')).toBe(200);
    expect(await statusFor('198.51.100.1')).toBe(429);
    expect(await statusFor('198.51.100.2')).toBe(200);
    now += 60_000;
    expect(await statusFor('198.51.100.1')).toBe(200);
  } finally {
    await server.close();
  }
});
