import { api, beginGlobalEntry, finishGlobalEntry, IdentityExpiredError, parentPlay, takeKeyFromHash } from '../api/client.ts';
import { seatChanged } from '../lib/seat-switch.ts';
import { decideExpiredSeat } from '../lib/seat-errors.ts';
import { SEAT_EXPIRED_MESSAGE } from '../lib/join.ts';
import { saveSeat, seat, clearSeat, readStoredSeat, adoptSeat, STORE_KEY } from './session.ts';
import { showToast } from './ui.ts';
import { backToRoom, readView } from './view.ts';
import type { Snapshot } from '../api/types.ts';
import type { TableEntryResponse } from '../../src/protocol/table-discovery-protocol.ts';
import type { WebSeatEntry } from '../api/web-player.ts';
import { snapshot, offset, latest, roomTransition, seatKey, flow } from './parlor-state.ts';
import { rooms, hallError } from './parlor-hall.ts';
import type { createStream } from './parlor-stream.ts';
import { newRequestId } from '../lib/request-id.ts';

export function createNavigation(stream: ReturnType<typeof createStream>) {
  const { resetRoomState, seedLog, refreshSnapshot, connect, disconnect } = stream;

  /**
   * 地址栏里那把家长钥匙的页内副本。
   *
   * `#key=` 取到就立刻从地址栏抹掉（不进历史、不会被复制外发），但第一次请求可能根本没到
   * 服务器（断网、超时）。旧页在这里留了一份内存副本供重试，Vue 照做：**只有换到席位、
   * 或已经转交统一身份之后才清掉**，否则失败一次就再也拼不回这把钥匙。
   */
  let entryKey = '';
  /**
   * 统一身份回跳票据的页内副本（`#identity=…&state=…`）。
   *
   * 和钥匙一样，地址栏一进来就抹掉，但换席位请求可能断在网络上；旧页在 `catch` 里
   * 直接渲染离线页，票据就丢了，重试一次请求都不发。这里留到换到席位为止。
   * 票据本身失效（`IdentityExpiredError`）则立刻清掉——再试也是同一句，得回上一页重新授权。
   */
  let identityTicket = '';
  let identityState = '';
  let locationTask: { key: string; promise: Promise<boolean> } | undefined;
  let sharedSeatPending = false;

  function replaceRoomUrl(room: string, resetView = true): void {
    const params = new URLSearchParams(location.search);
    params.set('room', room);
    if (resetView && !['story', 'divination', 'activity'].includes(params.get('view') || '')) {
      params.delete('table');
      params.delete('view');
    }
    history.replaceState({ ...history.state, parlor: true }, '', location.pathname + '?' + params);
  }

  /** 各窗口跟随同一身份的最新席位；不向服务器发起换厅，也不回写共享存储。 */
  function adoptSharedSeat(): boolean {
    const stored = readStoredSeat();
    const previous = seat.value;
    if (seatKey(stored) === seatKey()) return false;
    disconnect();
    window.clearTimeout(flow.refreshTimer);
    flow.refreshTimer = undefined;
    roomTransition.value = null;
    const moved = !stored || !previous || stored.room !== previous.room
      || stored.seatId !== previous.seatId || stored.cooId !== previous.cooId;
    if (moved) { resetRoomState(); backToRoom(); }
    else flow.syncEpoch += 1; // 同席位只换令牌，保留牌桌视图及输入。
    adoptSeat(stored, stored ? '' : '这台浏览器的席位已退出，请重新加入。');
    if (stored) replaceRoomUrl(stored.room, moved);
    return true;
  }

  /** storage事件本身可能迟到：只读此刻存储，不采用event.newValue。 */
  function onSeatStorage(event: StorageEvent): void {
    if (event.key !== STORE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorage) return;
    if (flow.switching) {
      sharedSeatPending = true;
      if (flow.refreshTask && seatKey(readStoredSeat()) !== flow.refreshTask.key) flow.refreshTask.controller.abort();
      return;
    }
    void followSharedSeat();
  }

  async function followSharedSeat(): Promise<void> {
    await syncLocation();
    if (seat.value && !flow.stream) connect();
  }

  /**
   * 席位令牌失效（401）分两种：存着的令牌就是刚失败的那个 → 真失效，清掉回加入页；
   * 存的已经换了（别的标签页换过席位）→ 就地采用新席位，不能重载旧地址或删新令牌。
   * 与旧 play.js 的 handleExpiredSeat 同一套判断。
   */
  async function handleExpiredSeat(token: string): Promise<void> {
    if (flow.switching || readPendingEntry()) return;
    if (!locationTask && token === seat.value?.token && await syncLocation()) { connect(); return; }
    const decision = decideExpiredSeat(
      token,
      readStoredSeat()?.token ?? null,
      seat.value?.token ?? null,
    );
    if (decision === 'ignore') return;
    if (decision === 'reload') {
      // 兼容纯判断函数的旧分支名；实际恢复不再重载页面。
      adoptSharedSeat();
      void followSharedSeat();
      return;
    }
    disconnect();
    clearSeat(SEAT_EXPIRED_MESSAGE);
  }

  async function syncLocation(): Promise<boolean> {
    if (flow.switching) return false;
    const adopted = adoptSharedSeat();
    if (roomTransition.value) return false;
    const cfg = seat.value;
    if (!cfg) return adopted;
    const key = seatKey();
    if (locationTask?.key === key) return locationTask.promise;
    const task = { key, promise: Promise.resolve(false) };
    task.promise = (async () => {
      let changed = adopted;
      try {
        const current = await api<{ room:string|null;seat:{id:string;name:string}|null }>('/v1/me/location');
        if (flow.switching || roomTransition.value) return false;
        if (!current?.room || !current.seat || key !== seatKey()) return false;
        // 另一窗可能刚完成换厅但storage事件尚未分发，旧位置响应不能写回覆盖它。
        if (seatKey(readStoredSeat()) !== key) {
          adoptSharedSeat(); void followSharedSeat(); return true;
        }
        if (current.room !== cfg.room || current.seat.id !== cfg.seatId) {
          disconnect(); resetRoomState(); backToRoom();
          saveSeat({ ...cfg, room:current.room, seatId:current.seat.id, name:current.seat.name });
          replaceRoomUrl(current.room);
          changed = true;
          showToast(current.room === 'hall' ? '席位已更新，现已回到大厅。' : '席位已更新，已跟随到当前客厅。');
        }
        if (changed) { await refreshSnapshot(); void seedLog(); }
        return changed;
      } catch (error) {
        if (key !== seatKey()) return false;
        if (adoptSharedSeat()) { void followSharedSeat(); return true; }
        if ((error as { status?: number }).status === 401) {
          disconnect(); resetRoomState(); clearSeat(SEAT_EXPIRED_MESSAGE);
        }
        return changed;
      }
      finally { if (locationTask === task) locationTask = undefined; }
    })();
    locationTask = task;
    return task.promise;
  }

  /** 退厅只撤销席位。网页会话由入场页继续使用。 */
  async function leaveRoom(): Promise<boolean> {
    const cfg = seat.value;
    if (!cfg || flow.switching) return false;
    if (flow.acting) {
      showToast('上一操作正在处理，请稍后再离开客厅。', 'bad');
      return false;
    }
    flow.switching = true;
    const key = seatKey(cfg);
    disconnect();
    try {
      const current = await api<{ room: string | null; seat: { id: string } | null }>('/v1/me/location');
      if (seatKey() !== key || seatKey(readStoredSeat()) !== key) {
        sharedSeatPending = true;
        return false;
      }
      if (current.seat) {
        if (current.seat.id !== cfg.seatId) {
          sharedSeatPending = true;
          showToast('席位已变化，请确认当前客厅后再离开。', 'bad');
          return false;
        }
        const result = await api<{ ok: true }>('/v1/me/leave', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seatId: current.seat.id }),
        });
        if (result?.ok !== true) throw new Error('暂时未确认是否退厅，请重试。');
      }
      if (seatKey() !== key || seatKey(readStoredSeat()) !== key) {
        sharedSeatPending = true;
        return false;
      }
      resetRoomState();
      roomTransition.value = null;
      // 未列出的客厅不会出现在公开目录里，保留原厅供本人再次选择。
      const room = current.room || cfg.room;
      const url = room ? '/play?' + new URLSearchParams({ room }) : '/play';
      history.replaceState({ ...history.state, parlor: true }, '', url);
      readView();
      clearSeat('已离开客厅。你可以重新选择要进入的客厅。');
      return true;
    } catch (error) {
      sharedSeatPending = true;
      showToast((error as Error).message || '暂时未确认是否退厅，请重试。', 'bad');
      return false;
    } finally {
      flow.switching = false;
      if (sharedSeatPending) { sharedSeatPending = false; void followSharedSeat(); }
      else if (seat.value && !flow.stream) connect();
    }
  }

  /** 服务器确认换席位后就地加载目的地，不再重载整页和串行等待聊天历史。 */
  async function goRoom(id: string, targetTable = '', replace = false): Promise<boolean> {
    const cfg = seat.value;
    // 启动时快照还没到，用席位里记着的客厅当出发地。
    const from = cfg?.room || snapshot.value?.id || '';
    if (!cfg || !from || flow.switching) return false;
    if (id === from) return true;
    if (flow.acting) {
      showToast('上一操作正在处理，请稍后再换客厅。', 'bad');
      return false;
    }
    flow.switching = true;
    const key = seatKey();
    const previousTransition = roomTransition.value;
    roomTransition.value = {
      from: from === 'hall' ? '大厅' : (snapshot.value?.name || '客厅'),
      to: id,
      name: id === 'hall' ? '大厅' : (rooms.value.find(room => room.id === id)?.name || '客厅'),
      error: '',
    };
    disconnect();
    window.clearTimeout(flow.refreshTimer);
    flow.refreshTimer = undefined;
    let movedSeat = false;
    try {
      const moved = await api<{ room: string; token: string; seat: { id: string; name: string }; snapshot?: Snapshot }>(
        `/v1/rooms/${encodeURIComponent(from)}/switch`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: id, includeSnapshot: true }) },
      );
      if (key !== seatKey() || seatKey(readStoredSeat()) !== key) {
        sharedSeatPending = true;
        roomTransition.value = null;
        return false;
      }
      saveSeat({ ...cfg, room: moved.room, token: moved.token, seatId: moved.seat.id, name: moved.seat.name });
      movedSeat = true;
      resetRoomState();
      const params = new URLSearchParams(location.search);
      params.set('room', moved.room);
      params.delete('view');
      params.delete('table');
      if (targetTable) {
        params.set('view', 'table');
        params.set('table', targetTable);
      }
      history[replace ? 'replaceState' : 'pushState']({ parlor: true }, '', '/play?' + params.toString());
      readView();
      return await finishRoomTransition(moved.snapshot);
    } catch (error) {
      if (movedSeat) {
        if (roomTransition.value) roomTransition.value.error = (error as Error).message || '暂时没有读到目的地，请重试。';
        return false;
      }
      roomTransition.value = previousTransition;
      if ((error as { status?:number }).status === 401) sharedSeatPending = true;
      if ((error as { status?:number }).status === 403) await syncLocation();
      hallError.value = (error as Error).message || '换不了客厅';
      showToast(hallError.value, 'bad');
      if (seat.value?.token === cfg.token && !roomTransition.value) connect();
      return false;
    } finally {
      flow.switching = false;
      if (sharedSeatPending) { sharedSeatPending = false; void followSharedSeat(); }
    }
  }

  /** 换席位已经成功时，重试只补目的地快照，不能再发一次换厅请求。 */
  async function finishRoomTransition(initial?: Snapshot): Promise<boolean> {
    const transition = roomTransition.value;
    if (!transition) return false;
    const key = seatKey();
    const stillMoving = () => transition === roomTransition.value && key === seatKey() && key === seatKey(readStoredSeat());
    transition.error = '';
    try {
      if (initial && initial.id === seat.value?.room && initial.seat?.id === seat.value?.seatId) {
        flow.syncEpoch += 1;
        snapshot.value = initial;
        offset.value = initial.now - Date.now();
      } else {
        if (!flow.stream && flow.reconnectTimer === undefined) connect(false);
        await refreshSnapshot();
      }
      if (!stillMoving()) return false;
      const next = snapshot.value;
      if (!next || next.id !== seat.value?.room) throw new Error('暂时没有读到目的地，请重试。');
      latest.value = Math.max(latest.value, next.latest || 0);
      if (!flow.stream && flow.reconnectTimer === undefined) connect(false);
      void seedLog();
      roomTransition.value = null;
      return true;
    } catch (error) {
      if (stillMoving()) transition.error = (error as Error).message || '暂时没有读到目的地，请重试。';
      return false;
    }
  }

  /** 地址栏里的 ?room= 与当前席位不同就换过去；分享/邀请链接靠它生效。 */
  async function syncRouteRoom(): Promise<boolean> {
    const wanted = new URLSearchParams(location.search).get('room') || '';
    if (!seat.value || !wanted || wanted === seat.value.room) return false;
    return goRoom(wanted, new URLSearchParams(location.search).get('table') || '', true);
  }

  /** 大厅匹配/定向入桌共用服务端事务，失败时不会只换了厅却没坐下。 */
  type EntryTarget = { game: string } | { room: string; table: string };
  const ENTRY_PENDING_KEY = 'parlor-table-entry-pending';
  let pendingEntry: { sourceSeatId: string; requestId: string; target: EntryTarget } | null = null;
  function readPendingEntry(): typeof pendingEntry {
    try {
      const saved = JSON.parse(sessionStorage.getItem(ENTRY_PENDING_KEY) || 'null');
      if (saved?.sourceSeatId === seat.value?.seatId && typeof saved.requestId === 'string' && saved.target
        && (typeof saved.target.game === 'string' || (typeof saved.target.room === 'string' && typeof saved.target.table === 'string'))) return saved;
    } catch { /* 不支持会话存储时用内存保留重试编号。 */ }
    return pendingEntry?.sourceSeatId === seat.value?.seatId ? pendingEntry : null;
  }
  function savePendingEntry(value: typeof pendingEntry): void {
    pendingEntry = value;
    try { if (value) sessionStorage.setItem(ENTRY_PENDING_KEY, JSON.stringify(value)); else sessionStorage.removeItem(ENTRY_PENDING_KEY); } catch { /* 私密浏览 */ }
  }

  async function enterDiscoveredTable(target: { game: string } | { room: string; table: string }): Promise<boolean> {
    if (flow.switching || flow.acting || !seat.value) return false;
    flow.switching = true;
    const cfg = seat.value;
    const key = seatKey();
    const previous = readPendingEntry();
    const entry = previous || { sourceSeatId: cfg.seatId, requestId: newRequestId(), target };
    if (previous) showToast('正在确认上一次加入的结果…');
    savePendingEntry(entry);
    let unresolved = true;
    let navigating = false;
    disconnect();
    try {
      const send = () => api<TableEntryResponse>('/v1/table-entry', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...entry.target, requestId: entry.requestId }),
      });
      let result: TableEntryResponse;
      try { result = await send(); } catch (error) {
        if (!(error instanceof TypeError) && (error as Error).name !== 'TimeoutError') throw error;
        if (key !== seatKey() || seatKey(readStoredSeat()) !== key) { unresolved = false; sharedSeatPending = true; savePendingEntry(null); return false; }
        result = await send();
      }
      unresolved = false;
      savePendingEntry(null);
      if (key !== seatKey() || seatKey(readStoredSeat()) !== key) { sharedSeatPending = true; return false; }
      if (!result.matched) {
        showToast('暂时没有合适的开放牌桌，你仍在原来的客厅。');
        return false;
      }
      saveSeat({ ...cfg, room: result.room, token: result.token, seatId: result.seat.id, name: result.seat.name });
      navigating = true;
      location.assign('/play?' + new URLSearchParams({ room: result.room, view: 'table', table: result.tableId }));
      return true;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status && status < 500) { unresolved = false; savePendingEntry(null); }
      if (unresolved) {
        const message = '加入结果尚未确认，请重试或刷新页面，系统会确认同一次请求。';
        showToast(message, 'bad');
        throw new Error(message);
      }
      showToast((error as { status?: number }).status === 404 ? '服务器尚未支持匹配，或这张桌已经关闭，请刷新后重试。' : ((error as Error).message || '加入牌桌失败'), 'bad');
      throw error;
    } finally {
      flow.switching = false;
      if (sharedSeatPending) { sharedSeatPending = false; void followSharedSeat(); }
      // 结果不确定时保留原凭证与编号；不能让旧 SSE 的 401 把恢复入口清掉。
      if (!unresolved && !navigating && seat.value?.token === cfg.token) connect();
    }
  }

  /** 首次进入：钥匙/统一身份票据 → 取第一份快照 → 连 SSE。没有席位时返回 false。 */
  async function boot(webEntry?: WebSeatEntry): Promise<boolean> {
    const previousSeat = seat.value;
    if (webEntry) {
      history.replaceState(history.state, '', webEntry.href);
      saveSeat(webEntry.seat);
    }
    const identityArgs = new URLSearchParams(location.hash.slice(1));
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const explicitEntry = identityArgs.has('identity') || identityArgs.has('key');
    // 新打开的分享链接是换厅意图；刷新、历史恢复及已消费的页内地址只恢复当前位置。
    const useEntryRoom = explicitEntry || (navigation?.type !== 'reload' && navigation?.type !== 'back_forward' && !history.state?.parlor);
    const hashIdentity = identityArgs.get('identity') || '';
    if (hashIdentity) {
      identityTicket = hashIdentity;
      identityState = identityArgs.get('state') || '';
      history.replaceState(null, '', location.pathname + location.search);
    }
    // 与钥匙同一条规矩：地址栏里新粘的票据优先；已有席位时不拿内存里的旧票据替用户换身份。
    // 回跳票据留在内存里，断网导致第一次请求没到服务器时，「再试一次」还能用同一张票。
    const ticket = hashIdentity || (seat.value ? '' : identityTicket);
    if (ticket) {
      try {
        await finishGlobalEntry(ticket, hashIdentity ? identityArgs.get('state') || '' : identityState);
        // 换到席位才算这张票用完了；断网失败要留着，否则重试一次请求都不发。
        identityTicket = '';
        identityState = '';
      } catch (error) {
        // 票据/授权本身失效：留着只会一直报同一句，清掉并让加入页引导重新授权。
        if (error instanceof IdentityExpiredError) {
          identityTicket = '';
          identityState = '';
        }
        if (!seat.value) throw error;
        showToast((error as Error).message || '统一身份没换成席位', 'bad');
      }
    }
    // 面板给的 #key= 链接：一次请求换会话 + 领席位，用完从地址栏抹掉。
    // 换不到但旧席位还在时，沿用旧席位继续（与旧版一致），只在没有旧席位时把错误抛给加入页。
    // 地址栏抹掉后钥匙留在 entryKey 里：断网时第一次请求可能没到服务器，重试还要用它。
    // 已经有席位就不再替用户换身份（比如重试失败后改用邀请码入场）；地址栏里新粘的 key 仍然优先。
    const key = takeKeyFromHash() || (seat.value ? '' : entryKey);
    if (key) {
      entryKey = key;
      try {
        const played = await parentPlay(key, new URLSearchParams(location.search).get('room') || '');
        if (played.globalEntry) {
          beginGlobalEntry(played.globalEntry, { room: played.room || 'hall', parent: true });
          // 已经转交统一身份：回来时用 sessionStorage 里的 pending，不再需要这把钥匙。
          entryKey = '';
          return false;
        }
        // 换到席位才算这把钥匙用完了；失败时留着，下一次 boot() 还能再试一次。
        entryKey = '';
      } catch (error) {
        if (!seat.value) throw error;
        showToast((error as Error).message || '这个家长链接没换成席位', 'bad');
      }
    }
    // 页面内换席位（#key= / 身份回跳）：清掉上一个厅的日志与游标，否则旧厅 seq 会吞新厅事件。
    if (seatChanged(previousSeat, seat.value)) resetRoomState();
    if (!seat.value) return false;
    // 家长入场可能已将地址改为大厅；按回包更新后的地址决定要不要换厅。
    const entrySearch = location.search;
    const target = new URLSearchParams(entrySearch);
    const wanted = useEntryRoom ? target.get('room') || '' : '';
    history.replaceState({ ...history.state, parlor: true }, '', location.pathname + entrySearch);
    const initial = webEntry?.snapshot;
    // 首次入座的回执与快照对应同一个席位；旧网关、接管与恢复仍查当前位置。
    const useInitial = initial && initial.id === seat.value.room && initial.seat?.id === seat.value.seatId
      && seatKey(readStoredSeat()) === seatKey() && !readPendingEntry();
    if (!useInitial) await syncLocation();
    if (!seat.value) return false;
    const unfinishedEntry = readPendingEntry();
    if (unfinishedEntry && await enterDiscoveredTable(unfinishedEntry.target)) return false;
    if (wanted && wanted !== seat.value.room) {
      const moved = await goRoom(wanted, target.get('table') || '', true);
      if (moved) return true;
      throw new Error(hallError.value || '换不到这个客厅');
    }
    if (wanted) history.replaceState({ ...history.state, parlor: true }, '', location.pathname + entrySearch);
    else if (target.get('room') !== seat.value.room) replaceRoomUrl(seat.value.room);
    if (useInitial) {
      flow.syncEpoch += 1;
      snapshot.value = initial;
      offset.value = initial.now - Date.now();
    } else {
      await refreshSnapshot();
    }
    if (snapshot.value && snapshot.value.id === seat.value?.room && !performance.getEntriesByName('parlor:room-snapshot-ready').length) {
      performance.mark('parlor:room-snapshot-ready');
    }
    latest.value = snapshot.value?.latest || 0;
    connect(false);
    void seedLog();
    return true;
  }

  return {
    adoptSharedSeat,
    onSeatStorage,
    followSharedSeat,
    handleExpiredSeat,
    syncLocation,
    leaveRoom,
    goRoom,
    finishRoomTransition,
    syncRouteRoom,
    enterDiscoveredTable,
    boot,
  };
}
