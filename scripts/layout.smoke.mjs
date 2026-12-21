/** 只加载已构建的网页和模拟响应，验证最终层叠、点击与断点行为。 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { GAME_SPECS } from '../src/protocol/game-specs.ts';

const browser = await chromium.launch({ channel: 'chrome' });
const seat = { id: 's1', cooId: 'sample', name: '小满', kind: 'human' };
const wolfTable = { id: 'wolf', game: 'werewolf', status: 'open', seats: [], capacity: 9 };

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
      id: room, name: '测试', seat, seats: [seat], latest: 0, now: Date.now(),
      tables: room === 'hall' ? [] : [wolfTable], events: [], online: [],
    } });
    const rooms = recommended ? [
      { id: 'test', name: '推荐', seats: 12, capacity: 30, mine: true, games: ['werewolf'] },
      { id: 'cards', name: '牌局', seats: 2, capacity: 30, games: ['ddz'] },
    ] : [];
    return route.fulfill({ json: { rooms, items: [], events: [], messages: [], announcements: [],
      news: [], seats: [], recruitments: [], capabilities: [] } });
  });
  await page.goto('https://parlor.test/play?room=' + room);
  return { page, errors };
}

const widths = [1440, 641, 640, 390];

async function css(page, selector, property) {
  return page.locator(selector).evaluate((el, key) => getComputedStyle(el)[key], property);
}

// 用浏览器解析主题变量，避免把当前主题色硬编码在断言里。
async function checkColor(page, selector, property, token) {
  const [actual, expected] = await page.locator(selector).evaluate((el, { property, token }) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(' + token + ')';
    el.append(probe);
    const result = [getComputedStyle(el)[property], getComputedStyle(probe).color];
    probe.remove();
    return result;
  }, { property, token });
  assert.equal(actual, expected, selector + ' ' + property + ' ' + token);
}

async function checkMoon(page, container, size) {
  const moon = container + ' .poster-motif i.moon-disc';
  const shape = await page.locator(moon).evaluate(el => {
    const s = getComputedStyle(el);
    return [s.width, s.height, s.borderRadius];
  });
  assert.deepEqual(shape, [size, size, '50%'], moon);
  assert.match(await css(page, moon, 'backgroundImage'), /^radial-gradient\(/);
}

async function checkRoom() {
  const { page, errors } = await open('sample');
  const toggle = page.locator('.members-toggle');
  const shortcut = page.locator('.room-open-shortcut');
  const row = page.locator('.member-row');
  const heading = page.locator('.room-games-heading');
  await toggle.waitFor({ state: 'attached' });
  for (const width of [1440, 1101, 1100, 900, 641, 640, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const mobile = width <= 640;
    const collapse = await css(page, '.chat-head-actions .chat-collapse', 'display');
    assert.equal(collapse === 'none', width <= 1100, width + 'px 聊天收起按钮');
    assert.match(await css(page, '.club-table-card.is-night .club-felt', 'backgroundImage'), /^radial-gradient\(/);
    if (width <= 1100) await checkColor(page, '.rail-me-link', 'color', '--text');
    for (const control of [toggle, shortcut]) {
      assert.equal(await control.isVisible(), mobile, width + 'px ' + control);
      if (mobile) assert.ok((await control.boundingBox()).height >= 44, '窄屏点击区域至少 44px');
    }
    assert.equal(await heading.isVisible(), mobile);
    assert.equal(await row.isVisible(), !mobile);
    if (!mobile) continue;
    assert.equal(await css(page, '.room-tables-head', 'alignItems'), 'center');
    assert.equal(await css(page, '.room-tables-head', 'gap'), '4px 10px');
    for (const expanded of [true, false]) {
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), String(expanded));
      assert.equal(await row.isVisible(), expanded);
    }
    await shortcut.click();
    assert.ok(await heading.evaluate(el => document.activeElement === el));
  }
  await page.getByRole('button', { name: /围观这桌/ }).click();
  for (const [width, height, hidden] of [[390, 900, true], [640, 900, true], [641, 900, false], [900, 390, true]]) {
    await page.setViewportSize({ width, height });
    const display = await css(page, '.view-table .table-back-secondary', 'display');
    assert.equal(display === 'none', hidden, width + '×' + height + ' 牌桌次返回按钮');
  }
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkHall(recommended) {
  const { page, errors } = await open('hall', recommended);
  const cta = recommended ? '.hero-now .cta' : '.hero-copy .cta';
  await page.locator(cta).waitFor();
  const choices = await page.locator('.board-select option').evaluateAll(nodes => nodes.map(n => n.value));
  assert.deepEqual(choices, GAME_SPECS.filter(spec => spec.enabled).map(spec => spec.id));
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => window.parlorTheme.set(theme), theme);
      if (recommended) {
        await checkMoon(page, '.poster', '56px');
        await checkColor(page, '.poster.club-room-card:has(.art-moon)', 'backgroundColor', '--panel');
        await checkColor(page, '.create.hall-create', 'backgroundColor', '--panel');
      }
      await checkColor(page, cta, 'backgroundColor', '--lime');
      await checkColor(page, cta, 'color', '--lime-ink');
      assert.notEqual(await css(page, cta, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
      assert.equal(await css(page, cta, 'fontWeight'), '700');
    }
  }
  if (recommended) {
    await page.locator('.art-moon .poster-fav').click();
    await page.locator('.art-cards .poster-fav').click();
    await page.locator('.rail-btn[title="收藏的地方"]').click();
    await checkMoon(page, '.fav-thumb', '34px');
    const card = '.fav-thumb.art-cards .poster-motif i:first-child';
    assert.equal(await css(page, card, 'width'), '22px');
    assert.equal(await css(page, card, 'height'), '32px');
    await page.locator('.rail-btn[title="我的客厅"]').click();
    assert.equal(await css(page, 'button.mine-card.add', 'borderStyle'), 'dashed');
    await checkColor(page, 'button.mine-card.add', 'borderTopColor', '--line');
  }
  assert.deepEqual(errors, []);
  await page.close();
}

try {
  await checkRoom();
  await checkHall(false);
  await checkHall(true);
  console.log('客厅、聊天与牌桌断点，大厅明暗主题、快速匹配、收藏与我的客厅通过。');
} finally {
  await browser.close();
}
