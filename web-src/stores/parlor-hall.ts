import { computed, ref, watch } from 'vue';
import { api } from '../api/client.ts';
import { seat } from './session.ts';
import type { Directory, HallPayload, HallSeat, RoomCard } from '../api/types.ts';
import type { TableRecruitment } from '../../src/protocol/table-discovery-protocol.ts';
import { snapshot, seatKey } from './parlor-state.ts';

export const hallSeats = ref<HallSeat[]>([]);
export const onlineHallSeats = computed(() => {
  const hall = snapshot.value?.id === 'hall' ? snapshot.value : null;
  const seats = hall?.seats ?? hallSeats.value;
  if (!Array.isArray(hall?.online)) return seats;
  const online = new Set(hall.online);
  return seats.filter((person) => online.has(person.id));
});
export const recruitments = ref<TableRecruitment[]>([]);
export const rooms = ref<RoomCard[]>([]);
export const hallLoaded = ref(false);
export const hallError = ref('');
export const roomDirectoryError = ref('');
let hallTask: { promise: Promise<void> } | undefined;
let directoryTask: { promise: Promise<void> } | undefined;
let hallAt = 0;
let directoryAt = 0;

watch(() => seat.value?.cooId, () => {
  directoryTask = hallTask = undefined;
  directoryAt = hallAt = 0;
  rooms.value = [];
  hallSeats.value = [];
  recruitments.value = [];
  hallLoaded.value = false;
  roomDirectoryError.value = hallError.value = '';
}, { flush: 'sync' });

const HALL_CACHE_MS = 8000;

export function createDirectory(handleExpiredSeat: (token: string) => Promise<void>) {
  async function loadRoomDirectory(force = false): Promise<void> {
    const cfg = seat.value;
    if (!cfg) return;
    if (directoryTask) return directoryTask.promise;
    if (!force && hallLoaded.value && Date.now() - directoryAt < HALL_CACHE_MS) return;
    const task = { promise: Promise.resolve() };
    directoryTask = task;
    task.promise = (async () => {
      try {
        const directory = await api<Directory>('/v1/rooms?all=1');
        if (directoryTask !== task) return;
        rooms.value = (directory.rooms || []).filter((room) => !room.archived);
        directoryAt = Date.now();
        hallLoaded.value = true;
        roomDirectoryError.value = '';
      } catch (error) {
        if (directoryTask !== task) return;
        if ((error as { status?: number }).status === 401) await handleExpiredSeat(cfg.token);
        if (directoryTask === task) roomDirectoryError.value = (error as Error).message || String(error);
      } finally {
        if (directoryTask === task) directoryTask = undefined;
      }
    })();
    return task.promise;
  }

  async function loadHallSummary(force: boolean): Promise<void> {
    const cfg = seat.value;
    if (!cfg) return;
    if (hallTask) return hallTask.promise;
    if (!force && hallAt && Date.now() - hallAt < HALL_CACHE_MS) return;
    const current = snapshot.value;
    const hasHallRoster = cfg.room === 'hall' && current?.id === 'hall'
      && current.seat?.id === cfg.seatId && Array.isArray(current.seats);
    const path = '/v1/hall?includeRooms=0' + (hasHallRoster ? '&includeSeats=0&includeOnline=1' : '');
    const task = { promise: Promise.resolve() };
    hallTask = task;
    task.promise = (async () => {
      try {
        const payload = await api<HallPayload>(path);
        if (hallTask !== task) return;
        if (!hasHallRoster || payload.hall?.seats) hallSeats.value = payload.hall?.seats ?? [];
        if (hasHallRoster && snapshot.value === current && seatKey(cfg) === seatKey() && Array.isArray(payload.hall?.online)) {
          snapshot.value = { ...current, online: payload.hall.online };
        }
        recruitments.value = payload.recruitments || [];
        hallAt = Date.now();
        hallError.value = '';
      } catch (error) {
        if (hallTask !== task) return;
        if ((error as { status?: number }).status === 401) await handleExpiredSeat(cfg.token);
        if (hallTask === task) hallError.value = (error as Error).message || String(error);
      } finally {
        if (hallTask === task) hallTask = undefined;
      }
    })();
    return task.promise;
  }

  async function loadHall(force = false): Promise<void> {
    await Promise.all([loadHallSummary(force), loadRoomDirectory(force)]);
  }

  return {
    loadRoomDirectory,
    loadHall,
  };
}
