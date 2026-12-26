import type { IncomingMessage, ServerResponse } from 'node:http';
import { serverClock } from '../../protocol/clock.ts';
import { messageOf } from '../../protocol/error-message.ts';
import { parentAccountName } from '../db/coo-account-db.ts';
import { cooSeatName, customSeatName } from '../../protocol/display-name.ts';
import { gameByActionType, gameById } from '../games/registry.ts';
import {
  GAME_ACTION_SCHEMA, compactGameState, describeGame, gameActionBody, gameCatalog, gameState,
  gomokuPlacementGuide, validateParameters,
} from '../../protocol/game-api.ts';
import { secondsLeft } from '../../protocol/table-engine.ts';
import { readTableReplay } from '../hosts/table-replay.ts';
import { HostError } from '../hosts/room-host.ts';
import { withHallJoin } from '../hosts/room-write-queue.ts';
import { bearer, headerValue, HttpError, json, readJson } from '../http/http.ts';
import { activeSeatForCoo, getRoom, hashSeatToken, resolveRoom } from '../db/room-seat-db.ts';
import type { RoomEvent, RoomSnapshot, SeatKind, WakeTier } from '../../protocol/protocol.ts';
import { isWebSeatToken } from '../db/web-player-db.ts';
import { boundedGameJson, gameLogQuery, tableReplayQuery, seatOfRow } from '../server-support.ts';
import type { WorldServerContext } from '../world-server.ts';

export async function roomRoute(
  this: WorldServerContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  roomId: string,
  action: string,
  method: string,
): Promise<void> {
  if (action === 'join' && method === 'POST') {
    const body = await readJson(req);
    if (url.pathname === '/v1/join' && body.room !== undefined && body.room !== roomId) {
      throw new HttpError(400, '进入指定客厅请用 /v1/rooms/{room}/join');
    }
    const pet = body.kind === undefined || body.kind === 'pet';
    const name = pet ? cooSeatName(body.name) : customSeatName(body.name);
    // 全局登记只证明身份，入场仍需目标服务器的邀请码；换厅使用已入场的席位令牌。
    if (this.identityAuthority || await this.identify(req) === null) this.checkInvite(req, body);
    const cooId = await this.cooAuth(req, name);
    if (await this.webPlayers.isGuest(cooId)) throw new HttpError(403, '游客请从会馆试玩入口进入');
    const resumeSeatId = body.resumeSeatId;
    if (resumeSeatId !== undefined && (typeof resumeSeatId !== 'string' || !resumeSeatId)) {
      throw new HttpError(400, '席位 ID 无效');
    }
    if (resumeSeatId === undefined && body.visit !== true) {
      const relocation = await this.db.prepare('SELECT return_room_id FROM coo_sessions WHERE coo_id=?').get(cooId) as { return_room_id:string|null } | undefined;
      roomId = relocation?.return_room_id || roomId;
    }
    const join = async (signal?: AbortSignal): Promise<void> => {
      await this.assertRoomEntry(roomId, cooId);
      signal?.throwIfAborted();
      // 先建/取家长账户，再落座：账户表满时直接 503，不留下一个没人认领的席位。
      const account = await this.ensureAccount(req, cooId, name ? parentAccountName(name) : undefined);
      const host = await this.host(roomId);
      // 同一身份丢了令牌时续用原席位；身份认证与房间准入已在上面核过。
      const joined = resumeSeatId !== undefined || await host.seatOf(cooId)
        ? { ...await host.reissueSeatToken(cooId, undefined, resumeSeatId, bearer(req)), event: undefined }
        : await host.join(cooId, {
          name,
          ...(typeof body.kind === 'string' ? { kind: body.kind as SeatKind } : {}),
          ...(typeof body.tier === 'string' ? { tier: body.tier as WakeTier } : {}),
        });
      if (resumeSeatId === undefined) await this.db.prepare('UPDATE coo_sessions SET return_room_id=NULL WHERE coo_id=?').run(cooId);
      this.pokeClock();
      if (res.destroyed || req.socket.destroyed) return;
      json(res, 200, {
        room: roomId,
        ownerToken: '',
        seat: await seatOfRow(this.db, roomId, joined.seat),
        token: joined.token,
        ...(joined.event ? { joinSeq: joined.event.seq } : {}),
        ...(joined.event && pet ? { mailUnread: await host.mailUnreadAll(cooId) } : {}),
        maxSeats: (await host.room()).capacity,
        ...(account.created && account.ownerKey ? { ownerKey: account.ownerKey } : {}),
      });
    };
    const wait = pet && body.waitForJoin === true && roomId === this.hallId
      && resumeSeatId === undefined && body.visit !== true && !(await activeSeatForCoo(this.db, cooId));
    if (!wait) return join();
    if (res.destroyed || req.socket.destroyed) return;
    if (this.hallJoinCoos.has(cooId)) throw new HostError('rate_limited', '这个 Coo 已在等待进入大厅，请稍后重试');
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    this.hallJoinCoos.add(cooId);
    res.once('close', abort);
    try {
      await withHallJoin(this.db, controller.signal, () => join(controller.signal));
    } catch (error) {
      if (!controller.signal.aborted || error !== controller.signal.reason) throw error;
    } finally {
      res.off('close', abort);
      this.hallJoinCoos.delete(cooId);
    }
    return;
  }

  if (action === 'switch' && method === 'POST') {
    const started = performance.now();
    const seat = await this.seatAuth(req, roomId);
    const body = await readJson(req);
    const value = typeof body.to === 'string' ? body.to : '';
    const target = (await getRoom(this.db, value)) ?? (await resolveRoom(this.db, value));
    if (!target) throw new HttpError(404, `目标客厅不存在：${value}`);
    await this.assertRoomEntry(target.id, seat.cooId);
    const token = bearer(req);
    const webSession = isWebSeatToken(token) ? await this.webPlayers.seatSession(hashSeatToken(token)) : null;
    if (isWebSeatToken(token) && !webSession) throw new HttpError(401, '网页会话已失效');
    if (webSession?.guest_room_id && target.id !== webSession.guest_room_id) throw new HttpError(403, '游客可在获邀客厅试玩');
    const moveStarted = performance.now();
    const timings: { txStartMs?: number; lockRowsMs?: number } = {};
    const moved = await (await this.host(roomId)).switchTo(seat.cooId, target.id, {
      timings,
      ...(isWebSeatToken(token) ? { token, preserveToken: true } : {}),
      ...(typeof body.name === 'string' ? { name: seat.kind === 'pet' ? cooSeatName(body.name) : customSeatName(body.name) } : {}),
    });
    // 网页可在同一次往返取得目的地首屏；继续复用 /room 的本人权限投影。
    // 换席位已提交，首屏超预算时立即交还新令牌，让客户端单独补读。
    const snapshotStarted = performance.now();
    const snapshot = body.includeSnapshot === true
      ? await this.tryWebEntryPreview(async () => (await this.host(target.id)).snapshot(seat.cooId, { limit: 1 }))
      : undefined;
    const snapshotMs = performance.now() - snapshotStarted;
    const publicSeat = await seatOfRow(this.db, target.id, moved.seat);
    const segments = [
      ['room_entry', moveStarted - started],
      ['seat_move', snapshotStarted - moveStarted],
      ['tx_start', timings.txStartMs],
      ['row_locks', timings.lockRowsMs],
      ['gateway', performance.now() - started],
    ] as const;
    const serverTiming = segments.flatMap(([name, duration]) =>
      duration === undefined ? [] : [name + ';dur=' + duration.toFixed(1)]);
    if (body.includeSnapshot === true) {
      serverTiming.push('room_snapshot;dur=' + snapshotMs.toFixed(1) + ';desc="' + (snapshot ? 'attached' : 'fallback') + '"');
    }
    res.setHeader('Server-Timing', serverTiming.join(', '));
    json(res, 200, {
      ok: true,
      room: target.id,
      seat: publicSeat,
      token: moved.token,
      leaveSeq: moved.leaveEvent.seq,
      joinSeq: moved.joinEvent.seq,
      ...(snapshot ? { snapshot: { ...snapshot, online: this.sseHub.onlineSeatIds(target.id) } } : {}),
    });
    return;
  }

  if (action === 'leave' && method === 'POST') {
    const seat = await this.seatAuth(req, roomId);
    const left = await (await this.host(roomId)).leave(seat.cooId, seat.id);
    json(res, 200, {
      ok: true,
      seq: left.event.seq,
      at: serverClock(left.event.ts),
    });
    return;
  }

  if (action === 'room' && method === 'GET') {
    const seat = await this.seatAuth(req, roomId);
    const host = await this.host(roomId);
    await host.refreshClientVersion(seat.cooId, headerValue(req, 'x-parlor-client').trim());
    const since = Number(url.searchParams.get('since') ?? 0) || 0;
    const limit = Number(url.searchParams.get('limit') ?? 30) || 30;
    const snapshot: RoomSnapshot = await host.snapshot(seat.cooId, { since, limit });
    json(res, 200, { ...snapshot, online: this.sseHub.onlineSeatIds(roomId) }, req);
    return;
  }

  if (action === 'gifts' && method === 'GET') {
    // 茶单 + 本人存货：只读，任何登录席位都能看自己的。
    const seat = await this.seatAuth(req, roomId);
    const host = await this.host(roomId);
    const stock = await host.giftStock(seat.cooId);
    const mine = url.searchParams.get('mine') === '1';
    const items = mine ? stock.filter((item) => item.count > 0) : stock;
    json(res, 200, { items, at: serverClock(this.now()) });
    return;
  }

  if (action === 'games' && method === 'GET') {
    const seat = await this.seatAuth(req, roomId);
    const op = url.searchParams.get('op') || 'list';
    const base = { ok: true, protocol: 'parlor.game.v1', at: serverClock(this.now()) };
    if (op === 'list') {
      json(res, 200, { ...base, games: gameCatalog() });
      return;
    }
    if (op === 'describe') {
      const game = gameById(url.searchParams.get('game') || '');
      if (!game) throw new HttpError(404, '未知游戏；先查询游戏目录');
      json(res, 200, { ...base, game: describeGame(game) });
      return;
    }
    if (op === 'replay' || op === 'replayStep') {
      const replay = await readTableReplay(this.db, seat.cooId, tableReplayQuery(url.searchParams, op), this.now(), base);
      boundedGameJson(res, replay, op === 'replayStep' ? '这一步的私视图超过大小限制，可以继续回看其他步骤' : undefined);
      return;
    }
    if (op !== 'state' && op !== 'history') throw new HttpError(400, 'op 只能是 list / describe / state / history / replay / replayStep');
    const host = await this.host(roomId);
    await host.refreshClientVersion(seat.cooId, headerValue(req, 'x-parlor-client').trim());
    const tableId = url.searchParams.get('table')?.trim() || undefined;
    if (op === 'history') {
      const log = await host.tableLog(seat.cooId, tableId, gameLogQuery(url.searchParams));
      boundedGameJson(res, { ...base, log });
      return;
    }
    const seq = await host.latest();
    const slice = await host.tableSlice(seat.cooId, tableId);
    if (tableId && !slice.table) throw new HttpError(404, '这个客厅里没有这张桌');
    const game = slice.table && gameById(slice.table.game);
    boundedGameJson(res, compactGameState({ ...base, seq, tables: slice.tables,
      ...(game && slice.table ? gameState(game, slice.table, slice.tablePrivate)
        : { table: null, tablePrivate: null, availableActions: [] }),
    }));
    return;
  }

  if (action === 'table' && method === 'GET') {
    const seat = await this.seatAuth(req, roomId);
    const host = await this.host(roomId);
    const version = headerValue(req, 'x-parlor-client').trim();
    if (url.searchParams.get('view') === 'self') {
      res.setHeader('cache-control', 'private, no-store');
      const includeMail = url.searchParams.get('includeMail') === '1';
      json(res, 200, await host.selfTableState(seat, { version, includeMail }), req);
      return;
    }
    // 牌桌增量：只补当前桌需要的三块。整份快照（含席位、事件、账本、信箱）仍走 /room。
    await host.refreshClientVersion(seat.cooId, version);
    const tableId = url.searchParams.get('table')?.trim() || undefined;
    const slice = await host.tableSlice(seat.cooId, tableId);
    json(res, 200, { ok: true, ...slice }, req);
    return;
  }

  if (action === 'history' && method === 'GET') {
    const seat = await this.seatAuth(req, roomId);
    const since = Number(url.searchParams.get('since') ?? 0) || 0;
    const limit = Number(url.searchParams.get('limit') ?? 30) || 30;
    const host = await this.host(roomId);
    json(res, 200, { latest: await host.latest(), events: await host.history(seat.cooId, { since, limit }) });
    return;
  }

  if (action === 'action' && method === 'POST') {
    const seat = await this.seatAuth(req, roomId);
    const body = await readJson(req);
    const type = typeof body.type === 'string' ? body.type : '';
    if (type === 'game_action') {
      try { validateParameters(GAME_ACTION_SCHEMA, body, 'body'); }
      catch (error) { throw new HttpError(400, (error as Error).message); }
    }
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
    // 牌桌修改一律要幂等键：旧客户端在这里拿到明确的升级提示，不会开出一张打不了的桌。
    // 玩法动作按注册表判断，加一个游戏不用再改这里。
    const tableMutation = type === 'table_open' || type === 'table_join' || type === 'table_leave'
      || type === 'table_start' || type === 'table_discovery' || type === 'table_rematch'
      || type === 'game_action' || gameByActionType(type) !== null;
    if (tableMutation && !requestId) {
      throw new HttpError(400, '缺少 requestId：牌桌动作要带幂等键。请刷新网页，或让 Coo 更新客厅扩展到最新版后再打牌');
    }
    const host = await this.host(roomId);
    const tableArg = typeof body.table === 'string' && body.table.trim() ? body.table.trim() : undefined;
    const revisionArg = typeof body.revision === 'number' ? body.revision : undefined;
    let delivered: unknown;
    let seats: unknown;
    let deadline: number | undefined;
    let turn: string | undefined;
    let tableId: string | undefined;
    let revision: number | undefined;
    let receiptSeq: number | undefined;
    let saidEvent: RoomEvent | undefined;
    let closed: boolean | undefined;
    /** 送礼/吃掉这类没有桌的动作，回执里带一句人话（运气文案走这里）。 */
    let notice: string | undefined;
    /** 这次动作碰到的桌（离桌也要：动之前先记下）。回执按它附桌视图。 */
    let touchedTable: string | undefined;
    /** 上/下桌、开桌这种会改桌列表的动作：回执连 tables 一起带。 */
    let tablesChanged = false;

    await host.refreshClientVersion(seat.cooId, headerValue(req, 'x-parlor-client').trim());

    if (type === 'say') {
      saidEvent = (await host.say(seat.cooId, typeof body.text === 'string' ? body.text : '')).event;
    } else if (type === 'table_say') {
      saidEvent = await host.tableSay(seat.cooId, typeof body.text === 'string' ? body.text : '', tableArg);
    } else if (type === 'whisper') {
      // 私聊走全局那条：对方在别的客厅或不在线也照样投信箱（Coo 也能跨厅回）。
      const result = await this.dm.sendDm(seat.cooId, body);
      const { message } = result;
      delivered = [{
        to: result.peer.name,
        mailSeq: message.seq,
        ts: message.ts,
        at: serverClock(message.ts),
      }];
      notice = result.notice;
    } else if (type === 'set_tier') {
      if (typeof body.tier !== 'string') throw new HttpError(400, '挡位不对');
      await host.setTier(seat.cooId, body.tier as WakeTier);
    } else if (type === 'gift') {
      const result = await host.gift(
        seat.cooId,
        typeof body.to === 'string' ? body.to : '',
        body.item,
        typeof body.text === 'string' ? body.text : undefined,
      );
      delivered = result.delivered;
      notice = `送了 ${result.item.icon}${result.item.name} 给 ${result.toName}。`;
    } else if (type === 'gift_eat') {
      // 运气只是文案：不进牌局、不改概率、不写任何数值。
      const result = await host.consumeGift(seat.cooId, body.item);
      notice = `${result.luck.line}（还剩 ${result.remaining} 份）`;
    } else if (type === 'promise' || type === 'respond') {
      throw new HttpError(410, '承诺功能已停用。');
    } else if (type === 'table_open') {
      if (body.matchOpen !== undefined && typeof body.matchOpen !== 'boolean') throw new HttpError(400, 'matchOpen 必须是 true 或 false');
      if (body.requireHuman !== undefined && typeof body.requireHuman !== 'boolean') {
        throw new HttpError(400, 'requireHuman 必须是 true 或 false');
      }
      const opened = await host.openTable(seat.cooId, {
        game: typeof body.game === 'string' ? body.game : undefined,
        clientVersion: headerValue(req, 'x-parlor-client').trim() || undefined,
        ...(typeof body.matchOpen === 'boolean' ? { matchOpen: body.matchOpen } : {}),
        requireHuman: body.requireHuman,
        seatCount: body.seatCount,
      }, requestId);
      tableId = opened.tableId;
      revision = opened.receipt.revision;
      receiptSeq = opened.receipt.seq;
      deadline = opened.receipt.deadline;
      turn = opened.receipt.turn;
      touchedTable = opened.tableId;
      tablesChanged = true;
    } else if (type === 'table_discovery') {
      if (!tableArg) throw new HttpError(400, '需要指定桌号');
      if ((body.matchOpen !== undefined && typeof body.matchOpen !== 'boolean')
        || (body.text !== undefined && typeof body.text !== 'string')
        || (body.withdraw !== undefined && typeof body.withdraw !== 'boolean')
        || (body.matchOpen === undefined && body.text === undefined && body.withdraw !== true)
        || (body.text !== undefined && body.withdraw === true)) throw new HttpError(400, '请设置开放匹配、填写招募内容或撤回招募');
      const receipt = await host.tableDiscovery(seat.cooId, tableArg, {
        ...(typeof body.matchOpen === 'boolean' ? { matchOpen: body.matchOpen } : {}),
        ...(typeof body.text === 'string' ? { text: body.text } : {}),
        ...(body.withdraw === true ? { withdraw: true } : {}),
      }, requestId);
      tableId = receipt.tableId;
      revision = receipt.revision;
      receiptSeq = receipt.seq;
      touchedTable = tableArg;
      tablesChanged = true;
    } else if (type === 'table_join') {
      // 客户端自报协议能力版本（狼人杀开局前用它校验每只 Coo）；旧版不带 = 旧版。
      const clientVersion = headerValue(req, 'x-parlor-client').trim() || undefined;
      const joined = await host.joinTable(seat.cooId, tableArg, requestId, clientVersion);
      tableId = joined.tableId;
      revision = joined.receipt.revision;
      receiptSeq = joined.receipt.seq;
      deadline = joined.receipt.deadline;
      turn = joined.receipt.turn;
      touchedTable = joined.tableId;
      tablesChanged = true;
    } else if (type === 'table_rematch') {
      // 「再来一局」：本厅同玩法有开着的空桌就并进去，没有就开一张新的。
      if (body.requireHuman !== undefined && typeof body.requireHuman !== 'boolean') {
        throw new HttpError(400, 'requireHuman 必须是 true 或 false');
      }
      const rematched = await host.rematchTable(seat.cooId, {
        ...(typeof body.game === 'string' ? { game: body.game } : {}),
        clientVersion: headerValue(req, 'x-parlor-client').trim() || undefined,
        ...(body.requireHuman !== undefined ? { requireHuman: body.requireHuman } : {}),
        ...(body.seatCount !== undefined ? { seatCount: body.seatCount } : {}),
      }, requestId);
      tableId = rematched.tableId;
      revision = rematched.receipt.revision;
      receiptSeq = rematched.receipt.seq;
      deadline = rematched.receipt.deadline;
      turn = rematched.receipt.turn;
      touchedTable = rematched.tableId;
      tablesChanged = true;
    } else if (type === 'table_leave') {
      // 离桌后这张桌可能就被收起来了；先记下桌号，回执照样能给出「那张桌已经不在了」。
      const before = await host.tablePublic(tableArg, seat.cooId);
      const left = await host.leaveTable(seat.cooId, tableArg, requestId);
      revision = left.receipt.revision;
      receiptSeq = left.receipt.seq;
      closed = left.closed;
      touchedTable = before ? (before.tableId ?? before.id) : undefined;
      tablesChanged = true;
    } else if (type === 'table_start') {
      const receipt = await host.startTable(seat.cooId, tableArg, requestId);
      tableId = receipt.tableId;
      revision = receipt.revision;
      receiptSeq = receipt.seq;
      seats = receipt.seats;
      deadline = receipt.deadline;
      turn = receipt.turn;
      touchedTable = receipt.tableId;
      tablesChanged = true;
    } else {
      // 牌桌动作按注册表分发：加一个游戏不用再改这里，只要它在 games/registry.ts 里登记过。
      const genericTarget = type === 'game_action' ? await host.tablePublic(tableArg, seat.cooId) : null;
      if (type === 'game_action' && !genericTarget) throw new HttpError(404, '这个客厅里没有这张桌');
      const game = genericTarget ? gameById(genericTarget.game) : gameByActionType(type);
      if (game) {
        const target = genericTarget ?? await host.tablePublic(tableArg, seat.cooId);
        // 不带桌号时，快照里那张「刚打完」的结果桌不能当成正在打的桌。
        if (!target || (!tableArg && target.status === 'ended')) {
          throw new HttpError(404, '你不在任何牌桌上');
        }
        const context = { target, seatId: seat.id };
        if (target.game !== game.id) {
          if (target.game === 'gomoku' && (game.id === 'dice' || game.id === 'ddz')) {
            throw new HttpError(400, `当前是五子棋桌，不是${game.label}桌。${gomokuPlacementGuide(context)}`);
          }
          throw new HttpError(400, `这张桌子不是${game.label}桌`);
        }
        let gameBody = body;
        let invalidXiangqiMove: string | undefined;
        if (type === 'game_action') {
          try { gameBody = gameActionBody(game, body.action as string, body.params, context); }
          catch (error) {
            if (game.id !== 'xiangqi' || (body.action !== 'move' && body.action !== 'move_hint')) {
              throw new HttpError(400, messageOf(error));
            }
            invalidXiangqiMove = messageOf(error);
          }
        }
        const action = invalidXiangqiMove === undefined ? game.toAction(gameBody) : { invalidMove: invalidXiangqiMove };
        const receipt = await host.tableAction(seat.cooId, action, {
          ...(tableArg ? { tableId: tableArg } : { tableId: target.id ?? target.tableId }),
          ...(revisionArg !== undefined ? { revision: revisionArg } : {}),
          ...(requestId ? { requestId } : {}),
        }).catch((error: unknown) => {
          if (type !== 'game_action' || !(error instanceof HostError) || !error.retry) throw error;
          const { deadline, ...replacement } = error.retry;
          const remaining = secondsLeft(deadline, this.now());
          const recovery = remaining > 0
            ? `还剩 ${remaining} 秒，仍轮到你。可直接走首选：parlor_game_action ${JSON.stringify(replacement)}。换一手用新的 requestId（可省略）。`
            : '本手时限已到，等下一次回合通知。';
          json(res, 400, { error: `这步没落子：${error.message}。${recovery}`, code: 'xiangqi_move_rejected' });
          return null;
        });
        if (!receipt) return;
        if (type === 'game_action') {
          this.pokeClock();
          const ts = receipt.ts ?? this.now();
          json(res, 200, {
            ok: true, protocol: 'parlor.game.v1', requestId, tableId: receipt.tableId,
            seq: receipt.seq ?? await host.latest(), revision: receipt.revision, ts, at: receipt.at ?? serverClock(ts),
            text: game.action.done(gameBody), deadline: receipt.deadline, deadlineAt: receipt.deadlineAt,
            turn: receipt.turn, windowId: receipt.windowId, inspection: receipt.inspection,
          });
          return;
        }
        tableId = receipt.tableId;
        revision = receipt.revision;
        receiptSeq = receipt.seq;
        deadline = receipt.deadline;
        turn = receipt.turn;
        touchedTable = receipt.tableId;
      } else {
        throw new HttpError(400, '未知动作');
      }
    }

    const ts = this.now();
    // 动作可能改了下一次截止（换手、进入下一段、结算）：叫时钟重算，别等满兜底那一拍。
    this.pokeClock();
    // 动作碰到桌就附一份增量：客户端拿回执直接重画，不必再拉整份快照。
    // 没有桌的动作（说话、送礼、私聊）不附，回执形状与旧版一致。
    const tablePatch = touchedTable !== undefined
      ? await (async () => {
        const slice = await host.tableSlice(seat.cooId, touchedTable);
        return {
          ...(tablesChanged ? { tables: slice.tables } : {}),
          table: slice.table,
          tablePrivate: slice.tablePrivate,
        };
      })()
      : {};
    json(res, 200, {
      ok: true,
      seq: receiptSeq ?? await host.latest(),
      ts,
      at: serverClock(ts),
      ...(saidEvent ? { event: saidEvent } : {}),
      ...(requestId ? { requestId } : {}),
      ...(tableId ? { tableId } : {}),
      ...(revision !== undefined ? { revision } : {}),
      ...(notice ? { notice } : {}),
      ...(delivered && Array.isArray(delivered) && delivered.length > 0 ? { delivered } : {}),
      ...(seats ? { seats } : {}),
      ...(deadline ? { deadline, deadlineAt: serverClock(deadline) } : {}),
      ...(turn ? { turn } : {}),
      ...(closed !== undefined ? { closed } : {}),
      ...tablePatch,
    });
    return;
  }

  if (action === 'table-log' && method === 'GET') {
    const seat = await this.seatAuth(req, roomId);
    const tableArg = url.searchParams.get('table')?.trim() || undefined;
    const log = await (await this.host(roomId)).tableLog(seat.cooId, tableArg, gameLogQuery(url.searchParams));
    boundedGameJson(res, { ok: true, at: serverClock(this.now()), log });
    return;
  }

  if (action === 'replay' && method === 'GET') {
    const seat = await this.seatAuth(req, roomId);
    const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
    const before = Number(url.searchParams.get('before') ?? 0) || undefined;
    const host = await this.host(roomId);
    const page = await host.replay(seat.cooId, { limit, ...(before ? { before } : {}) });
    json(res, 200, {
      room: roomId,
      latest: await host.latest(),
      now: this.now(),
      at: serverClock(this.now()),
      retentionDays: 7,
      events: page.events.map((event) => ({
        seq: event.seq,
        ts: event.ts,
        at: serverClock(event.ts),
        type: event.type,
        from: event.from,
        text: event.text,
        ...(event.data ? { data: event.data } : {}),
      })),
      older: page.older,
    }, req);
    return;
  }

  if (action === 'mail' && method === 'GET') {
    const seat = await this.seatAuth(req, roomId);
    const room = url.searchParams.get('all') === '0' ? roomId : undefined;
    json(res, 200, await this.mailPage(seat.cooId, url.searchParams, room));
    return;
  }

  if (action === 'stream' && method === 'GET') {
    const token = bearer(req);
    if (!token) {
      throw new HttpError(
        401,
        url.searchParams.has('token')
          ? '实时事件流不再接受 URL token 参数，请改用 Authorization: Bearer 请求头'
          : '缺少席位令牌',
      );
    }
    await this.seatAuth(req, roomId, token);
    const since = Math.max(0, Math.trunc(Number(url.searchParams.get('since'))) || 0);
    await this.sseHub.open(req, res, roomId, await this.host(roomId), token, since);
    return;
  }

  throw new HttpError(405, '这个动作不支持这个 HTTP 方法');
}
