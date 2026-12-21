import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const checker = new URL('../../scripts/check-web-shapes.mjs', import.meta.url);
const play = new URL('../../src/web/play.css', import.meta.url);
const scratch = fileURLToPath(new URL('../../.task-tmp/', import.meta.url));

it.each([
  ['圆形按钮', 'button { border-radius: var(--r-round); }', 'var(--r-round)'],
  ['带嵌套的外层声明', 'button { border-radius: 17px; &:hover { color: red; } }', '17px'],
  ['嵌套媒体查询的声明', 'button { @media (hover: hover) { border-start-start-radius: 17px; } }', '17px'],
])('圆角检查拒绝%s', (_name, css, radius) => {
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'web-shapes-'));
  try {
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'src/web'), { recursive: true });
    mkdirSync(join(root, 'web-src'));
    copyFileSync(checker, join(root, 'scripts/check-web-shapes.mjs'));
    copyFileSync(new URL('../../src/web/identity.css', import.meta.url), join(root, 'src/web/identity.css'));
    copyFileSync(play, join(root, 'src/web/play.css'));
    writeFileSync(join(root, 'web-src/Probe.vue'), `<style scoped>${css}</style>`);

    for (const file of ['play', 'identity']) {
      writeFileSync(join(root, 'src/web/' + file + '.css'), css, { flag: 'a' });
    }
    const result = spawnSync(process.execPath, [join(root, 'scripts/check-web-shapes.mjs')], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('web-src/Probe.vue button:');
    expect(result.stderr).toContain('src/web/play.css button:');
    expect(result.stderr).toContain('src/web/identity.css button:');
    expect(result.stderr).toContain(radius);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
