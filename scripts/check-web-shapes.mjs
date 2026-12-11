import { readdirSync, readFileSync } from 'node:fs';

const web = new URL('../web-src/', import.meta.url);
const night = 'src/web/night.css';
const games = 'web-src/components/games/';

// Capsules are reserved for status labels and counts. The selector must match the whole rule.
const capsules = new Map([
  [night, new Set(['.conn-chip', '.tool-badge', '.poster-chip', '.mine-tag', '.tag'].map(name => `html.vue-app ${name}`))],
  [games + 'MahjongGame.vue', new Set(['.position', '.mark', '.lack'])],
  [games + 'Monopoly2dGame.vue', new Set(['.m2d-badge'])],
  [games + 'WerewolfGame.vue', new Set(['.wf-core-sub.is-picked'])],
]);

// Geometry of illustrations and game pieces drawn in CSS at their own scale.
const artwork = new Map([
  [night, { 'html.vue-app .empty-chair': '30px 30px 9px 9px' }],
  [games + 'AeroplaneGame.vue', {
    '.hangar': '10%', '.parking': '24%', '.track, .lane, .hub': '18%',
    '.plane': '26%', '.plane > span': '65% 0 28% 0', '.flight-target': '25%',
  }],
  [games + 'FourColourCard.vue', { '.colour-card': '7%' }],
  [games + 'MahjongGame.vue', {
    '.tile::before': '4px 4px 1px 1px', '.sz-hand::before': '5px 5px 1px 1px',
    '.backs:not(.backs-side) > span::before': '3px 0 1px 0', '.backs:not(.backs-side) > span::after': '0 3px 3px 0',
    '.backs-side > span::before': '1.1px 0 0 1.1px', '.backs-side > span::after': '0 1px 1px 0',
  }],
]);

const round = /^(?:inherit|(?:0|var\(--r-(?:[1-4]|round)\))(?: (?:0|var\(--r-(?:[1-4]|round)\))){0,3})$/;
const usage = /(?:^|;)\s*border(?:-[a-z-]+)?-radius\s*:\s*([^;]+)/gi;
const errors = [];

function check(path, css) {
  const clean = css.replaceAll(/\/\*[\s\S]*?\*\//g, '');
  for (const [, header, declarations] of clean.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    const selector = header.trim().replaceAll(/\s+/g, ' ');
    for (const [, raw] of declarations.matchAll(usage)) {
      const value = raw.trim().replaceAll(/\s+/g, ' ');
      if (round.test(value) || artwork.get(path)?.[selector] === value) continue;
      if (value === 'var(--r-pill)' && capsules.get(path)?.has(selector)) continue;
      errors.push(`${path} ${selector}: border-radius: ${value}`);
    }
  }
}

const base = readFileSync(new URL(`../${night}`, import.meta.url), 'utf8');
for (const [i, value] of ['4px', '8px', '12px', '16px'].entries()) {
  if (!new RegExp(`--r-${i + 1}:\\s*${value};`).test(base)) errors.push(`${night} --r-${i + 1} must be ${value}`);
}
check(night, base);

const authored = readdirSync(web, { recursive: true }).filter(path => /\.(?:css|vue)$/.test(path));
for (const path of authored) {
  const source = readFileSync(new URL(path.replaceAll('\\', '/'), web), 'utf8');
  const label = 'web-src/' + path.replaceAll('\\', '/');
  if (path.endsWith('.css')) check(label, source);
  else for (const [, css] of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) check(label, css);
}

if (errors.length) {
  console.error('Use a registered radius token. Capsules are only for registered labels and counters.');
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Web shapes checked in ${authored.length + 1} source files.`);
}
