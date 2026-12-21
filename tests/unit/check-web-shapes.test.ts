import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { expect, it } from 'vitest';

const checker = new URL('../../scripts/check-web-shapes.mjs', import.meta.url);
const play = new URL('../../src/web/play.css', import.meta.url);
const scratch = fileURLToPath(new URL('../../.task-tmp/', import.meta.url));

it('合并后的 Vue 样式在所有断点都保持相同的根选择器权重', () => {
  const parts = readFileSync(play, 'utf8').split('/* ——— 基座 ——— */');
  expect(parts).toHaveLength(2);
  const unscoped: string[] = [];
  postcss.parse(parts[1]).walkRules(rule => {
    if (rule.parent?.type === 'atrule' && /^(?:-\w+-)?keyframes$/i.test(rule.parent.name)) return;
    for (const selector of rule.selectors) {
      if (!/^html\.vue-app(?![\w-])/.test(selector)) unscoped.push(selector);
    }
  });
  expect(unscoped).toEqual([]);
});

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
