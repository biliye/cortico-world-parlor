/** 只加载已构建的网页和模拟响应，验证最终层叠、点击与断点行为。 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { GAME_SPECS } from '../src/protocol/game-specs.ts';

const browser = await chromium.launch({ channel: 'chrome' });
const seat = { id: 's1', cooId: 'sample', name: '小满', kind: 'human' };

async function open(room, recommended = false) {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ room, seat }) => {
    localStorage.setItem('parlor-play-v1', JSON.stringify({
      room, seatId: seat.id, cooId: seat.cooId, name: seat.name, token: 'test', cooSecret: 'test',
    }));
  }, { room, seat });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'https://parlor.test') return route.abort();
    const path = url.pathname;
    if (path === '/play') return route.fulfill({ path: 'src/web/play.html' });
    if (path.startsWith('/play/assets/')) {
      const asset = path.slice('/play/assets/'.length);
      if (!/^(vue\/)?[\w.-]+\.(js|css)$/.test(asset)) return route.abort();
      return route.fulfill({ path: 'src/web/' + asset });
    }
    if (path.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: ': ok\n\n' });
    if (path.endsWith('/location')) return route.fulfill({ json: { room, seat } });
    if (path.endsWith('/room')) return route.fulfill({ json: {
      id: room, name: '测试', seat, seats: [seat], latest: 0, now: Date.now(), tables: [], events: [], online: [],
    } });
    const rooms = recommended ? [{ id: 'test', name: '推荐', seats: 12, capacity: 30, games: [] }] : [];
    return route.fulfill({ json: { rooms, items: [], events: [], messages: [], announcements: [],
      news: [], seats: [], recruitments: [], capabilities: [] } });
  });
  await page.goto('https://parlor.test/play?room=' + room);
  return { page, errors };
}

const widths = [1440, 641, 640, 390];

async function checkRoom() {
  const { page, errors } = await open('sample');
  const toggle = page.locator('.members-toggle');
  const shortcut = page.locator('.room-open-shortcut');
  const row = page.locator('.member-row');
  const heading = page.locator('.room-games-heading');
  await toggle.waitFor({ state: 'attached' });
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const mobile = width <= 640;
    for (const control of [toggle, shortcut]) {
      assert.equal(await control.isVisible(), mobile, width + 'px ' + control);
      if (mobile) assert.ok((await control.boundingBox()).height >= 44, '窄屏点击区域至少 44px');
    }
    assert.equal(await heading.isVisible(), mobile);
    assert.equal(await row.isVisible(), !mobile);
    if (!mobile) continue;
    for (const expanded of [true, false]) {
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), String(expanded));
      assert.equal(await row.isVisible(), expanded);
    }
    await shortcut.click();
    assert.ok(await heading.evaluate(el => document.activeElement === el));
  }
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkHall(recommended) {
  const { page, errors } = await open('hall', recommended);
  const cta = page.locator(recommended ? '.hero-now .cta' : '.hero-copy .cta');
  await cta.waitFor();
  const choices = await page.locator('.board-select option').evaluateAll(nodes => nodes.map(n => n.value));
  assert.deepEqual(choices, GAME_SPECS.filter(spec => spec.enabled).map(spec => spec.id));
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => window.parlorTheme.set(theme), theme);
      const style = await cta.evaluate(el => {
        const actual = getComputedStyle(el);
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--lime)';
        probe.style.color = 'var(--lime-ink)';
        el.append(probe);
        const expected = getComputedStyle(probe);
        const result = { background: actual.backgroundColor, color: actual.color, weight: actual.fontWeight,
          fill: expected.backgroundColor, ink: expected.color };
        probe.remove();
        return result;
      });
      assert.notEqual(style.fill, 'rgba(0, 0, 0, 0)');
      assert.deepEqual([style.background, style.color, style.weight], [style.fill, style.ink, '700'],
        [width, theme, recommended, JSON.stringify(style)].join(' '));
    }
  }
  assert.deepEqual(errors, []);
  await page.close();
}

try {
  await checkRoom();
  await checkHall(false);
  await checkHall(true);
  console.log('客厅断点与交互、大厅两种入口及明暗主题、快速匹配通过。');
} finally {
  await browser.close();
}
