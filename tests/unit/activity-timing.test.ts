import { expect, it } from 'vitest';
import type { ActivityHall, ActivityPeriod } from '../../src/protocol/activity-survey-protocol.ts';
import { activityRefreshDelay, activityRetryDelay } from '../../web-src/lib/activity-timing.ts';

const period: ActivityPeriod = {
  id: 'activity-0', title: '第 0 期', description: '', status: 'upcoming', opensAt: 10_000, closesAt: 20_000,
};
const hall: ActivityHall = { current: period, past: [] };

it.each([
  ['upcoming', period.opensAt!],
  ['open', period.closesAt!],
] as const)('活动状态 %s 的响应跨过边界时仍会刷新', (status, boundary) => {
  const current = { ...period, status };
  expect(activityRefreshDelay({ ...hall, current, serverNow: boundary - 100 }, 1, 200)).toBe(1_000);
  expect(activityRefreshDelay({ ...hall, current }, boundary + 100, 200)).toBe(1_000);
});

it('新版网关用同次响应的时间抵消浏览器快慢', () => {
  const timed = { ...hall, serverNow: 5_000 };
  expect(activityRefreshDelay(timed, 5, 100)).toBe(5_900);
  expect(activityRefreshDelay(timed, 1_000_000, 100)).toBe(5_900);
  expect(activityRefreshDelay(hall, 5_000, 100)).toBe(6_000);
});

it('无档期和已收卷不安排刷新，长档期限制定时器范围', () => {
  expect(activityRefreshDelay({ ...hall, current: null }, 1, 0)).toBeUndefined();
  expect(activityRefreshDelay({ ...hall, current: { ...period, opensAt: null } }, 1, 0)).toBeUndefined();
  expect(activityRefreshDelay({ ...hall, current: { ...period, status: 'closed' } }, 1, 0)).toBeUndefined();
  expect(activityRefreshDelay({ ...hall, current: { ...period, opensAt: 3_000_000_000 } }, 1, 0)).toBe(2_000_000_000);
});

it('开收卷请求临时失败会重试，退避上限为 30 秒', () => {
  expect(activityRetryDelay(502, 0)).toBe(2_000);
  expect(activityRetryDelay(undefined, 1)).toBe(4_000);
  expect(activityRetryDelay(408, 2)).toBe(8_000);
  expect(activityRetryDelay(429, 3)).toBe(16_000);
  expect(activityRetryDelay(503, 6)).toBe(30_000);
});

it('明确未开放和权限错误不自动重试', () => {
  expect(activityRetryDelay(404, 0)).toBeUndefined();
  expect(activityRetryDelay(403, 0)).toBeUndefined();
});
