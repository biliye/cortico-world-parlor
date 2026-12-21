/** 组件统一入口。连接、切厅、目录、牌桌共用同一份会话状态。 */
export {
  snapshot, offset, latest, connection, bootError, log, roomTransition,
  serverNow
} from './parlor-state.ts';
export {
  hallSeats, onlineHallSeats, recruitments, rooms, hallLoaded, hallError,
  roomDirectoryError, loadRoomDirectory, loadHall
} from './parlor-hall.ts';
export {
  onSeatStorage, syncLocation, leaveRoom, goRoom, finishRoomTransition,
  syncRouteRoom, enterDiscoveredTable, boot
} from './parlor-nav.ts';
export {
  seedLog, refreshSnapshot, scheduleRefresh, connect, disconnect
} from './parlor-stream.ts';
export {
  tableIdOf, tableList, watchedTable, activeTable, myTable, tableChatAvailable,
  activePrivate, newRequestId, act, openRoomTable, joinRoomTable, rematchRoomTable,
  startRoomTable, leaveRoomTable
} from './parlor-table.ts';
