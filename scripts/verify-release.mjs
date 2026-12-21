/**
 * 打包并验收 World（cortico-world-parlor）与网关（cortico-parlor-gateway）两份候选 tarball。
 * 把 TESTING.md 里的多步手工校验收敛为单条命令，方便本地与 CI 复用。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const scratch = join(root, '.task-tmp');
mkdirSync(scratch, { recursive: true });
const checkDir = mkdtempSync(join(scratch, 'release-check-'));
const worldDir = join(checkDir, 'world');
const gatewayDir = join(checkDir, 'gateway');

function run(command, args, cwd = root) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function runPnpm(args) {
  const pnpm = process.env.npm_execpath;
  if (pnpm && /\.[cm]?js$/i.test(pnpm)) {
    run(process.execPath, [pnpm, ...args]);
    return;
  }
  run(pnpm || (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'), args);
}

try {
  mkdirSync(worldDir, { recursive: true });
  mkdirSync(gatewayDir, { recursive: true });

  runPnpm(['pack', '--pack-destination', checkDir]);
  runPnpm(['pack:gateway', checkDir]);

  run('tar', ['-xzf', join(checkDir, `cortico-world-parlor-${version}.tgz`), '-C', worldDir]);
  run('tar', ['-xzf', join(checkDir, `cortico-parlor-gateway-${version}.tgz`), '-C', gatewayDir]);

  run(process.execPath, [join(root, 'scripts/check-release.mjs'), join(worldDir, 'package')]);
  run(process.execPath, [join(root, 'scripts/check-release.mjs'), join(gatewayDir, 'package')]);
  run(process.execPath, [join(root, 'scripts/check-webui.mjs'), join(worldDir, 'package')]);
} finally {
  const within = relative(scratch, checkDir);
  if (within && !within.startsWith('..') && !isAbsolute(within)) {
    rmSync(checkDir, { recursive: true, force: true });
  }
}
