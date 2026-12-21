import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const adapter = new URL('.', import.meta.url);
const absWorkingDir = fileURLToPath(adapter);
const dist = new URL('dist/', adapter);

await mkdir(dist, { recursive: true });
const [host, client] = await Promise.all([
  build({
    absWorkingDir, metafile: true, entryPoints: ['src/host.ts'], bundle: true,
    platform: 'node', target: 'node22', format: 'esm', outfile: 'dist/host.js',
  }),
  build({
    absWorkingDir, metafile: true, entryPoints: ['src/client.js'], bundle: true,
    format: 'iife', outfile: 'dist/client.js',
  }),
  copyFile(new URL('../../LICENSE', adapter), new URL('LICENSE', dist)),
  copyFile(new URL('../../assets/icon.webp', adapter), new URL('icon.webp', dist)),
]);

// 即使经过摇树优化，也不允许客户端从服务端引擎取值。
for (const result of [host, client]) {
  for (const input of Object.keys(result.metafile.inputs)) {
    if (/\/src\/(?:(?:gateway|shared-games|local-server)\/|.*(?:-table|doudizhu-bot)\.ts$)/.test(input.replaceAll('\\', '/'))) {
      throw new Error('DSH 意外依赖服务端模块 ' + input);
    }
  }
}
