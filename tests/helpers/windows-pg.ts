import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);

function clusterPath(path: string): string {
  if (process.platform !== 'win32') return resolve(path);
  // postmaster.pid 可能使用短文件名或不同的盘符大小写。
  try {
    return realpathSync.native(path).toLowerCase();
  } catch {
    return resolve(path).toLowerCase();
  }
}

// embedded-postgres 在 Windows 上以 taskkill 结束进程树。让同一份二进制的
// pg_ctl 按本轮数据目录启停，等待就绪和停库，失败时保留服务端日志与状态。
export function windowsCluster(dir: string, port: number, control: (args: string[]) => Promise<void>) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效的测试 PG 端口');
  const verify = () => {
    const [pid, path, , actualPort] = readFileSync(join(dir, 'postmaster.pid'), 'utf8').split(/\r?\n/);
    if (!/^[1-9]\d*$/.test(pid) || !path || clusterPath(path) !== clusterPath(dir) || Number(actualPort) !== port) {
      throw new Error('隔离 PG 目录或端口不匹配，保留现场');
    }
    return pid;
  };
  let owner: string | undefined;
  return {
    async start() {
      await control(['start', '-D', dir, '-w', '-t', '60', '-l', join(dir, 'server.log'),
        '-o', `-h 127.0.0.1 -p ${port} -c max_connections=50`]);
      owner = verify();
    },
    async stop() {
      if (!owner || verify() !== owner) throw new Error('隔离 PG 进程归属不明，保留现场');
      await control(['stop', '-D', dir, '-m', 'fast', '-w', '-t', '12']);
    },
  };
}

export async function bundledWindowsCluster(dir: string, port: number) {
  const require = createRequire(import.meta.url);
  const fromEmbedded = createRequire(require.resolve('embedded-postgres'));
  const binary = fromEmbedded.resolve('@embedded-postgres/windows-x64');
  const { pg_ctl } = await import(/* @vite-ignore */ pathToFileURL(binary).href);
  return windowsCluster(dir, port, async args => {
    await execute(pg_ctl, args, { windowsHide: true, timeout: args[0] === 'start' ? 65_000 : 14_000 });
  });
}
