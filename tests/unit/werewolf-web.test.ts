/**
 * 狼人杀网页层：角色牌路由、磁盘素材与打包完整性。
 * 不碰浏览器，只走 HTTP 与源码文本；页面本身由浏览器冒烟另行目击。
 *
 * 路径前缀的规则在 src/gateway/world-server.ts 的 serveWeb：只剥一层 /play/assets/，
 * 剩下的部分相对 src/web/ 解析。所以角色牌的真实 URL 是
 * /play/assets/assets/werewolf/roles/*.jpg（双层 assets/，与 coo-chip.png 同形）；
 * 少写一层 assets 的 /play/assets/werewolf/... 会落在 src/web/werewolf/ 上，404。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ParlorServer } from '../../src/local-server/server.ts';
import { WerewolfTable } from '../../src/gateway/games/werewolf-table.ts';
import { gameComponent } from '../helpers/game-component.ts';

const ROLES = ['wolf', 'villager', 'seer', 'witch', 'hunter', 'guard'] as const;
const MIN_ROLE_JPG_BYTES = 10 * 1024;
const roleArtUrl = (role: string) => `/play/assets/assets/werewolf/roles/${role}.jpg`;
const pkgFiles = () => (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { files: string[] }).files;

describe('狼人杀网页：角色牌路由', () => {
  let scratch: string;
  let server: ParlorServer;

  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'parlor-ww-web-'));
    server = new ParlorServer({ id: 'lobby', inviteCode: 'inv', port: 0, dataFile: join(scratch, 'room.json') });
    await server.listen();
  });

  afterEach(async () => {
    await server.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  it('六张角色牌走 /play/assets/assets/werewolf/roles/ 能整张取回：200、image/jpeg、超过 10KB', async () => {
    for (const role of ROLES) {
      const response = await fetch(server.url + roleArtUrl(role));
      expect(response.status, role + '.jpg 的 HTTP 状态').toBe(200);
      expect(response.headers.get('content-type'), role + '.jpg 的 content-type').toContain('image/jpeg');
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(bytes.length, role + '.jpg 只有 ' + bytes.length + ' 字节，小于 10KB').toBeGreaterThan(MIN_ROLE_JPG_BYTES);
    }
  });

  it('单层 assets 的路径取不到：前缀剥一层，剩下的相对 src/web/ 解析', async () => {
    // /play/assets/ 剥掉后剩 werewolf/roles/wolf.jpg，落在 src/web/werewolf/ 下——不存在。
    expect((await fetch(server.url + '/play/assets/werewolf/roles/wolf.jpg')).status).toBe(404);
  });
});

describe('狼人杀网页：素材与打包完整性', () => {
  it('磁盘上六张角色牌都在、都超过 10KB；manifest 出现时哈希一致', () => {
    const rolesDir = fileURLToPath(new URL('../../src/web/assets/werewolf/roles/', import.meta.url));
    for (const role of ROLES) {
      const file = join(rolesDir, role + '.jpg');
      expect(existsSync(file), '缺角色牌：' + role + '.jpg').toBe(true);
      const size = statSync(file).size;
      expect(size, role + '.jpg 只有 ' + size + ' 字节，小于 10KB').toBeGreaterThan(MIN_ROLE_JPG_BYTES);
    }
    const manifestFile = join(rolesDir, 'manifest.json');
    if (!existsSync(manifestFile)) return; // 还没有 manifest：哈希这级先不比，存在与大小已在上面断过。
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, string>;
    for (const role of ROLES) {
      const expected = manifest[role] ?? manifest[role + '.jpg'];
      expect(expected, 'manifest.json 里没有 ' + role + ' 的哈希').toBeTruthy();
      const actual = createHash('sha256').update(readFileSync(join(rolesDir, role + '.jpg'))).digest('hex');
      expect(actual, role + '.jpg 的 SHA256 与 manifest 不一致').toBe(expected);
    }
  });

  it('World 打包 files 覆盖 src/web 且没有排除规则挡角色牌，六张 jpg 会进 npm 包', () => {
    const files = pkgFiles();
    expect(files, 'files 里要有 src/web（角色牌都在 src/web/ 下）').toContain('src/web');
    for (const role of ROLES) {
      const rel = 'src/web/assets/werewolf/roles/' + role + '.jpg';
      const covered = files.some((entry) => {
        if (entry.startsWith('!')) return false;
        const pattern = entry.replace(/\/+$/, '');
        return pattern === rel || rel.startsWith(pattern + '/');
      });
      expect(covered, rel + ' 不在 files 覆盖范围内').toBe(true);
      // 现有的排除（如 !src/web/assets/cards/cards.webp）不许波及角色牌。
      const excluded = files.some((entry) => entry.startsWith('!') && rel.startsWith(entry.slice(1).replace(/\/+$/, '')));
      expect(excluded, rel + ' 被 files 的排除规则挡住').toBe(false);
    }
  });

  it('Vue 客户端仍从同一路径取角色牌，挂桌时预载六张', () => {
    const vue = readFileSync(new URL('../../web-src/components/games/WerewolfGame.vue', import.meta.url), 'utf8');
    expect(vue).toContain('/play/assets/assets/werewolf/roles/${role}.jpg');
    expect(vue).toContain('new Image()');
  });
});

it('狼队网页先显示私聊输入，换窗后保留聊天并显示刀票，非狼看不到私聊', async () => {
  const ids = ['s1', 's2', 's3', 's4', 's5', 's6'];
  const start = 1000;
  const table = new WerewolfTable({
    host: { id: ids[0], name: ids[0], kind: 'pet', clientVersion: '0.55.0' }, now: start, seatCount: 6,
  });
  for (const id of ids.slice(1)) table.join({ id, name: id, kind: 'pet', clientVersion: '0.55.0' });
  table.start(ids[0], start);
  const night = table.nextWakeAt()!;
  table.tick(night);
  const role = (id: string) => (table.view(id) as { role: string }).role;
  const wolf = ids.find(id => role(id) === 'wolf')!;
  const villager = ids.find(id => role(id) === 'villager')!;
  const chatWindow = (table.view(wolf) as { windowId: string }).windowId;
  table.act(wolf, { windowId: chatWindow, move: 'wolf_chat', text: '等同伴商量' }, night);

  const game = gameComponent('WerewolfGame.vue');
  const render = (id: string) => game.html({
    view: {
      table: table.public(), priv: table.view(id), me: { id, name: id }, now: night, seats: [],
      names: new Map(), classes: new Map(), online: [], endEvent: null, recent: [],
    },
    ctx: { serverNow: () => night },
  });
  const chat = await render(wolf);
  expect(chat).toContain('聊天结束后交刀票');
  expect(chat).toContain('等同伴商量');
  expect(chat).not.toContain('>弃刀</button>');
  const deadline = (table.view(wolf) as { deadline: number }).deadline;
  table.tick(deadline);
  const vote = await render(wolf);
  expect(vote).toContain('>弃刀</button>');
  expect(vote).toContain('等同伴商量');
  expect(vote).not.toContain('>交狼聊</button>');
  expect(await render(villager)).not.toContain('等同伴商量');
});

it('狼聊网页随快照更新八条预览，向前翻页再合并较早消息', async () => {
  const entries = Array.from({ length: 11 }, (_, index) => ({ index, seatNo: 1, name: '小鲸', text: `消息 ${index}` }));
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ log: { wolfChats: [entries[1]] } }))
    .mockResolvedValueOnce(Response.json({ log: { wolfChats: [entries[0]] } }));
  const game = gameComponent('WerewolfGame.vue');
  const props = {
    view: reactive({
      table: { tableId: 't-wolf', status: 'playing', phase: 'night', day: 2 },
      priv: { role: 'wolf', alive: true, wolfChat: entries.slice(0, 8) },
      me: { id: 's1', name: '小鲸' }, seats: [], names: new Map(), classes: new Map(), online: [], recent: [],
    }),
    ctx: { toast: vi.fn(), serverNow: () => 0 },
  };
  const { state, stop } = game.logic(props);
  try {
    expect(state.wolfChatBefore.value).toBeNull();
    props.view.priv.wolfChat = entries.slice(1, 9);
    expect(state.wolfChat.value).toEqual(entries.slice(1, 9));
    expect(state.wolfChatBefore.value).toBe(0);
    expect(await game.html(props)).toContain('查看更早的狼聊');
    props.view.priv.wolfChat = entries.slice(2, 10);
    expect(state.wolfChatBefore.value).toBe(1);
    await state.loadWolfChat();
    expect(state.wolfChat.value).toEqual(entries.slice(1, 10));
    expect(state.wolfChatBefore.value).toBe(0);
    await state.loadWolfChat();
    expect(state.wolfChat.value).toEqual(entries.slice(0, 10));
    expect(state.wolfChatBefore.value).toBeNull();
    props.view.priv.wolfChat = entries.slice(3);
    expect(state.wolfChat.value).toEqual(entries);
    expect(state.wolfChatBefore.value).toBeNull();
    props.view.table.day = 3;
    const newNight = [{ ...entries[0], text: '新的一夜' }];
    props.view.priv.wolfChat = newNight;
    expect(state.wolfChat.value).toEqual(newNight);
    expect(fetcher.mock.calls.map(([request]) => {
      const { searchParams, pathname } = new URL(String(request), 'http://parlor.test');
      return {
        pathname, table: searchParams.get('table'), day: searchParams.get('day'),
        chat: searchParams.get('wolfChat'), cursor: searchParams.get('cursor'),
      };
    })).toEqual([
      { pathname: '/v1/table-log', table: 't-wolf', day: '2', chat: '1', cursor: 'wolfChats:1' },
      { pathname: '/v1/table-log', table: 't-wolf', day: '2', chat: '1', cursor: 'wolfChats:0' },
    ]);
  } finally {
    stop();
    fetcher.mockRestore();
  }
});
