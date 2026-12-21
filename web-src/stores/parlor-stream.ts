import { watch } from 'vue';
import { api, scopedPath } from '../api/client.ts';
import { noteChatEvent, noteTableSpeech, resetChatState, TABLE_SOCIAL_GAMES } from './chat.ts';
import { noteWhisper, open as openDmWindow } from './dm.ts';
import { resetMailState } from './mail.ts';
import { seat, readStoredSeat } from './session.ts';
import { view } from './view.ts';
import type { ChatEvent, Snapshot } from '../api/types.ts';
import { rewoundStreamSince, STREAM_SINCE_HEADER } from '../../src/protocol/stream-protocol.ts';
import { snapshot, offset, latest, connection, log, seatKey, serverNow, flow } from './parlor-state.ts';
import { tableIdOf, activeTable, tableChatAvailable } from './parlor-table.ts';

interface StreamHooks {
  handleExpiredSeat(token: string): Promise<void>;
  syncLocation(): Promise<boolean>;
  scheduleTableRefresh(delay?: number): void;
}

export function createStream({ handleExpiredSeat, syncLocation, scheduleTableRefresh }: StreamHooks) {
  let reconnectFailures = 0;
  const seen = new Set<number>();
  let ledgerTimer: number | undefined;

  watch(seatKey, () => flow.refreshTask?.controller.abort(), { flush: 'sync' });

  /** 去重后追加；上限 300 条，和旧版一样只留最近的。 */
  function pushLog(event: ChatEvent): void {
    if ((event.type === 'parlor.joined' || event.type === 'parlor.left') && event.data?.presenceWeb === false) return;
    if (typeof event.seq === 'number') {
      if (seen.has(event.seq)) return;
      seen.add(event.seq);
      if (seen.size > 4000) {
        const keep = [...seen].sort((a, b) => b - a).slice(0, 2000);
        seen.clear();
        keep.forEach((seq) => seen.add(seq));
      }
    }
    log.value = [...log.value, event].slice(-300);
  }

  /** 换席位或网关校正游标后，旧序号不再用于去重或判断牌桌新旧。 */
  function resetRoomStreamState(since: number): void {
    flow.syncEpoch += 1;
    flow.roomStreamEpoch += 1;
    flow.appliedTableSeq = flow.tableTargetSeq = 0;
    flow.tableQueued = false;
    window.clearTimeout(flow.tableTimer);
    window.clearTimeout(ledgerTimer);
    flow.tableTimer = ledgerTimer = undefined;
    log.value = [];
    seen.clear();
    latest.value = since;
    offset.value = 0;
    snapshot.value = null;
    resetChatState();
  }

  function resetRoomState(): void {
    resetRoomStreamState(0);
    resetMailState();
  }

  /** 首屏补历史；拿不到不影响开局。 */
  async function seedLog(): Promise<void> {
    const key = seatKey();
    const epoch = flow.roomStreamEpoch;
    try {
      const page = await api<{ events?: ChatEvent[] }>('/v1/replay?limit=80');
      if (key !== seatKey() || epoch !== flow.roomStreamEpoch) return;
      for (const event of page.events || []) pushLog(event);
      log.value = [...log.value].sort((a, b) => (a.seq || 0) - (b.seq || 0));
    } catch {
      /* 回放失败就等 SSE */
    }
  }

  const waitForSnapshotRetry = (delay: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => { window.clearTimeout(timer); reject(signal.reason); };
    const timer = window.setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, delay);
    signal.addEventListener('abort', cancel, { once: true });
  });

  async function refreshSnapshot(): Promise<void> {
    if (!seat.value) return;
    const key = seatKey();
    if (flow.refreshTask?.key === key && !flow.refreshTask.controller.signal.aborted) return flow.refreshTask.promise;
    const epoch = flow.syncEpoch;
    const coveredSeq = flow.tableTargetSeq;
    const controller = new AbortController();
    const { signal } = controller;
    const stillSeated = () => key === seatKey() && key === seatKey(readStoredSeat());
    const task = { key, controller, promise: Promise.resolve(), rosterChanged: false };
    task.promise = (async () => {
      const deadline = window.setTimeout(() => controller.abort(new DOMException('快照请求超时', 'TimeoutError')), 25_000);
      try {
        let next: Snapshot;
        for (let attempt = 0; ; attempt++) {
          try {
            task.rosterChanged = false;
            next = await api<Snapshot>('/v1/room?limit=1', { signal });
            break;
          } catch (error) {
            const { status, retryAfterMs = 1000 } = error as { status?: number; retryAfterMs?: number };
            if (status !== 429 || attempt >= 2 || retryAfterMs > 5000) throw error;
            if (!stillSeated()) return;
            await waitForSnapshotRetry(retryAfterMs, signal);
            if (!stillSeated()) return;
          }
        }
        if (!stillSeated() || epoch !== flow.syncEpoch) return;
        flow.syncEpoch += 1;
        snapshot.value = next;
        flow.appliedTableSeq = Math.max(flow.appliedTableSeq, coveredSeq);
        offset.value = next.now - Date.now();
        // 首屏未落地时，提前接入的 SSE 可能已经推进牌桌游标。
        if (flow.tableTargetSeq > flow.appliedTableSeq) scheduleTableRefresh(0);
      } catch (error) {
        if (key !== seatKey() || (signal.aborted && !stillSeated())) return;
        if ((error as { status?: number }).status === 401) {
          await handleExpiredSeat((error as { seatToken?: string }).seatToken || seat.value?.token || '');
        }
        throw error;
      } finally {
        window.clearTimeout(deadline);
        if (flow.refreshTask === task) {
          flow.refreshTask = undefined;
          // 入离事件可能发生在本次读取名单之后，等请求结束再合并补读。
          if (task.rosterChanged && stillSeated()) scheduleRefresh(1000);
        }
      }
    })();
    flow.refreshTask = task;
    return task.promise;
  }

  /** 开局押注与终局改变账本；单独刷新，不让成功动作等待另一次网络请求。 */
  function scheduleLedgerRefresh(delay = 200): void {
    if (!seat.value || ledgerTimer) return;
    ledgerTimer = window.setTimeout(async () => {
      ledgerTimer = undefined;
      const key = seatKey();
      try {
        const body = await api<{ ledger?: Record<string, unknown> }>('/v1/me/ledger');
        if (key === seatKey() && snapshot.value && body.ledger) snapshot.value = { ...snapshot.value, ledger: body.ledger };
      } catch { /* 账本失败不改变已确认动作，下次快照仍可恢复。 */ }
    }, delay);
  }

  function scheduleRefresh(delay = 120): void {
    if (!seat.value || flow.refreshTimer) return;
    flow.refreshTimer = window.setTimeout(async () => {
      flow.refreshTimer = undefined;
      try {
        await refreshSnapshot();
      } catch (error) {
        if ((error as { status?: number }).status === 401) {
          await handleExpiredSeat((error as { seatToken?: string }).seatToken || seat.value?.token || '');
        }
      }
    }, delay);
  }

  function handleEvent(event: ChatEvent): void {
    if (typeof event.seq !== 'number') return;
    latest.value = Math.max(latest.value, event.seq);
    pushLog(event);
    const type = event.type || '';
    if (!((type === 'parlor.joined' || type === 'parlor.left') && event.data?.presenceWeb === false)) noteChatEvent(event);
    if (type === 'parlor.table.say' && view.value === 'table' && tableChatAvailable.value
      && activeTable.value?.status !== 'open' && TABLE_SOCIAL_GAMES.includes(activeTable.value?.game ?? '')) {
      noteTableSpeech(event, tableIdOf(activeTable.value), serverNow());
    }
    if (type === 'parlor.whisper') noteWhisper();
    if (type === 'parlor.joined' || type === 'parlor.left') {
      if (flow.refreshTask?.key === seatKey() && !flow.refreshTask.controller.signal.aborted) flow.refreshTask.rosterChanged = true;
      else scheduleRefresh(1000);
    }
    if (type === 'parlor.ledger') {
      scheduleRefresh(120);
    }
    if (type.startsWith('parlor.table.') && type !== 'parlor.table.say') {
      flow.tableTargetSeq = Math.max(flow.tableTargetSeq, event.seq);
      if (event.seq > flow.appliedTableSeq) scheduleTableRefresh();
      if (type === 'parlor.table.end' || type === 'parlor.table.cancel') scheduleLedgerRefresh();
    }
  }

  function connect(refreshOnOpen = true): void {
    const currentSeat = seat.value;
    if (!currentSeat) return;
    disconnect();
    performance.clearMarks('parlor:sse-first-frame');
    connection.value = 'connecting';
    const source = new AbortController();
    flow.stream = source;
    void readRoomStream(latest.value, currentSeat.token, source, refreshOnOpen);
  }

  async function readRoomStream(since: number, token: string, source: AbortController, refreshOnOpen: boolean): Promise<void> {
    let watchdog: number | undefined;
    const arm = () => {
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => source.abort(), 45_000);
    };
    try {
      arm();
      const path = scopedPath('/v1/stream?cap=seat-location-v1&since=' + since);
      const response = await fetch(path, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', 'X-Parlor-Stream': 'compact-table-v1' },
        signal: source.signal,
      });
      if (flow.stream !== source || !response.ok || !response.body) return;
      const rewoundSince = rewoundStreamSince(response.headers.get(STREAM_SINCE_HEADER), since);
      if (rewoundSince !== undefined) {
        flow.refreshTask?.controller.abort();
        resetRoomStreamState(rewoundSince);
        refreshOnOpen = true;
        void seedLog();
      }
      connection.value = 'on';
      reconnectFailures = 0;
      if (openDmWindow.value || refreshOnOpen) noteWhisper();
      if (refreshOnOpen) scheduleRefresh();
      else if (snapshot.value && seat.value && snapshot.value.id === seat.value.room) {
        snapshot.value = { ...snapshot.value, online: [...new Set([...(snapshot.value.online || []), seat.value.seatId])] };
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      let firstFrame = true;
      while (flow.stream === source) {
        const { value, done } = await reader.read();
        if (done || flow.stream !== source) return;
        arm();
        buffer += value;
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          if (firstFrame) {
            performance.mark('parlor:sse-first-frame');
            firstFrame = false;
          }
          const data = buffer.slice(0, boundary.index).split(/\r?\n/)
            .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          buffer = buffer.slice(boundary.index + boundary[0].length);
          if (!data) continue;
          let event: ChatEvent;
          try { event = JSON.parse(data) as ChatEvent; } catch { continue; }
          try { handleEvent(event); } catch (error) { console.error('客厅事件处理失败', error); }
        }
      }
    } catch { /* The current stream reconnects below. */ }
    finally {
      window.clearTimeout(watchdog);
      source.abort();
      if (flow.stream === source) {
        flow.stream = null;
        connection.value = 'off';
        const delay = Math.min(30000, 3000 * 2 ** Math.min(reconnectFailures++, 4)) + Math.floor(Math.random() * 1500);
        flow.reconnectTimer = window.setTimeout(() => { void syncLocation().then(() => { if (seat.value && !flow.stream) connect(); }); }, delay);
      }
    }
  }

  function disconnect(): void {
    window.clearTimeout(flow.reconnectTimer);
    flow.reconnectTimer = undefined;
    if (flow.stream) {
      flow.stream.abort();
      flow.stream = null;
    }
    connection.value = 'idle';
  }

  return {
    resetRoomState,
    seedLog,
    refreshSnapshot,
    scheduleLedgerRefresh,
    scheduleRefresh,
    connect,
    disconnect,
  };
}
