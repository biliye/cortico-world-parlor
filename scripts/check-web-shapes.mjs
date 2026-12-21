import { readdirSync, readFileSync } from 'node:fs';
import postcss from 'postcss';

const web = new URL('../web-src/', import.meta.url);
const play = 'src/web/play.css';
const identity = 'src/web/identity.css';
const games = 'web-src/components/games/';

// Capsules are reserved for status labels and counts. The selector must match the whole rule.
const capsules = new Map([
  [play, new Set(['.conn-chip', '.tool-badge', '.poster-chip', '.mine-tag', '.tag'].map(name => `html.vue-app ${name}`))],
  [games + 'MahjongGame.vue', new Set(['.position', '.mark', '.lack'])],
  [games + 'Monopoly2dGame.vue', new Set(['.m2d-badge'])],
  [games + 'WerewolfGame.vue', new Set(['.wf-core-sub.is-picked'])],
]);

// Round avatars, indicators and game artwork are registered by file and whole selector.
const circles = new Map([
  [play, new Set([
    '.rail-me', '.pulse', '.live-dot', '.hero-now .dot', '.car-dot::before',
    '.notice-item::before', '.poster-motif .die::before, html.vue-app .poster-motif .die::after',
    '.poster-motif i.moon-disc', '.poster-motif i.moon-disc::after', '.poster-chip .dot', '.empty-dash',
    '.avatar', '.scope-dot', '.mail-seal', '.unread-dot', '.join-felt', '.join-felt::after',
    '.club-felt', '.turn-timer', '.turn-timer::before',
  ].map(selector => `html.vue-app ${selector}`))],
  ['web-src/components/DivinationCoins.vue', new Set(['.tray-field::before, .tray-field::after', '.copper'])],
  ['web-src/components/DivinationNotice.vue', new Set(['.dv-eyebrow i'])],
  ['web-src/components/RoomTransition.vue', new Set(['.transit-symbol'])],
  ['web-src/views/DivinationView.vue', new Set([
    '.dv-eyebrow i', '.note-line.loading::before', '.draw::before', '.tube::before', '.tube-mouth', '.tube-hole', '.interpret-label i',
  ])],
  [games + 'AeroplaneGame.vue', new Set(['.hub', '.flight-dice i'])],
  [games + 'FourColourGame.vue', new Set(['.colour-avatar', '.current-colour i'])],
  [games + 'GoGame.vue', new Set(['.go-point:not(:disabled):hover', '.go-point:focus-visible, .go-point.selected', '.go-stone, .go-star'])],
  [games + 'GomokuGame.vue', new Set(['.star', '.stone', '.gomoku-point.ghost::after', '.gomoku-point.selected::after'])],
  [games + 'MahjongGame.vue', new Set(['.dot'])],
  [games + 'WerewolfGame.vue', new Set(['.wf-ring', '.wf-seat-medallion'])],
  [games + 'WerewolfSpeech.vue', new Set(['.wf-speech-avatar'])],
  [games + 'XiangqiGame.vue', new Set(['.piece', '.target-dot', '.seat-color'])],
]);

// Geometry of illustrations and game pieces drawn in CSS at their own scale.
const artwork = new Map([
  [play, { 'html.vue-app .empty-chair': '30px 30px 9px 9px' }],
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

const standardRadius = /^(?:inherit|(?:0|var\(--r-[1-4]\))(?: (?:0|var\(--r-[1-4]\))){0,3})$/;
const radiusProperty = /^border(?:-[a-z-]+)?-radius$/i;
const errors = [];

function ruleSelectors(declaration) {
  const selectors = [];
  for (let node = declaration.parent; node; node = node.parent) {
    if (node.type === 'rule') selectors.unshift(node.selector.trim().replaceAll(/\s+/g, ' '));
  }
  return selectors;
}

function check(path, css) {
  postcss.parse(css, { from: path }).walkDecls(radiusProperty, declaration => {
    const value = declaration.value.trim().replaceAll(/\s+/g, ' ');
    if (standardRadius.test(value)) return;

    const selectors = ruleSelectors(declaration);
    // A nested rule can have the same text as a registered selector but a different match set.
    if (selectors.length === 1) {
      const [selector] = selectors;
      if (artwork.get(path)?.[selector] === value) return;
      if (value === 'var(--r-pill)' && capsules.get(path)?.has(selector)) return;
      if (value === 'var(--r-round)' && circles.get(path)?.has(selector)) return;
    }
    errors.push(`${path} ${selectors.join(' > ')}: ${declaration.prop}: ${value}`);
  });
}

const base = readFileSync(new URL(`../${play}`, import.meta.url), 'utf8');
for (const [i, value] of ['4px', '8px', '12px', '16px'].entries()) {
  if (!new RegExp(`--r-${i + 1}:\\s*${value};`).test(base)) errors.push(`${play} --r-${i + 1} must be ${value}`);
}
check(play, base);
check(identity, readFileSync(new URL('../' + identity, import.meta.url), 'utf8'));

const authored = readdirSync(web, { recursive: true }).filter(path => /\.(?:css|vue)$/.test(path));
for (const path of authored) {
  const source = readFileSync(new URL(path.replaceAll('\\', '/'), web), 'utf8');
  const label = 'web-src/' + path.replaceAll('\\', '/');
  if (path.endsWith('.css')) check(label, source);
  else for (const [, css] of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) check(label, css);
}

if (errors.length) {
  console.error('Use a registered radius token. Circles and capsules require a registered selector.');
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Web shapes checked in ${authored.length + 2} source files.`);
}
