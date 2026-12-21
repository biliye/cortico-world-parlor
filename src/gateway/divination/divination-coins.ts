import { HEXAGRAMS } from './divination-hexagrams.ts';
import { DIVINATION_TOSS_LIMIT, type CoinToss, type DivinationCoinDraw } from '../../protocol/divination-protocol.ts';

export function decodeTosses(rolls: string): CoinToss[] {
  return Array.from(rolls.matchAll(/([23])([23])([23])/g), ([, a, b, c]) => [
    a === '2' ? 2 : 3, b === '2' ? 2 : 3, c === '2' ? 2 : 3,
  ]);
}

export function resolveCoins(tosses: CoinToss[]): DivinationCoinDraw['coins'] {
  if (tosses.length !== DIVINATION_TOSS_LIMIT) throw new Error('铜钱卦须摇满六次');
  const sums = tosses.map(([a, b, c]) => a + b + c);
  const isMoving = (sum: number) => sum === 6 || sum === 9;
  const base = sums.map(sum => sum % 2);
  const [name, judgment, lines] = HEXAGRAMS[base.join('')];
  const moving = sums.flatMap((sum, index) => isMoving(sum) ? [{ index, text: lines[index] }] : []);
  const changed = sums.map((sum, index) => isMoving(sum) ? 1 - base[index] : base[index]);
  return { tosses, primary: { name, judgment }, moving, changed: moving.length ? { name: HEXAGRAMS[changed.join('')][0] } : null };
}
