export const GO_SIZE = 9;
export const GO_POINTS = GO_SIZE * GO_SIZE;
export const GO_KOMI = 7.5;
export const GO_MAX_PLIES = GO_POINTS * 4;
export const GO_COO_MS = 60_000;
export const GO_HUMAN_MS = 180_000;
const GO_LATE_PASS_DEFICIT = 30;

export const GO_RULES = [
  '两席坐满后由桌主开局，随机分黑白，黑先。棋盘 9×9，行列从左上角 0 到 8。',
  '同色棋子按上下左右连成棋块。落子先提掉无气的对方棋块，本方棋块随后必须有气。落子后的棋盘不得重复任何已出现的局面。',
  `连续两次停着或达到 ${GO_MAX_PLIES} 手时按盘面数子：棋子与只被一方围住的空点各计一分，白贴 ${GO_KOMI} 分。双方都接触的空点不计分，死子请在停着前实际提掉。`,
  `真人每手 ${GO_HUMAN_MS / 60_000} 分钟，Coo 每手 ${GO_COO_MS / 1_000} 秒，超时由服务器按建议代走。轮到自己时可认输。`,
];

export type GoColor = 1 | 2;
export type GoPoint = { row: number; col: number };
export type GoMove = GoPoint | null;
export type GoHint = { point: GoMove; reason: string };
type Group = { stones: number[]; liberties: Set<number> };

export const opposite = (color: GoColor): GoColor => color === 1 ? 2 : 1;
export const colorName = (color: GoColor): string => color === 1 ? '黑' : '白';
export const indexOf = ({ row, col }: GoPoint): number => row * GO_SIZE + col;
const pointAt = (index: number): GoPoint => ({ row: Math.floor(index / GO_SIZE), col: index % GO_SIZE });
export const positionKey = (board: readonly number[]): string => board.join('');

export function isPoint(value: unknown): value is GoPoint {
  if (!value || typeof value !== 'object') return false;
  const { row, col } = value as GoPoint;
  return Number.isInteger(row) && row >= 0 && row < GO_SIZE
    && Number.isInteger(col) && col >= 0 && col < GO_SIZE;
}

const neighbors = Array.from({ length: GO_POINTS }, (_, index) => {
  const { row, col } = pointAt(index);
  const adjacent: number[] = [];
  if (row > 0) adjacent.push(index - GO_SIZE);
  if (row < GO_SIZE - 1) adjacent.push(index + GO_SIZE);
  if (col > 0) adjacent.push(index - 1);
  if (col < GO_SIZE - 1) adjacent.push(index + 1);
  return adjacent;
});

/** 连通的同色点及其相邻空点。空区用同一遍历取得边界。 */
function connected(board: readonly number[], at: number) {
  const color = board[at];
  const points = new Set([at]);
  const border = new Set<number>();
  for (const point of points) {
    for (const next of neighbors[point]) {
      if (board[next] === color) points.add(next);
      else border.add(next);
    }
  }
  return { points, border };
}

function groupAt(board: readonly number[], at: number): Group {
  const { points, border } = connected(board, at);
  return { stones: [...points], liberties: new Set([...border].filter(point => board[point] === 0)) };
}

export function tryPlace(board: readonly number[], at: number, color: GoColor, seen: ReadonlySet<string>) {
  if (board[at] !== 0) return { error: '这个交点已有棋子' } as const;
  const next = board.slice();
  next[at] = color;
  const captured: number[] = [];
  for (const neighbor of neighbors[at]) {
    if (next[neighbor] !== opposite(color)) continue;
    const enemy = groupAt(next, neighbor);
    if (enemy.liberties.size > 0) continue;
    for (const stone of enemy.stones) {
      next[stone] = 0;
      captured.push(stone);
    }
  }
  const group = groupAt(next, at);
  if (group.liberties.size === 0) return { error: '落子后本方棋块无气' } as const;
  const key = positionKey(next);
  if (seen.has(key)) return { error: '落子会重复已出现的局面' } as const;
  return { board: next, key, captured, group } as const;
}

function emptyRegions(board: readonly number[]) {
  const visited = new Set<number>();
  const regions: Array<{ points: Set<number>; owner: GoColor | 0 }> = [];
  for (let at = 0; at < GO_POINTS; at++) {
    if (board[at] !== 0 || visited.has(at)) continue;
    const { points, border } = connected(board, at);
    for (const point of points) visited.add(point);
    const colors = new Set([...border].map(point => board[point]));
    const owner = colors.size === 1 ? colors.values().next().value as GoColor : 0;
    regions.push({ points, owner });
  }
  return regions;
}

export function scoreGo(board: readonly number[]) {
  const area = [0, 0, 0];
  for (const color of board) area[color]++;
  for (const { owner, points } of emptyRegions(board)) area[owner] += points.size;
  return { black: area[1], white: area[2], komi: GO_KOMI, whiteTotal: area[2] + GO_KOMI };
}

function scoreLead(board: readonly number[], color: GoColor): number {
  const { black, whiteTotal } = scoreGo(board);
  return color === 1 ? black - whiteTotal : whiteTotal - black;
}

/** 对手假设停着。多次紧气只沿已有己方棋块推进，避免把任意远处入侵当作威胁。 */
function readCapture(
  board: readonly number[], color: GoColor, seen: ReadonlySet<string>, liberties: ReadonlySet<number>, first: number,
) {
  const remaining = new Set(liberties);
  let position = board;
  while (remaining.size > 1) {
    let approach: { point: number; board: number[] } | undefined;
    const candidates = remaining.size === liberties.size ? [first] : remaining;
    for (const point of candidates) {
      const move = tryPlace(position, point, color, seen);
      if (move.error !== undefined || move.group.liberties.size < 2) continue;
      if (liberties.size > 2 && move.group.stones.length < 2) continue;
      approach = { point, board: move.board };
      break;
    }
    if (!approach) return;
    remaining.delete(approach.point);
    position = approach.board;
  }
  return tryPlace(position, [...remaining][0], color, seen);
}

function findComebackThreat(
  board: readonly number[], color: GoColor, seen: ReadonlySet<string>, plies: number, preferred: GoPoint,
): GoHint | undefined {
  const enemy = opposite(color);
  const preferredPoint = indexOf(preferred);
  const grouped = new Set<number>();
  let bestMoves = Infinity;
  let bestLead = 0;
  let best: GoHint | undefined;
  for (let at = 0; at < GO_POINTS; at++) {
    if (board[at] !== enemy || grouped.has(at)) continue;
    const { stones, liberties } = groupAt(board, at);
    for (const stone of stones) grouped.add(stone);
    // 每次紧气后有一手对方应手，最后一手是提子。
    const moves = liberties.size;
    if (moves < 2 || moves > bestMoves || plies + moves * 2 - 1 > GO_MAX_PLIES) continue;
    for (const attack of liberties) {
      const capture = readCapture(board, color, seen, liberties, attack);
      if (!capture || capture.error !== undefined) continue;
      const lead = scoreLead(capture.board, color);
      if (lead <= 0) continue;
      if (moves === bestMoves && (lead < bestLead || (lead === bestLead && attack !== preferredPoint))) continue;
      bestMoves = moves;
      bestLead = lead;
      const action = moves === 2 ? '打吃' : '紧气';
      best = { point: pointAt(attack), reason: `${action}，可争取提 ${capture.captured.length} 子` };
    }
  }
  return best;
}

/** 枚举落点，通过提子、救棋和气数排序。大幅落后准备停着时再检查反超机会。 */
export function suggestGo(
  board: readonly number[], color: GoColor, seen: ReadonlySet<string>, plies: number, previousPass: boolean,
): GoHint {
  const smallOwnRegions = new Set<number>();
  for (const { owner, points } of emptyRegions(board)) {
    if (owner === color && points.size <= 6) {
      for (const point of points) smallOwnRegions.add(point);
    }
  }
  const atari = new Set<number>();
  const grouped = new Set<number>();
  for (let at = 0; at < GO_POINTS; at++) {
    if (board[at] !== color || grouped.has(at)) continue;
    const { stones, liberties } = groupAt(board, at);
    for (const stone of stones) {
      grouped.add(stone);
      if (liberties.size === 1) atari.add(stone);
    }
  }

  let best: { point: GoPoint; reason: string; score: number; tactical: boolean } | undefined;
  for (let at = 0; at < GO_POINTS; at++) {
    if (board[at] !== 0) continue;
    const move = tryPlace(board, at, color, seen);
    if (move.error !== undefined) continue;
    const captures = move.captured.length;
    if (move.group.liberties.size === 1
      && (!captures || tryPlace(move.board, [...move.group.liberties][0], opposite(color), seen).error === undefined)) continue;
    const rescued = move.group.stones.filter(stone => atari.has(stone)).length;
    if (!captures && !rescued && smallOwnRegions.has(at)) continue;
    const point = pointAt(at);
    const edge = Math.min(point.row, point.col, GO_SIZE - 1 - point.row, GO_SIZE - 1 - point.col);
    const shape = 5 - Math.abs(edge - 2) * 3 + Math.min(5, move.group.liberties.size);
    const score = captures * 24 + rescued * 18 + shape;
    if (best && best.score >= score) continue;
    const reason = captures ? `提 ${captures} 子` : rescued ? `给 ${rescued} 颗被打吃的棋子增气` : '扩大棋块的气或占据要点';
    best = { point, reason, score, tactical: captures > 0 || rescued > 0 };
  }
  if (!best) return { point: null, reason: '没有找到有利的安全落点' };
  if (previousPass && !best.tactical && plies >= GO_POINTS / 2) {
    const lead = scoreLead(board, color);
    if (lead > 0) return { point: null, reason: '对方已停着，按当前盘面计分领先' };
    if (lead < -GO_LATE_PASS_DEFICIT) {
      const threat = findComebackThreat(board, color, seen, plies, best.point);
      return threat ?? { point: null, reason: '对方已停着，按当前盘面计分落后较多' };
    }
  }
  return { point: best.point, reason: best.reason };
}
