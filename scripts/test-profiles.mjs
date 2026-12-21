import { existsSync } from 'node:fs';

export const unitTests = ['tests/unit/**/*.test.ts'];

export const pgSmokeTests = [
  'tests/pg/pg-lifecycle-upgrade.test.ts',
  'tests/pg/lifecycle-account.test.ts',
  'tests/pg/table-host.test.ts',
  'tests/pg/ledger-db.test.ts',
  'tests/pg/pg-test-resources.test.ts',
];

export function planTests(mode = 'unit', filters = []) {
  if (!['unit', 'pg', 'all'].includes(mode)) throw new Error('测试模式只支持 unit / pg / all');
  if (mode === 'all' && filters.length) throw new Error('完整回归不接受文件或用例筛选；指定回归请用 test:pg');
  if (filters.some(value => value === '--config' || value.startsWith('--config='))) {
    throw new Error('请用 test / test:pg / test:all 选择模式，不覆盖受管测试配置');
  }
  // 兼容原有 tests/name.test.ts 与仅文件名的定向调用。
  filters = filters.map(value => {
    if (!value.endsWith('.test.ts')) return value;
    const file = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^tests\//, '');
    if (/^(unit|pg)\//.test(file)) return 'tests/' + file;
    if (file.includes('/')) return value;
    return ['unit', 'pg'].map(dir => `tests/${dir}/${file}`).find(existsSync) ?? value;
  });
  const paths = filters.filter(value => value.endsWith('.test.ts'));
  if (mode === 'unit' && paths.some(file => !file.startsWith('tests/unit/'))) mode = 'pg';
  const targeted = paths.length > 0;
  return {
    mode,
    label: mode === 'all' ? '完整回归' : mode === 'unit' ? '快测（不启动PG，不是完整回归）' : targeted ? '指定文件真实PG回归' : '核心真实PG回归（不是完整回归）',
    include: mode === 'unit' ? unitTests : mode === 'pg' && !targeted ? pgSmokeTests : ['tests/**/*.test.ts'],
    filters,
    pg: mode !== 'unit',
  };
}
