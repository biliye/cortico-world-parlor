/** 只加载已构建的网页和模拟响应，验证最终层叠、点击与断点行为。 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { GAME_SPECS } from '../src/protocol/game-specs.ts';
import { WordTable } from '../src/gateway/games/word-table.ts';

const browser = await chromium.launch({ channel: 'chrome' });
const seat = { id: 's1', cooId: 'sample', name: '小满', kind: 'human' };
const wolfTable = { id: 'wolf', game: 'werewolf', status: 'open', seats: [], capacity: 9 };

async function open(room, recommended = false, fixture = null) {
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
    if (fixture && path.endsWith('/action')) {
      const body = route.request().postDataJSON();
      fixture.play(body);
      return route.fulfill({ json: { ok: true, seq: fixture.revision, ...fixture.snapshot() } });
    }
    if (path.endsWith('/room')) return route.fulfill({ json: {
      id: room, name: '测试', seat, seats: [seat], latest: 0, now: Date.now(),
      tables: room === 'hall' ? [] : [wolfTable], events: [], online: [],
      ...fixture?.snapshot(),
    } });
    const rooms = recommended ? [
      { id: 'test', name: '推荐', seats: 12, capacity: 30, mine: true, games: ['werewolf'] },
      { id: 'cards', name: '牌局', seats: 2, capacity: 30, games: ['ddz'] },
    ] : [];
    return route.fulfill({ json: { rooms, items: [], events: [], messages: [], announcements: [],
      news: [], seats: [], recruitments: [], capabilities: [] } });
  });
  await page.goto('https://parlor.test/play?room=' + room + (fixture ? '&view=table&table=test' : ''));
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

async function checkWordTable(game, host) {
  const story = game === 'story-chain';
  const other = { id: 's2', name: '小雪' };
  const engine = new WordTable(game, host ? seat : other);
  engine.join(host ? other : seat);
  engine.start(engine.host, Date.now());
  const spec = GAME_SPECS.find(item => item.id === game);
  const fixture = {
    revision: 3,
    snapshot() {
      const table = { ...engine.public(), id: 'test', revision: this.revision, text: engine.publicText() };
      const tablePrivate = { ...engine.view(seat.id), tableId: table.id, revision: this.revision };
      return { table, tables: [table], tablePrivate };
    },
    play(body) {
      assert.equal(body.type, spec.actionType);
      assert.equal(body.table, 'test');
      assert.equal(body.revision, this.revision);
      assert.ok(body.requestId);
      engine.act(seat.id, spec.toAction(body), Date.now());
      this.revision++;
      if (body.move === 'secret') {
        engine.act(other.id, { move: 'ask', text: '能装水吗？', turnNo: 2 }, Date.now());
        this.revision++;
      }
    },
  };
  if (!host) engine.act(other.id, { move: 'secret', text: '茶壶', turnNo: 1 }, Date.now());
  const { page, errors } = await open('sample', false, fixture);
  const board = page.locator('.word-game');
  const click = name => board.getByRole('button', { name, exact: true }).click();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 840 });
    await board.waitFor();
    assert.ok(await board.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  if (!host) {
    assert.ok(!(await board.innerText()).includes('茶壶'));
    await click('直接猜');
  }
  await board.locator('input').fill(story ? '忽然下起了雨。' : '茶壶');
  await click(story ? '写下这一句' : host ? '封存谜底' : '猜谜底');
  if (story) await board.getByText('忽然下起了雨。').waitFor();
  else if (host) {
    await click('是');
    await board.getByText('是', { exact: true }).and(board.locator('.clue b')).waitFor();
    assert.equal(await board.locator('.clue b').innerText(), '是');
  } else await board.getByText('再来一局').waitFor();
  assert.deepEqual(errors, []);
  await page.close();
}

try {
  await checkWordTable('story-chain', true);
  await checkWordTable('twenty-questions', true);
  await checkWordTable('twenty-questions', false);
  await checkRoom();
  await checkHall(false);
  await checkHall(true);
  console.log('三行接龙与二十问操作，客厅、聊天与牌桌断点，大厅明暗主题、快速匹配、收藏与我的客厅通过。');
} finally {
  await browser.close();
}
