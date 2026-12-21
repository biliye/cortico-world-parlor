import { ref } from 'vue';
import { seat } from './session.ts';
import type { ChatEvent, SeatConfig, Snapshot } from '../api/types.ts';

export const snapshot = ref<Snapshot | null>(null);
export const offset = ref(0);
export const latest = ref(0);
export const connection = ref<'idle' | 'connecting' | 'on' | 'off'>('idle');
export const bootError = ref('');
export const log = ref<ChatEvent[]>([]);
export const roomTransition = ref<{ from: string; to: string; name: string; error: string } | null>(null);

export function seatKey(cfg: SeatConfig | null = seat.value): string {
  return cfg ? JSON.stringify([cfg.room, cfg.seatId, cfg.token, cfg.cooId]) : '';
}

export function serverNow(): number {
  return Date.now() + offset.value;
}

/** 单次浏览器会话内共用的并发状态，不参与视图响应式追踪。 */
export const flow = {
  stream: null as AbortController | null,
  reconnectTimer: undefined as number | undefined,
  refreshTimer: undefined as number | undefined,
  refreshTask: undefined as { key: string; controller: AbortController; promise: Promise<void>; rosterChanged: boolean } | undefined,
  roomStreamEpoch: 0,
  syncEpoch: 0,
  appliedTableSeq: 0,
  tableTargetSeq: 0,
  tableTimer: undefined as number | undefined,
  tableQueued: false,
  switching: false,
  acting: false,
};
