import type { ActivityHall } from '../../src/room/activity-survey-protocol.ts';

const MIN_REFRESH_MS = 1_000;
const MAX_REFRESH_MS = 2_000_000_000;

export function activityRefreshDelay(hall: ActivityHall, clientNow: number, requestMs: number): number | undefined {
  const period = hall.current;
  const next = period?.status === 'upcoming' ? period.opensAt
    : period?.status === 'open' ? period.closesAt : null;
  if (next === null) return undefined;

  // The server sampled its clock during the request. Use the full elapsed time as an upper bound
  // so a reply arriving after the boundary is retried promptly without relying on the browser clock.
  const estimatedNow = hall.serverNow === undefined ? clientNow : hall.serverNow + requestMs;
  return Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, next - estimatedNow + MIN_REFRESH_MS));
}
