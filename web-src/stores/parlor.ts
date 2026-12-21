/** 页面共用一个会话。只在这里接线，子模块不反向导入入口。 */
import { createDirectory } from './parlor-hall.ts';
import { createNavigation } from './parlor-nav.ts';
import { createStream } from './parlor-stream.ts';
import { createTableActions } from './parlor-table.ts';

export { snapshot, offset, latest, connection, bootError, log, roomTransition, serverNow } from './parlor-state.ts';
export { hallSeats, onlineHallSeats, recruitments, rooms, hallLoaded, hallError, roomDirectoryError } from './parlor-hall.ts';
export { tableIdOf, tableList, watchedTable, activeTable, myTable, tableChatAvailable, activePrivate } from './parlor-table.ts';
export { newRequestId } from '../lib/request-id.ts';

// 这些回调在开始连接后才执行。创建各模块时不发请求、不读尚未创建的协作者。
const stream = createStream({
  handleExpiredSeat: token => nav.handleExpiredSeat(token),
  syncLocation: () => nav.syncLocation(),
  scheduleTableRefresh: delay => table.scheduleTableRefresh(delay),
});
const nav = createNavigation(stream);
const table = createTableActions(stream, nav);

export const { seedLog, refreshSnapshot, scheduleRefresh, connect, disconnect } = stream;
export const {
  onSeatStorage, syncLocation, leaveRoom, goRoom, finishRoomTransition,
  syncRouteRoom, enterDiscoveredTable, boot,
} = nav;
export const { loadRoomDirectory, loadHall } = createDirectory(nav.handleExpiredSeat);
export const { act, openRoomTable, joinRoomTable, rematchRoomTable, startRoomTable, leaveRoomTable } = table;
