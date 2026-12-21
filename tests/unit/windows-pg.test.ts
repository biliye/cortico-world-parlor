import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { windowsCluster } from '../helpers/windows-pg.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pg control-'));
  const pid = (id = 42, path = dir, port = 23456) =>
    writeFileSync(join(dir, 'postmaster.pid'), [id, path, 123, port].join('\r\n'));
  const run = vi.fn(async (_args: string[]) => {});
  return { dir, pid, run, cluster: windowsCluster(dir, 23456, run) };
}

it('只等待本轮目录的 PG 启停，控制命令失败不得算作停库成功', async () => {
  const { dir, pid, run, cluster } = fixture();
  pid();
  await cluster.start();
  expect(run.mock.calls[0][0]).toEqual(['start', '-D', dir, '-w', '-t', '60', '-l',
    join(dir, 'server.log'), '-o', '-h 127.0.0.1 -p 23456 -c max_connections=50']);
  run.mockRejectedValueOnce(new Error('stop failed'));
  await expect(cluster.stop()).rejects.toThrow('stop failed');
  expect(run.mock.calls[1][0]).toEqual(['stop', '-D', dir, '-m', 'fast', '-w', '-t', '12']);
});

it.runIf(process.platform === 'win32')('Windows 数据目录大小写不同仍能确认同一集群', async () => {
  const { dir, pid, run, cluster } = fixture();
  pid(42, dir.toUpperCase());
  await cluster.start();
  pid(42, dir.toLowerCase());
  await cluster.stop();
  expect(run.mock.calls.map(([args]) => args[0])).toEqual(['start', 'stop']);
});

it('PID、数据目录或端口变化时拒绝停止其他集群', async () => {
  const { dir, pid, run, cluster } = fixture();
  pid();
  await cluster.start();
  pid(77);
  await expect(cluster.stop()).rejects.toThrow('归属不明');
  pid(42, join(dir, 'other'));
  await expect(cluster.stop()).rejects.toThrow('不匹配');
  pid(42, dir, 23457);
  await expect(cluster.stop()).rejects.toThrow('不匹配');
  expect(run).toHaveBeenCalledTimes(1);
});
