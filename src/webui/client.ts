import type { WebUiClientBundle, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { HistoryMessage, HistoryQuery } from '../local-history.ts';
import { mountAccount } from './account.ts';
import { mountStoryArchive } from '../web/story-archive.js';
import { messagePortrait } from './portraits.ts';
import './history.css';

interface HistoryPage { messages: HistoryMessage[]; next: HistoryQuery['before'] | null }
interface HistoryInfo {
  name?: string; count: number; first: number | null; last: number | null;
  roomNames?: Record<string, string>; pendingImages?: number;
  rooms: string[]; syncing: boolean; privateHidden: boolean; error?: string;
}
const zone = 8 * 3600_000;
const time = (ts: number) => new Date(ts + zone).toISOString().slice(0, 19).replace('T', ' ');

async function mountHistory(ctx: WebUiPanelContext): Promise<void> {
  const doc = ctx.root.ownerDocument;
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    node.textContent = text;
    return node;
  }
  const panel = el('section'); panel.className = 'parlor-history-panel';
  const sidebar = ctx.root.querySelector?.<HTMLElement>('[data-rooms]');
  const standalone = !!sidebar;
  const main = ctx.root.querySelector?.<HTMLElement>('[data-reader]') ?? ctx.root;
  const controls: (HTMLInputElement | HTMLButtonElement | HTMLSelectElement)[] = [];
  function button(text: string, action: () => void) {
    const node = el('button', text); node.type = 'button';
    node.addEventListener('click', action, { signal: ctx.signal });
    controls.push(node);
    return node;
  }
  function group(name: string) { const node = el('div'); node.className = 'ph-' + name; return node; }
  let view: 'conversation' | 'all' | 'stories' = 'conversation';
  const tabs = group('tabs');
  const content = group('content');
  const form = el('form');
  const advanced = el('details');
  const extra = group('extra');
  advanced.append(el('summary', '筛选'), extra);
  const search = el('input'); search.type = 'search'; search.placeholder = '搜人名或消息';
  search.maxLength = 200; search.name = 'search'; search.setAttribute('aria-label', search.placeholder);
  const roomSearch = el('input'); roomSearch.type = 'search'; roomSearch.placeholder = '搜索厅名或厅号';
  roomSearch.setAttribute('aria-label', roomSearch.placeholder);
  const from = el('input'); from.type = 'datetime-local'; from.required = true; from.name = 'from';
  const until = el('input'); until.type = 'datetime-local'; until.required = true; until.name = 'until';
  const room = el('select'); room.name = 'room';
  room.setAttribute('aria-label', '选择客厅');
  const allRooms = el('option', '全部客厅'); allRooms.value = ''; room.append(allRooms);
  const direction = el('select'); direction.name = 'direction';
  for (const [value, text] of [['', '全部'], ['received', '孩子收到'], ['sent', '孩子发出']]) {
    const option = el('option', text); option.value = value; direction.append(option);
  }
  const presence = el('select'); presence.name = 'presence';
  for (const [value, text] of [['', '显示全部'], ['hide', '隐藏 Coo／家长进出']]) {
    const option = el('option', text); option.value = value; presence.append(option);
  }
  for (const [text, input] of [
    ['开始（北京时间）', from], ['结束（不含此时刻）', until], ['收发', direction], ['进出提示', presence],
  ] as const) {
    const label = el('label', text); label.append(input); extra.append(label);
  }
  const submit = el('button', '查询'); submit.type = 'submit';
  const download = el('button', '导出当前范围'); download.type = 'button';
  const dates = el('select'); dates.setAttribute('aria-label', '时间范围');
  for (const [value, label] of [['today','今天'],['previous','昨天'],['week','近 7 天'],['custom','自定义']]) {
    const option = el('option', label); option.value = value; dates.append(option);
  }
  const range = group('range'); range.append(room, dates);
  const actions = group('actions'); actions.append(search, submit, advanced, download);
  if (!standalone) extra.append(roomSearch);
  const apply = el('button','应用筛选'); apply.type = 'submit'; extra.append(apply);
  form.append(range, actions);
  const info = el('p'); info.className = 'parlor-history-info';
  const status = el('p'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const messages = el('section'); messages.setAttribute('aria-label', '消息记录');
  const more = el('button', '更早的消息'); more.type = 'button'; more.hidden = true;
  const stories = el('section');
  stories.setAttribute('aria-label', '说书记录');
  const title = el('h1', '全部客厅');
  const heading = group('heading');
  const about = el('details'); about.className = 'ph-about';
  about.append(el('summary', '档案说明'), info,
    el('p', '收发对话包括孩子发出、宿主确认写入主会话和查看工具调取的消息。送达不代表逐条读懂。旧档案缺少回执，请在全部档案查看。'),
    el('p', '本机保存消息和已下载的说书插图，不随服务器 7 天回放清理。局中或离线时私密牌桌通知暂不展示。'));
  const compact = button('列表', () => {
    const list = compact.textContent === '列表';
    messages.className = list ? 'ph-list' : '';
    compact.textContent = list ? '时间线' : '列表';
  });
  const meta = group('meta');
  if (standalone) meta.append(compact);
  meta.append(about);
  const modes = (['conversation','all','stories'] as const).map((key, index) => {
    const tab = button(['收发对话','全部档案','说书记录'][index], () => {
      view = key; updateMode();
      if (key !== 'stories') void load();
    });
    tabs.append(tab);
    return tab;
  });
  function updateMode() {
    modes.forEach((tab,i) => tab.setAttribute('aria-pressed', String(i === ['conversation','all','stories'].indexOf(view))));
    content.hidden = view === 'stories'; stories.hidden = !content.hidden; compact.hidden = content.hidden;
    title.textContent = content.hidden ? '说书记录' : roomName(room.value);
    if (content.hidden && storyList) storyList.open = true;
  }
  const storyNote = el('p');
  const storyRoot = el('div');
  stories.append(storyNote, storyRoot);
  if (standalone) panel.append(title);
  heading.append(tabs, meta);
  const summary = group('summary');
  const period = el('strong');
  summary.append(period, status);
  content.append(form, summary, messages, more);
  panel.append(heading, content, stories);
  main.append(panel);
  mountStoryArchive(storyRoot, {
    time,
    list: before => ctx.invoke('stories', [before ? { before } : {}]),
    detail: id => ctx.invoke('stories', [{ id }]),
    image: (id, imageId) => ctx.invoke<string>('stories', [{ id, imageId }]),
    active: () => !ctx.signal.aborted,
  });
  const storyList = storyRoot.querySelector?.('details');
  controls.push(from, until, room, direction, presence, submit, download, more, search, dates, apply, roomSearch);
  const objectUrls = new Set<string>();
  ctx.own({ dispose() { for (const url of objectUrls) URL.revokeObjectURL(url); objectUrls.clear(); } });
  let active: HistoryQuery | null = null;
  let next: HistoryPage['next'] = null;
  let busy = false;
  let shown = 0;
  let rooms: string[] = [];
  let names = new Map<string, string>();
  const roomName = (id: string) => !id ? '全部客厅' : id === 'hall' ? '大厅' : names.get(id) || id;
  const roomList = group('rooms');
  sidebar?.append(roomSearch, roomList);
  function renderRooms() {
    const current = room.value;
    const needle = roomSearch.value.trim().toLowerCase();
    room.replaceChildren(); room.append(allRooms);
    roomList.replaceChildren();
    for (const id of ['', ...rooms]) {
      const label = roomName(id);
      const match = !id || (label + ' ' + id).toLowerCase().includes(needle);
      if (id && (match || id === current)) {
        const option = el('option', label === id ? id : label + ' · ' + id); option.value = id; room.append(option);
      }
      if (!match || (!sidebar && !needle)) continue;
      const entry = el('button', label); entry.type = 'button'; entry.title = id;
      if (id && label !== id) entry.append(el('small',id));
      entry.setAttribute('aria-pressed',String(current === id));
      entry.onclick = () => {
        if (busy || !alive()) return;
        room.value = id; advanced.open = false;
        if (view === 'stories') view = 'conversation';
        updateMode(); void load();
      };
      roomList.append(entry);
    }
    room.value = current;
  }
  if (!sidebar) extra.append(roomList);
  roomSearch.addEventListener('input', renderRooms, { signal: ctx.signal });
  const alive = () => !ctx.signal.aborted;
  function lock(value: boolean) { busy = value; for (const control of controls) control.disabled = value; }
  function note(message: string, error = false) {
    status.textContent = message; status.className = error ? 'parlor-history-error' : '';
  }
  function filters(): HistoryQuery {
    const start = Date.parse(from.value + '+08:00');
    const end = Date.parse(until.value + '+08:00');
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      throw new Error('请选择有效的起止时间，结束时间须晚于开始时间。');
    }
    return { from: start, until: end,
      ...(view === 'conversation' ? { conversation: true } : {}),
      ...(search.value?.trim() ? { search: search.value.trim() } : {}), ...(room.value ? { room: room.value } : {}),
      ...(direction.value ? { direction: direction.value as HistoryQuery['direction'] } : {}),
      ...(presence.value === 'hide' ? { hidePresence: true } : {}) };
  }
  let lastDay = '';
  function append(items: HistoryMessage[]) {
    for (const item of items) {
      const row = el('article');
      const header = el('header');
      const sent = item.direction === 'sent';
      const state = sent ? '发出' : item.delivery === 'direct' ? '已送达'
        : item.delivery === 'digest' ? '随摘要送达' : item.delivery === 'lookup' ? '工具调取' : '无回执';
      const presenceEvent = ['parlor.joined', 'parlor.left'].includes(item.type);
      row.className = presenceEvent ? 'ph-event' : sent ? 'ph-sent' : '';
      const avatar = el('span');
      avatar.setAttribute('aria-hidden', 'true');
      avatar.setAttribute('style', 'background-image:' + messagePortrait(item.sender, sent));
      avatar.className = 'ph-avatar';
      const stamp = time(item.ts);
      const when = el('time', stamp.slice(11,16));
      when.title = stamp;
      const where = el('span', roomName(item.room)); where.title = item.room;
      const badge = el('small', state);
      header.append(when, avatar, el('b', item.sender), where, badge);
      if (item.type === 'parlor.whisper') {
        const whisper = el('small', sent ? '私聊 → ' + item.recipient : '私聊');
        whisper.className = 'ph-private'; header.append(whisper);
      }
      const details = el('details');
      details.append(el('summary', '详情'),
        el('p', `${stamp} · ${item.sender} → ${item.recipient} · ${item.room} · ${item.type}`));
      row.append(header, el('p', item.text), details);
      if (!lastDay) period.textContent = stamp.slice(0, 10) + ' · 北京时间';
      if (lastDay !== stamp.slice(0,10)) {
        lastDay = stamp.slice(0,10);
        row.setAttribute('data-date', lastDay);
      }
      messages.append(row);
    }
  }
  async function refreshInfo() {
    try {
      const history = await ctx.invoke<HistoryInfo>('info');
      if (!alive()) return;
      info.textContent = `${history.name || '孩子'} · 档案总计 ${history.count} 条${history.first !== null ? ` · ${time(history.first)} 至 ${time(history.last!)}` : ''}${history.syncing ? ' · 正在补收历史' : ''}${history.privateHidden ? ' · 私密牌桌记录已隐藏' : ''}`;
      rooms = history.rooms;
      names = new Map(Object.entries(history.roomNames ?? {}));
      renderRooms();
      title.textContent = roomName(room.value);
      storyNote.textContent = history.pendingImages ? `还有 ${history.pendingImages} 张插图未保存，联网后自动重试。已过期的图片可能无法补回。`
        : '已保存的插图可离线查看，点击插图按钮加载。';
      if (history.error) note(history.error, true);
    } catch (error) {
      if (alive()) info.textContent = `档案总览暂不可用（${(error as Error).message || error}）`;
    }
  }
  async function load(older = false) {
    if (busy || !alive()) return;
    lock(true);
    try {
      const query = older && active ? active : filters();
      const page = await ctx.invoke<HistoryPage>('query', [{ ...query, ...(older && next ? { before: next } : {}) }]);
      if (!alive()) return;
      if (!older) {
        messages.replaceChildren(); shown = 0; lastDay = ''; active = query;
        period.textContent = time(query.from!).slice(0,10) + ' · 北京时间';
        advanced.open = false;
      }
      note(shown + page.messages.length ? `本次筛选已显示 ${shown + page.messages.length} 条 · 从新到旧`
        : query.conversation ? '暂无匹配的对话，旧消息请切换至全部档案。' : '暂无匹配的消息。');
      if (!older) await refreshInfo();
      if (!alive()) return;
      append(page.messages); shown += page.messages.length; next = page.next; more.hidden = !next;
    } catch (error) {
      if (!alive()) return;
      if (!older) {
        messages.replaceChildren(); active = null; next = null; more.hidden = true;
        period.textContent = '';
      }
      note(String((error as Error).message || error), true);
    } finally { if (alive()) lock(false); }
  }
  async function exportRange() {
    if (busy || !alive()) return;
    lock(true);
    try {
      const query = filters();
      const chunks: string[] = [];
      let cursor: HistoryPage['next'] = null;
      let count = 0;
      do {
        const page: HistoryPage = await ctx.invoke('query', [{ ...query, limit: 200, ...(cursor ? { before: cursor } : {}) }]);
        if (!alive()) return;
        chunks.push(...page.messages.map(item => JSON.stringify(item) + '\n'));
        count += page.messages.length; cursor = page.next; note(`正在导出 ${count} 条…`);
      } while (cursor);
      const url = URL.createObjectURL(new Blob(chunks, { type: 'application/x-ndjson;charset=utf-8' }));
      objectUrls.add(url);
      const link = el('a'); link.href = url; link.download = `parlor-history-${from.value.slice(0, 10)}.jsonl`;
      panel.append(link); link.click(); link.remove();
      ctx.timeout(() => { URL.revokeObjectURL(url); objectUrls.delete(url); }, 30_000);
      note(`已导出 ${count} 条消息。`);
    } catch (error) { if (alive()) note(String((error as Error).message || error), true); }
    finally { if (alive()) lock(false); }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void load(); }, { signal: ctx.signal });
  more.addEventListener('click', () => { void load(true); }, { signal: ctx.signal });
  download.addEventListener('click', () => { void exportRange(); }, { signal: ctx.signal });
  function setDates() {
    const midnight = Date.parse(time(Date.now()).slice(0, 10) + 'T00:00:00+08:00');
    const offset = dates.value === 'week' ? 6 : dates.value === 'previous' ? 1 : 0;
    from.value = time(midnight - offset * 86400_000).slice(0,10) + 'T00:00';
    until.value = time(midnight + (dates.value === 'previous' ? 0 : 86400_000)).slice(0,10) + 'T00:00';
  }
  dates.addEventListener('change', () => {
    if (dates.value === 'custom') { advanced.open = true; from.focus(); return; }
    setDates(); void load();
  }, { signal: ctx.signal });
  for (const input of [from,until]) input.addEventListener('input', () => { dates.value = 'custom'; }, { signal: ctx.signal });
  room.addEventListener('change', () => { void load(); }, { signal: ctx.signal });
  setDates(); updateMode();
  await load();
}

export default { panels: { history: { mount: mountHistory }, account: { mount: mountAccount } } } satisfies WebUiClientBundle;
