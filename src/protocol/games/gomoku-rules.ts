export const GOMOKU_SIZE = 15;
const SIZE = GOMOKU_SIZE;
export const CAPACITY = SIZE * SIZE;
export type Color = 1 | 2;
export type Point = { row: number; col: number };
export type Move = Point & { color: Color };
type Level = 'win' | 'block' | 'shape';
type Hint = Point & { reason: string; level: Level };
type Warning = { level: 'block' | 'danger'; text: string };
type OpenThree = { blocks: number[]; canMakeOpenFour: boolean };
const directions = [[0, 1], [1, 0], [1, 1], [1, -1]] as const;
const other = (color: Color): Color => color === 1 ? 2 : 1;
const inside = (row: number, col: number) => row >= 0 && row < SIZE && col >= 0 && col < SIZE;
export const index = (row: number, col: number) => row * SIZE + col;

export function formatGomokuBoard(board: readonly number[], last?: Point): string {
  const rows = Array.from({ length: SIZE }, (_, row) => {
    const cells = board.slice(index(row, 0), index(row + 1, 0)).map((cell, col) => {
      const stone = '.XO'[cell];
      return row === last?.row && col === last.col ? stone.toLowerCase() : stone;
    }).join('');
    return `${String(row).padStart(2)} ${cells}`;
  });
  return ['X黑 O白 .空，小写是末手。列号上下合读。', '             11111', '   012345678901234', ...rows].join('\n');
}

export function gomokuTurnAction(
  board: readonly number[], hints: readonly Point[], target?: { table: string; revision: number },
): string {
  const empty = board.indexOf(0);
  if (empty < 0) return '';
  const { row, col } = hints[0] ?? { row: Math.floor(empty / SIZE), col: empty % SIZE };
  return `行列用 JSON 整数。可直接执行 parlor_game_action ${JSON.stringify({ ...target, action: 'place', params: { row, col } })}`;
}

export function formatGomokuAdvice(hints: readonly Hint[], warning?: Warning): string {
  const suggestions = hints.map(({ row, col, reason, level }) =>
    `(${row},${col}) ${level === 'win' ? '连五' : reason}`).join('；');
  return [warning?.text, suggestions && `建议（行,列）：${suggestions}`].filter(Boolean).join('\n');
}

export function bestLine(board: readonly number[], { row: originRow, col: originCol }: Point, color: Color): Point[] {
  const point = { row: originRow, col: originCol };
  let best: Point[] = [point];
  for (const [dr, dc] of directions) {
    const line: Point[] = [point];
    for (const sign of [-1, 1]) {
      let row = point.row + sign * dr;
      let col = point.col + sign * dc;
      while (inside(row, col) && board[index(row, col)] === color) {
        line.push({ row, col });
        row += sign * dr;
        col += sign * dc;
      }
    }
    if (line.length > best.length) best = line;
  }
  return best;
}

function findOpenThrees(board: readonly number[], color: Color): OpenThree[] {
  const threes: OpenThree[] = [];
  const isEmpty = (row: number, col: number) => inside(row, col) && board[index(row, col)] === 0;
  for (let i = 0; i < CAPACITY; i++) {
    if (board[i] !== color) continue;
    const row = Math.floor(i / SIZE), col = i % SIZE;
    for (const [dr, dc] of directions) {
      if (!isEmpty(row - dr, col - dc) || !isEmpty(row + 3 * dr, col + 3 * dc)
        || board[index(row + dr, col + dc)] !== color || board[index(row + 2 * dr, col + 2 * dc)] !== color) continue;
      const blocks = [index(row - dr, col - dc), index(row + 3 * dr, col + 3 * dc)];
      const canExtendBefore = isEmpty(row - 2 * dr, col - 2 * dc);
      const canExtendAfter = isEmpty(row + 4 * dr, col + 4 * dc);
      // 只有一侧能延伸成活四时，封住那一侧的外端也能化解这条威胁。
      if (canExtendBefore && !canExtendAfter) blocks.push(index(row - 2 * dr, col - 2 * dc));
      if (canExtendAfter && !canExtendBefore) blocks.push(index(row + 4 * dr, col + 4 * dc));
      threes.push({ blocks, canMakeOpenFour: canExtendBefore || canExtendAfter });
    }
  }
  return threes;
}

function countWinningContinuations(board: readonly number[], { row, col }: Point, color: Color): number {
  // 双方都没有即胜点时，新赢点必在经过本手的五格里。重叠窗口可能指向同一个缺口。
  const wins = new Set<number>();
  for (const [dr, dc] of directions) {
    for (let start = -4; start <= 0; start++) {
      const end = start + 4;
      if (!inside(row + start * dr, col + start * dc) || !inside(row + end * dr, col + end * dc)) continue;
      let stones = 0, gap = -1;
      for (let offset = start; offset <= end; offset++) {
        if (offset === 0) continue;
        const i = index(row + offset * dr, col + offset * dc);
        if (board[i] === color) stones++;
        if (board[i] === 0) gap = i;
      }
      if (stones === 3 && gap >= 0) wins.add(gap);
    }
  }
  return wins.size;
}

export function analyzeGomoku(board: readonly number[], color: Color): { hints: Hint[]; warning: Warning | null } {
  const opponent = other(color);
  const threes = findOpenThrees(board, opponent);
  const forcingThrees = threes.filter(three => three.canMakeOpenFour);
  const winningReplies: number[] = [];
  const candidates: Array<Point & { attack: number; defense: number }> = [];
  for (let i = 0; i < CAPACITY; i++) {
    if (board[i] !== 0) continue;
    const point = { row: Math.floor(i / SIZE), col: i % SIZE };
    const attack = bestLine(board, point, color).length;
    const defense = bestLine(board, point, opponent).length;
    if (defense >= 5) winningReplies.push(i);
    candidates.push({ ...point, attack, defense });
  }
  const fourThree = winningReplies.length === 1 && forcingThrees.some(three => !three.blocks.includes(winningReplies[0]!));
  const doubleThree = forcingThrees.length >= 2 && !forcingThrees[0]!.blocks.some(point =>
    forcingThrees.every(three => three.blocks.includes(point)));
  const warning: Warning | null = fourThree ? { level: 'danger', text: '对方四三，单手封堵挡不住两路。' }
    : doubleThree ? { level: 'danger', text: '对方双活三，单手封堵挡不住两路。' }
    : threes.length ? { level: 'block', text: '对方有活三。不堵就被连成五，有冲四时可抢先手。' } : null;
  const immediateWin = winningReplies.length > 0 || candidates.some(({ attack }) => attack >= 5);
  const ranked = candidates.map(({ row, col, attack, defense }) => {
    const i = index(row, col);
    const blockedThrees = threes.filter(three => three.blocks.includes(i));
    const blocksThree = blockedThrees.length;
    const blocksEnd = blockedThrees.some(({ blocks: [before, after] }) => i === before || i === after);
    const wins = immediateWin ? 0 : countWinningContinuations(board, { row, col }, color);
    const forcedWin = wins >= 2;
    const counterFour = wins === 1;
    const distance = Math.abs(row - 7) + Math.abs(col - 7);
    const priority = attack >= 5 ? 6 : defense >= 5 ? 5 : forcedWin ? 4 : doubleThree && counterFour ? 3
      : blocksEnd || blocksThree > 1 ? 2 : counterFour ? 1 : 0;
    const score = (attack >= 5 || defense >= 5 ? 0 : 30 * attack + 18 * defense) - distance;
    const level: Level = attack >= 5 ? 'win' : forcedWin ? 'shape' : defense >= 5 || blocksThree ? 'block' : 'shape';
    const reason = level === 'win' ? '这一步可以连五获胜'
      : defense >= 5 ? '挡住对方下一步连五'
      : forcedWin ? `留下${wins}个连五点，对方挡不住，下一手必胜`
      : blocksThree ? '封堵对方活三'
      : counterFour ? '冲四抢先手'
      : attack >= 2 ? '延伸自己的棋形'
      : defense >= 2 ? '限制对手的棋形' : '靠近棋盘中央';
    return { row, col, level, priority, blocksThree, score, reason };
  });
  const hints = ranked.sort((a, b) => b.priority - a.priority || b.blocksThree - a.blocksThree || b.score - a.score).slice(0, 3)
    .map(({ row, col, reason, level }) => ({ row, col, reason, level }));
  return { hints, warning };
}

export function gomokuHints(board: readonly number[], color: Color): Hint[] {
  return analyzeGomoku(board, color).hints;
}

export function isPoint(value: unknown): value is Point {
  const point = value as Partial<Point> | null;
  return !!point && Number.isInteger(point.row) && Number.isInteger(point.col)
    && inside(point.row!, point.col!);
}

/** 认输只有一个布尔标记，不带坐标。 */
export function isResign(value: unknown): value is { resign: true } {
  return !!value && typeof value === 'object' && (value as { resign?: unknown }).resign === true;
}
