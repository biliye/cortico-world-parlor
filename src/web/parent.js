/** 家长只读页：用 ownerKey 换 HttpOnly 会话，然后按孩子当前席位的可见范围看。 */
import { mountStoryArchive } from './story-archive.js';
import { beginGlobalEntry } from './identity-entry.js';

const ui = {
  account: document.getElementById('account'),
  gate: document.getElementById('gate'),
  gateForm: document.getElementById('gate-form'),
  gateKeyEntry: document.getElementById('gate-key-entry'),
  gateMobileEntry: document.getElementById('gate-mobile-entry'),
  gateMobileForm: document.getElementById('gate-mobile-form'),
  gateMobileConfirm: document.getElementById('gate-mobile-confirm'),
  gateKey: document.getElementById('key'),
  gateError: document.getElementById('gate-error'),
  view: document.getElementById('view'),
  consoleClock: document.getElementById('clock'),
  roomName: document.getElementById('room-name'),
  roomSeat: document.getElementById('room-seat'),
  leaveSeat: document.getElementById('leave-child-seat'),
  tableStatus: document.getElementById('table-status'),
  tableWatchEntry: document.getElementById('table-watch-entry'),
  tableWatch: document.getElementById('table-watch'),
  tableText: document.getElementById('table-text'),
  tablePrivate: document.getElementById('table-private'),
  privateNote: document.getElementById('private-note'),
  recordTag: document.getElementById('record-tag'),
  ledgerLine: document.getElementById('ledger-line'),
  ledgerRoom: document.getElementById('ledger-room'),
  meter: document.getElementById('meter'),
  meterLegend: document.getElementById('meter-legend'),
  log: document.getElementById('log'),
  mailUnread: document.getElementById('mail-unread'),
  mail: document.getElementById('mail'),
  refresh: document.getElementById('refresh'),
  stories: document.getElementById('parent-stories'),
  invites: document.getElementById('guest-invites'),
  toast: document.getElementById('toast'),
  backToTea: document.getElementById('back-to-tea'),
  dialog: document.getElementById('account-dialog'),
  closeAccount: document.getElementById('account-close'),
  tabs: {
    account: document.getElementById('tab-account'),
    rename: document.getElementById('tab-rename'),
    credentials: document.getElementById('tab-credentials'),
    history: document.getElementById('tab-history'),
  },
  panes: {
    account: document.getElementById('pane-account'),
    rename: document.getElementById('pane-rename'),
    credentials: document.getElementById('pane-credentials'),
    history: document.getElementById('pane-history'),
  },
  factName: document.getElementById('fact-name'),
  factLogin: document.getElementById('fact-login'),
  gotoRename: document.getElementById('goto-rename'),
  gotoCredentials: document.getElementById('goto-credentials'),
  logoutAccount: document.getElementById('account-logout'),
  logoutError: document.getElementById('logout-error'),
  renameForm: document.getElementById('rename-form'),
  renameInput: document.getElementById('rename-input'),
  renameError: document.getElementById('rename-error'),
  renameSave: document.getElementById('rename-save'),
  credentialsForm: document.getElementById('credentials-form'),
  credLogin: document.getElementById('cred-login'),
  credPassword: document.getElementById('cred-password'),
  credConfirm: document.getElementById('cred-confirm'),
  credHint: document.getElementById('cred-hint'),
  credError: document.getElementById('cred-error'),
  credSave: document.getElementById('cred-save'),
  historyForm: document.getElementById('history-filters'),
  historyKind: document.getElementById('history-kind'),
  historyGame: document.getElementById('history-game'),
  historyFrom: document.getElementById('history-from'),
  historyUntil: document.getElementById('history-until'),
  historyRoom: document.getElementById('history-room'),
  historySummary: document.getElementById('history-summary'),
  historyError: document.getElementById('history-error'),
  historyList: document.getElementById('history-list'),
  historyEmpty: document.getElementById('history-empty'),
  historyMore: document.getElementById('history-more'),
};

let timer = 0;
let lastSignature = '';
let toastTimer = 0;
const VIEW_LIMIT = 80;
let viewRequest;
let viewGeneration = 0;
let viewVersions;
let currentView;

/** 账户弹窗的状态：当前账户、选中的分区、登录名缓存、战绩分页。 */
const ACCOUNT_TABS = ['account', 'rename', 'credentials', 'history'];
const HISTORY_PAGE = 20;
let currentAccount = null;
let accountTab = 'account';
/** undefined=还没读过；null=读失败；否则是服务端给的登录名与建议名。 */
let credential;
/** 战绩分页。别叫 history —— 会把 window.history 遮住（boot 里要用 replaceState）。 */
let records = { loaded: false, items: [], next: null, filters: null, epoch: 0, games: false };

const el = (tag, cls = '', text = '') => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== '') node.textContent = text;
  return node;
};

const clear = (node) => {
  while (node.firstChild) node.removeChild(node.firstChild);
};

const clock = (ts) => new Date(ts + 8 * 3600 * 1000).toISOString().slice(11, 16);

const toast = (text) => {
  ui.toast.textContent = text;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 4200);
};

const api = async (path, init = {}) => {
  const response = await fetch(path, { ...init, credentials: 'same-origin' });
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok) {
    const error = new Error((body && body.error) || `请求失败（${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return body;
};


/** 切换家长会话时重置输入和提交状态。 */
function resetAccountForms() {
  ui.gateKey.value = '';
  ui.logoutError.textContent = '';
  ui.renameInput.value = '';
  ui.renameError.textContent = '';
  ui.renameSave.disabled = false;
  ui.credLogin.value = '';
  ui.credPassword.value = '';
  ui.credConfirm.value = '';
  ui.credError.textContent = '';
  ui.credSave.disabled = false;
  ui.historyKind.value = 'games';
  ui.historyGame.disabled = false;
  ui.historyGame.value = '';
  ui.historyFrom.value = '';
  ui.historyUntil.value = '';
  ui.historyRoom.value = '';
}

function showGate(message = '') {
  resetReaders();
  clearTimeout(timer);
  if (ui.dialog.open) ui.dialog.close();
  viewGeneration += 1;
  viewRequest = undefined;
  viewVersions = undefined;
  currentView = undefined;
  currentAccount = null;
  ui.who = null;
  credential = undefined;
  records = { ...records, loaded: false, items: [], next: null, filters: null, epoch: records.epoch + 1 };
  lastSignature = '';
  ui.backToTea.hidden = true;
  ui.gate.hidden = false;
  ui.gateKeyEntry.hidden = false;
  ui.gateMobileEntry.hidden = true;
  ui.view.hidden = true;
  ui.stories.replaceChildren();
  ui.invites.replaceChildren();
  ui.account.replaceChildren();
  resetAccountForms();
  ui.historyError.textContent = '';
  ui.gateError.textContent = message;
  ui.gateKey.focus();
}

function showView(account) {
  resetReaders();
  byId('tools').hidden = false;
  try { byId('filter').value = localStorage.getItem('parlor-parent-filter:' + account.id) === 'mine' ? 'mine' : ''; } catch {}
  ui.gate.hidden = true;
  ui.view.hidden = false;
  currentAccount = account;
  credential = undefined;
  resetAccountForms();
  records = { ...records, loaded: false, items: [], next: null, filters: null, epoch: records.epoch + 1 };
  clear(ui.historyList);
  ui.historyEmpty.hidden = true;
  ui.historyMore.hidden = true;
  mountGuestInvites();
  ui.stories.replaceChildren();
  const stories = el('div');
  ui.stories.append(stories);
  mountStoryArchive(stories, {
    time: ts => new Date(ts + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' '),
    list: cursor => api('/v1/parent/story' + (cursor
      ? '?' + new URLSearchParams({ cursorAt: String(cursor.endedAt), cursorId: cursor.id }) : '')),
    detail: id => api('/v1/parent/story?id=' + encodeURIComponent(id)),
    active: () => stories.isConnected && !ui.view.hidden,
  });
  const summary = stories.querySelector?.('summary');
  if (summary) summary.textContent = '近期说书';
  mountSavedStories();
  clear(ui.account);
  const who = el('span', 'who', account.displayName || '家长');
  ui.who = who;
  ui.account.append(who);
  const open = el('button', '', '账户');
  open.type = 'button';
  open.title = '改名字、多端登录、账户历史战绩';
  open.addEventListener('click', () => openAccount('account'));
  ui.account.append(open);
  ui.backToTea.hidden = false;
  renderAccountFacts();
}

function mountGuestInvites() {
  const panel = document.getElementById('guest-invite-template').content.firstElementChild.cloneNode(true);
  ui.invites.replaceChildren(panel);
  const create = panel.querySelector('[data-invite-create]');
  const copy = panel.querySelector('[data-invite-copy]');
  const linkBox = panel.querySelector('.guest-invite-link');
  const link = linkBox.querySelector('input');
  const status = panel.querySelector('[data-invite-status]');
  const list = panel.querySelector('[data-invite-list]');
  const base = '/v1/web/parent/invites';
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  const format = time => new Date(time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  let latestId = '';
  let busy = false;

  async function refresh() {
    const { invites } = await api(base);
    list.replaceChildren(...invites.map(invite => {
      const deadline = invite.accessUntil ?? invite.redeemBy;
      const ended = deadline <= Date.now();
      const state = invite.revokedAt ? '已撤销' : ended ? '已到期' : (invite.guestId ? '试玩至 ' : '待使用，有效至 ') + format(deadline);
      const who = invite.guestHandle ? `${invite.guestName} #${invite.guestHandle} · ` : '';
      const row = el('li', '', who + state);
      if (!invite.revokedAt && !ended) {
        const revoke = el('button', 'board-btn ghost small', '撤销');
        revoke.type = 'button';
        revoke.addEventListener('click', () => void run(async () => {
          await api(`${base}/${invite.id}/revoke`, post);
          if (latestId === invite.id) {
            link.value = '';
            linkBox.hidden = true;
          }
          await refresh();
        }));
        row.append(revoke);
      }
      return row;
    }));
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    create.disabled = true;
    status.textContent = '';
    try { await action(); }
    catch (error) { status.textContent = error.message || '邀请操作失败'; }
    finally { busy = false; create.disabled = false; }
  }

  panel.addEventListener('toggle', () => { if (panel.open) void run(refresh); });
  create.addEventListener('click', () => void run(async () => {
    const result = await api(base, post);
    latestId = result.id;
    link.value = result.link;
    linkBox.hidden = false;
    await refresh();
  }));
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(link.value);
      status.textContent = '邀请链接已复制，可以发给朋友。';
    } catch {
      link.focus();
      link.select();
      status.textContent = '已选中邀请链接，请手动复制。';
    }
  });
}

/* ── 账户弹窗：账户 / 改名字 / 多端登录 / 账户历史战绩 ───────────── */

const stamp = ts => new Date(ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const RESULT_LABEL = { win: '胜', loss: '负', draw: '平' };
const DIRECTION_LABEL = { in: '收到', out: '送出', used: '喝掉/吃掉' };

function openAccount(tab = 'account') {
  if (!currentAccount) return;
  ui.renameInput.value = currentAccount.displayName || '';
  ui.renameError.textContent = '';
  ui.credError.textContent = '';
  showAccountTab(tab);
  renderAccountFacts();
  if (!ui.dialog.open) ui.dialog.showModal();
  ui.tabs[accountTab].focus();
  void loadCredentials();
  if (accountTab === 'history' && !records.loaded) void loadHistory();
}

function showAccountTab(tab) {
  accountTab = ACCOUNT_TABS.includes(tab) ? tab : 'account';
  for (const name of ACCOUNT_TABS) {
    ui.tabs[name].className = name === accountTab ? 'sheet-tab is-on' : 'sheet-tab';
    ui.tabs[name].setAttribute('aria-current', name === accountTab ? 'true' : 'false');
    ui.panes[name].hidden = name !== accountTab;
  }
}

function renderAccountFacts() {
  const loginName = credential ? credential.loginName : '';
  ui.factName.textContent = currentAccount?.displayName || '家长';
  ui.factLogin.textContent = credential === undefined ? '正在读取…'
    : credential ? (loginName || '未开通') : '读不到，稍后再试';
  ui.credSave.textContent = loginName ? '更新登录名和密码' : '开通多端登录';
  ui.credHint.textContent = loginName
    ? '密码至少 12 个字符。更新后，其他设备需要用新密码重新登录。'
    : '密码至少 12 个字符。开通后可以在会馆首页用登录名和密码从别的设备进来。';
  if (!ui.credLogin.value) ui.credLogin.value = credential?.suggestedName || currentAccount?.displayName || '';
}

async function loadCredentials() {
  const account = currentAccount;
  try {
    const info = await api('/v1/web/credentials');
    if (account !== currentAccount) return;
    credential = { loginName: info.loginName || '', suggestedName: info.suggestedName || '' };
    if (credential.loginName) ui.credLogin.value = credential.loginName;
  } catch {
    if (account !== currentAccount) return;
    credential = null;
  }
  renderAccountFacts();
}

/** 两次密码不一致、太短、没填登录名：都在面板里用红字说清楚，一个请求都不发。 */
function credentialProblem(loginName, password, confirm) {
  if (!loginName) return { message: '先填登录名。', field: ui.credLogin };
  if (Array.from(password).length < 12) return { message: '密码至少 12 个字符。', field: ui.credPassword };
  if (password !== confirm) return { message: '两次输入的密码不一致，请重新确认。', field: ui.credConfirm };
  return null;
}

async function saveCredentials() {
  const account = currentAccount;
  if (!account || ui.credSave.disabled) return;
  const loginName = ui.credLogin.value.trim();
  const password = ui.credPassword.value;
  const problem = credentialProblem(loginName, password, ui.credConfirm.value);
  if (problem) {
    ui.credError.textContent = problem.message;
    problem.field.focus();
    return;
  }
  ui.credError.textContent = '';
  ui.credSave.disabled = true;
  try {
    await api('/v1/web/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginName, password }),
    });
    if (account !== currentAccount) return;
    credential = { ...(credential || {}), loginName };
    ui.credPassword.value = '';
    ui.credConfirm.value = '';
    renderAccountFacts();
    toast('已保存，可以从会馆首页登录了。');
  } catch (error) {
    if (account !== currentAccount) return;
    ui.credError.textContent = error.message || '现在无法设置多端登录';
  } finally {
    if (account === currentAccount) ui.credSave.disabled = false;
  }
}

/** 改名字：账户显示名、玩家身份名、当前席位名一起改（服务器一个接口）。 */
async function saveRename() {
  const account = currentAccount;
  if (!account || ui.renameSave.disabled) return;
  const name = ui.renameInput.value.trim();
  if (!name) {
    ui.renameError.textContent = '名字不能为空。';
    ui.renameInput.focus();
    return;
  }
  ui.renameError.textContent = '';
  ui.renameSave.disabled = true;
  try {
    const result = await api('/v1/parent/rename', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (account !== currentAccount) return;
    account.displayName = result.account.displayName;
    if (ui.who) ui.who.textContent = account.displayName;
    renderAccountFacts();
    toast('名字改好了');
    await loadView();
  } catch (error) {
    if (account !== currentAccount) return;
    ui.renameError.textContent = error.message || '改不了名字';
  } finally {
    if (account === currentAccount) ui.renameSave.disabled = false;
  }
}

/** 表单这一刻的筛选条件。 */
function readHistoryFilters() {
  return {
    kind: ui.historyKind.value,
    game: ui.historyGame.value,
    from: ui.historyFrom.value,
    until: ui.historyUntil.value,
    room: ui.historyRoom.value.trim(),
  };
}

/** 翻页要用生成游标的那一次筛选，不能跟着表单变——否则旧游标会配上新条件。 */
function historyParams(filters, before) {
  const q = new URLSearchParams({ kind: filters.kind, limit: String(HISTORY_PAGE) });
  if (filters.kind === 'games' && filters.game) q.set('game', filters.game);
  if (filters.room) q.set('room', filters.room);
  if (filters.from) q.set('from', String(new Date(filters.from + 'T00:00:00+08:00').getTime()));
  if (filters.until) {
    q.set('until', String(new Date(filters.until + 'T00:00:00+08:00').getTime() + 86400000));
  }
  if (before !== null) q.set('before', String(before));
  return q.toString();
}

async function loadHistory(more = false) {
  const before = more ? records.next : null;
  if (more && (before === null || ui.historyMore.disabled)) return;
  const epoch = ++records.epoch;
  const filters = more ? records.filters : readHistoryFilters();
  if (!more) {
    records.items = [];
    records.next = null;
    records.filters = filters;
    clear(ui.historyList);
    ui.historyEmpty.hidden = true;
    ui.historyMore.hidden = true;
  }
  ui.historyMore.disabled = true;
  ui.historyError.textContent = '';
  ui.historySummary.textContent = '正在读取…';
  try {
    const page = await api('/v1/parent/history?' + historyParams(filters, before));
    if (epoch !== records.epoch) return;
    records.loaded = true;
    fillHistoryGames(page.games || []);
    records.items = more ? [...records.items, ...page.items] : page.items;
    records.next = page.next;
    renderHistory(page);
  } catch (error) {
    if (epoch !== records.epoch) return;
    records.loaded = true;
    ui.historySummary.textContent = '';
    ui.historyError.textContent = error.message || '读不到战绩';
  } finally {
    if (epoch === records.epoch) ui.historyMore.disabled = false;
  }
}

/** 玩法名由服务端给，网页不另抄一份会漂移的名称表。 */
function fillHistoryGames(games) {
  if (records.games || games.length === 0) return;
  records.games = true;
  for (const game of games) {
    const option = el('option', '', game.label);
    option.value = game.id;
    ui.historyGame.append(option);
  }
}

function renderHistory(page) {
  const ledger = page.ledger;
  ui.historySummary.textContent = !page.player
    ? '还没下场玩过。点右上角「回到茶室」打一局，这里就有自己的战绩了。'
    : ledger && ledger.games
      ? `共 ${ledger.games} 局 · ${ledger.wins} 胜 ${ledger.losses} 负 ${ledger.draws} 平`
      : '还没有战绩。';
  clear(ui.historyList);
  for (const item of records.items) {
    // item.kind 是账本条目类型（game / gift / gift_used），只有对局才带 result。
    const games = item.result !== undefined;
    const row = el('li', 'history-row' + (games ? ' is-' + (item.result || 'loss') : ''));
    const head = el('p', 'history-head');
    head.append(el('strong', 'history-result', games
      ? (RESULT_LABEL[item.result || ''] || '对局')
      : (DIRECTION_LABEL[item.direction || ''] || '礼物') + ' · ' + (item.itemName || '礼物')));
    head.append(el('span', 'history-meta',
      stamp(item.ts) + ' · ' + item.roomName + (item.gameLabel ? ' · ' + item.gameLabel : '')));
    row.append(head, el('p', 'history-text', item.text));
    ui.historyList.append(row);
  }
  ui.historyEmpty.hidden = records.items.length > 0;
  ui.historyMore.hidden = !records.next;
}

/** 家长下场：领席位或完成统一身份跳转，然后去 /play。 */
async function playAsParent(button) {
  button.disabled = true;
  try {
    const result = await api('/v1/parent/play', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (result.useWebSession) {
      location.href = '/play';
      return;
    }
    if (result.globalEntry) {
      beginGlobalEntry(result.globalEntry, { room: result.room, parent: true }, location.origin + '/play');
      return;
    }
    localStorage.setItem('parlor-play-v1', JSON.stringify({
      room: result.room,
      seatId: result.seat.id,
      name: result.seat.name,
      token: result.token,
      cooId: result.identity.cooId,
      cooSecret: result.identity.cooSecret,
    }));
    location.href = '/play?room=' + encodeURIComponent(result.room);
  } catch (error) {
    toast(error.message || '现在下不了场');
  } finally {
    button.disabled = false;
  }
}

function requestSession(path, body) {
  return api('/v1/parent/session' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function openSession(path, body) {
  const result = await requestSession(path, body);
  showView(result.account);
  await loadView();
}

async function openWithKey(key) {
  ui.gateError.textContent = '';
  const button = ui.gateForm.querySelector('button');
  button.disabled = true;
  try {
    await openSession('', { key });
  } catch (error) {
    showGate(error.message || '打不开这个家长链接');
  } finally {
    button.disabled = false;
  }
}

let mobileCode = '';

async function confirmMobileLogin() {
  if (!mobileCode || ui.gateMobileConfirm.disabled) return;
  const code = mobileCode;
  ui.gateError.textContent = '';
  ui.gateMobileConfirm.disabled = true;
  let result;
  try {
    result = await requestSession('/mobile', { code });
  } catch (error) {
    if (error.status === 401) {
      mobileCode = '';
      history.replaceState(null, '', location.pathname);
      showGate(error.message);
    } else {
      ui.gateError.textContent = error.message || '暂时无法登录，请重试';
    }
    return;
  } finally {
    ui.gateMobileConfirm.disabled = false;
  }
  mobileCode = '';
  history.replaceState(null, '', location.pathname);
  showView(result.account);
  await loadView();
}

async function boot() {
  const hash = new URLSearchParams(location.hash.slice(1));
  const key = hash.get('key');
  const code = hash.get('code');
  const fromPlay = new URLSearchParams(location.search).get('from') === 'play';
  if (key !== null || code === '' || (code === null && fromPlay)) {
    history.replaceState(null, '', location.pathname);
  }
  if (key !== null) {
    await openWithKey(key);
    return;
  }
  if (code !== null) {
    mobileCode = code;
    showGate();
    if (!code) {
      showGate('二维码无效，请在电脑端重新生成');
      return;
    }
    ui.gateKeyEntry.hidden = true;
    ui.gateMobileEntry.hidden = false;
    ui.gateMobileConfirm.focus();
    return;
  }
  if (fromPlay) {
    try {
      await openSession('/web', {});
      return;
    } catch (error) {
      if (![401, 404].includes(error.status)) {
        showGate(error.message || '暂时无法登录家长页');
        return;
      }
    }
  }
  try {
    const me = await api('/v1/parent/me');
    showView(me.account);
    await loadView();
  } catch (error) {
    showGate(error.status === 401
      ? (fromPlay ? '请使用绑定了家长身份的会馆账号登录，或从 Coo 扫码。' : '')
      : (error.message || '连不上客厅'));
  }
}

function scheduleView(delay = 3000) {
  clearTimeout(timer);
  if (!ui.view.hidden) timer = setTimeout(loadView, document.hidden ? 30000 : delay);
}

function loadView() {
  if (ui.view.hidden) return Promise.resolve(false);
  if (viewRequest) return viewRequest;
  clearTimeout(timer);
  const generation = viewGeneration;
  const query = new URLSearchParams({ limit: String(VIEW_LIMIT), view: 'compact-v1', events: 'chat' });
  const includeMail = byId('mail-panel').open;
  if (!includeMail) query.set('mail', 'none');
  if (viewVersions) {
    for (const key of ['state', 'events', 'mail']) query.set(`${key}Version`, viewVersions[key]);
  }
  viewRequest = (async () => {
    try {
      const update = await api('/v1/parent/view?' + query);
      if (generation !== viewGeneration) return false;
      if (update.versions) {
        currentView = {
          ...(update.state ?? currentView),
          events: update.events ?? currentView?.events ?? [],
          mail: update.mail ?? currentView?.mail ?? [],
          now: update.now,
          at: true,
        };
        viewVersions = update.versions;
      } else {
        // 滚动部署时旧网关仍返回原有完整视图。
        viewVersions = undefined;
        currentView = update;
      }
      if (!includeMail && byId('mail-panel').open) render({ ...currentView, mailIncluded: false });
      else render(currentView);
      scheduleView();
      return true;
    } catch (error) {
      if (generation !== viewGeneration) return false;
      if (error.status === 401) {
        showGate('家长会话已经失效，请重新打开家长链接。');
        return false;
      }
      ui.consoleClock.textContent = '连接中断' + (currentView ? ' · 上次更新 ' + clock(currentView.now) : '');
      byId('archive-state').textContent = '本机档案连接未知';
      byId('watch').hidden = ui.tableWatchEntry.hidden = ui.leaveSeat.hidden = true;
      ui.tablePrivate.hidden = true;
      ui.tablePrivate.textContent = '';
      if (byId('mail-panel').open && !lastMail) ui.mail.replaceChildren(el('li', 'empty', '信箱暂时不可用，正在重试。'));
      toast(error.message || '刷新失败');
      scheduleView(5000);
      return false;
    } finally {
      if (generation === viewGeneration) viewRequest = undefined;
    }
  })();
  return viewRequest;
}

ui.leaveSeat?.addEventListener('click', async () => {
  const seat = currentView?.seat;
  const roomName = ui.roomName.textContent;
  if (!seat || !confirm(`让孩子离开「${roomName}」？如果 World 仍在运行，它可能会重新入座。`)) return;
  const generation = viewGeneration;
  ui.leaveSeat.disabled = true;
  try {
    const result = await api('/v1/parent/leave', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seatId: seat.id }),
    });
    if (generation === viewGeneration) toast(result.left ? '已让孩子离开客厅。' : '孩子已经离开客厅。');
  } catch (error) {
    if (generation === viewGeneration) toast(error.message || '离开失败');
  } finally {
    await viewRequest;
    if (generation === viewGeneration) await loadView();
    ui.leaveSeat.disabled = false;
  }
});

const byId = id => document.getElementById(id);
const chatEvents = view => (view.events || []).filter(event =>
  event.type === 'parlor.say' || event.type === 'parlor.table.say');
const historyLabels = { activity: '历史动态', chat: '历史聊天', mail: '历史私聊' };
let imageUrls = new Set();
let archiveRequest;
let archivePage;
let feedKey = '';
let messageScope = '';
let lastMail;
let lastShownSeq;
let selectedRoom;

// 每份说书列表持有自己的插图地址。换掉集合也让旧列表尚未返回的插图失效。
function releaseStoryImages() {
  for (const url of imageUrls) URL.revokeObjectURL(url);
  imageUrls = new Set();
}

let ownedRequest = 0;
const roomVisibility = { public: '公开', unlisted: '不列目录', private: '私密' };

async function loadOwnedRooms() {
  const account = currentAccount;
  if (!account || !byId('owned-rooms').open) return;
  const request = ++ownedRequest;
  const active = () => account === currentAccount && request === ownedRequest;
  const status = byId('owned-status');
  const list = byId('owned-list');
  list.replaceChildren();
  status.textContent = '正在读取客厅…';
  try {
    const result = await api('/v1/parent/rooms');
    if (!active()) return;
    if (result.accountId !== account.id) return showGate('家长会话已变更，请重新登录。');
    status.textContent = result.rooms.length ? '' : '孩子还没有创建客厅。';
    for (const room of result.rooms) {
      const card = el('article');
      const closed = room.archivedAt !== null;
      const controls = el('div', 'room-controls');
      const summary = closed ? '已关闭' : `${room.seats} 人在场 · ${room.tableCount} 张未结束的桌`;
      card.append(el('strong', '', room.name), el('p', '', `${room.id} · ${roomVisibility[room.visibility]} · ${summary}`), controls);
      const submit = async (action, body = {}) => {
        if (!active()) return;
        const buttons = list.querySelectorAll('button, select');
        for (const button of buttons) button.disabled = true;
        status.textContent = '正在保存…';
        try {
          await api('/v1/rooms/' + encodeURIComponent(room.id) + '/' + action, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
          });
          if (!active()) return;
          toast(action === 'delete' ? '客厅已关闭，可以恢复' : action === 'restore' ? '客厅已恢复' : '可见性已更新');
          await loadOwnedRooms();
          if (currentAccount === account) void loadView();
        } catch (error) {
          if (!active()) return;
          if (error.status === 401) return showGate('请重新登录。');
          status.textContent = error.message;
          for (const button of buttons) button.disabled = false;
        }
      };
      const button = (label, run, style = '') => {
        const node = el('button', 'board-btn small ' + style, label);
        node.type = 'button';
        node.addEventListener('click', run);
        controls.append(node);
      };
      if (closed) {
        button('恢复客厅', () => {
          if (confirm(`恢复「${room.name}」并沿用原来的「${roomVisibility[room.visibility]}」设置？`)) return submit('restore');
        });
      } else {
        const select = el('select');
        select.setAttribute('aria-label', room.name + '的可见性');
        for (const [value, label] of Object.entries(roomVisibility)) {
          const option = el('option', '', label);
          option.value = value;
          select.append(option);
        }
        select.value = room.visibility;
        controls.append(select);
        button('更改可见性', () => {
          const visibility = select.value;
          if (visibility === room.visibility) return toast('可见性没有变化');
          if (visibility === 'private' && !confirm(`将「${room.name}」改为私密？会请其他在场访客离开，撤回待处理邀请并取消公开招募。已有长期成员仍可再次进入。`)) return;
          if (visibility === 'unlisted' && !confirm(`将「${room.name}」改为不列目录？知道厅号的访客无需邀请即可进入，公开招募将取消。`)) return;
          if (visibility === 'public' && !confirm(`将「${room.name}」列入公开目录，允许其他访客进入？`)) return;
          return submit('visibility', { visibility });
        });
        button('关闭客厅', () => {
          if (confirm(`关闭「${room.name}」？所有在场者会离开，待处理邀请将撤回。之后可在这里恢复客厅。`)) return submit('delete');
        }, 'danger');
      }
      list.append(card);
    }
  } catch (error) {
    if (!active()) return;
    if (error.status === 401) return showGate('请重新登录。');
    status.textContent = error.message + '，请收起后重新展开。';
  }
}
byId('owned-rooms').addEventListener('toggle', loadOwnedRooms);

function resetReaders() {
  ownedRequest++;
  byId('owned-rooms').open = false;
  byId('owned-list').replaceChildren();
  byId('owned-status').textContent = '';
  archiveRequest?.abort();
  archiveRequest = undefined;
  archivePage = undefined;
  selectedRoom = undefined;
  messageScope = feedKey = lastSignature = '';
  lastMail = lastShownSeq = undefined;
  releaseStoryImages();
  for (const id of ['archive','chat','mail-panel','more-panel']) {
    if (byId(id).open) byId(id).close();
  }
  for (const id of ['saved-stories','archive-items','timeline','ledger-room','mail','log']) byId(id).replaceChildren();
  for (const id of ['child-name','room-name','room-seat','description','archive-state','table-private','table-text','private-note','ledger-line','record-tag','meter-legend','table-status','clock','mail-unread']) byId(id).textContent = '';
  for (const id of ['meter','watch','details','table-watch-entry','unread-count','leave-child-seat','catchup']) byId(id).hidden = true;
  byId('term').value = '';
  byId('tools').hidden = true;
  byId('filter').value = '';
  showSection('feed');
}

function showSection(page) {
  for (const tab of document.querySelectorAll?.('.card nav button') || []) {
    const selected = tab.dataset.page === page;
    byId(tab.dataset.page).hidden = !selected;
    if (selected) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  if (page === 'story') {
    const recent = ui.stories.querySelector('details');
    if (recent) recent.open = true;
  }
}

async function relay(query, signal) {
  const account = currentAccount;
  if (!account) throw new Error('请重新登录');
  try {
    const result = await api('/v1/parent/archive', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: account.id, query }), signal,
    });
    if (currentAccount !== account) throw new Error('账户已切换');
    return result;
  } catch (error) {
    if (account === currentAccount && [401, 403].includes(error.status)) showGate('家长会话已变更，请重新登录。');
    throw error;
  }
}

function mountSavedStories() {
  const root = el('div');
  const host = byId('saved-stories');
  host.replaceChildren(root);
  const active = () => root.isConnected && !ui.view.hidden;
  mountStoryArchive(root, {
    time: stamp, active,
    list: async before => {
      const page = await relay({ kind: 'stories', before });
      if (!before && active()) releaseStoryImages();
      return page;
    },
    detail: id => relay({ kind: 'story', id }),
    image: async (id, imageId) => {
      const urls = imageUrls;
      const result = await relay({ kind: 'image', id, imageId });
      if (!active() || urls !== imageUrls) throw new Error('说书列表已切换');
      const bytes = Uint8Array.from(atob(result.webp), ch => ch.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }));
      urls.add(url);
      return url;
    },
  });
  const summary = root.querySelector?.('summary');
  if (summary) summary.textContent = 'Coo 本机保存的场次与插图';
}

async function readArchive(more = false) {
  const page = archivePage;
  if (!page || (more && !page.next)) return;
  const status = byId('archive-info');
  const next = byId('archive-next');
  const list = byId('archive-items');
  for (const tab of byId('archive-kinds').querySelectorAll('button')) {
    tab.disabled = true;
    tab.setAttribute('aria-pressed', String(tab.dataset.kind === page.kind));
  }
  archiveRequest?.abort();
  const controller = archiveRequest = new AbortController();
  if (!more) {
    list.replaceChildren();
    page.search = byId('term').value.trim() || undefined;
    page.next = null;
  }
  status.textContent = '正在读取 Coo 本机保存的记录…';
  next.hidden = true;
  byId('archive-search').querySelector('button').disabled = true;
  try {
    const result = await relay({ kind: page.kind, search: page.search, room: page.room, before: page.next }, controller.signal);
    if (controller.signal.aborted || archivePage !== page) return;
    for (const item of result.messages) {
      const row = el('article');
      const from = item.direction === 'sent' ? '孩子' : item.sender;
      const label = item.type === 'parlor.whisper' ? from + ' → ' + (item.direction === 'sent' ? item.recipient : '孩子') : from;
      const kind = { 'parlor.table.start': '开局', 'parlor.table.end': '散局', 'parlor.joined': '入厅',
        'parlor.left': '离厅', 'parlor.table.say': '桌聊', 'parlor.say': '客厅聊天' }[item.type];
      if (page.kind === 'activity' && kind) row.append(el('span', 'event-kind', kind));
      row.append(el('time', 'when', stamp(item.ts) + ' · ' + item.room), el('span', 'from', label), el('span', 'text', item.text));
      list.append(row);
    }
    page.next = result.next;
    status.textContent = list.childElementCount ? '仅显示本机已保存的记录，按时间倒序。' : '本机没有匹配的记录。';
  } catch (error) {
    if (controller.signal.aborted || archivePage !== page) return;
    status.textContent = error.status === 504
      ? '本机档案暂时离线。请确认 Coo 正在运行并已开启远程查看。近期内容仍可查看。'
      : error.message || '读取失败，请重试。';
  } finally {
    if (archiveRequest === controller) {
      next.hidden = !page.next;
      for (const tab of byId('archive-kinds').querySelectorAll('button')) tab.disabled = false;
      byId('archive-search').querySelector('button').disabled = false;
    }
  }
}

function readLatest() {
  ui.log.scrollTop = ui.log.scrollHeight;
  byId('catchup').hidden = true;
}

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || !currentAccount) return;
  const { page, reader, archive } = button.dataset;
  if (page) showSection(page);
  if (button.hasAttribute('data-dismiss')) button.closest('dialog').close();
  if (button.dataset.kind && archivePage && ['activity','chat'].includes(button.dataset.kind)) {
    archivePage.kind = button.dataset.kind;
    byId('archive-label').textContent = historyLabels[archivePage.kind];
    void readArchive();
  }
  if (reader) {
    byId(reader).showModal();
    if (reader === 'more-panel' && byId('owned-rooms').open) return loadOwnedRooms();
    if (reader === 'chat') readLatest();
    if (reader === 'mail-panel') {
      ui.mail.replaceChildren(el('li', 'empty', '正在读取信箱…'));
      lastMail = undefined;
      // A pending summary may deliberately omit letters.
      Promise.resolve(viewRequest).then(() => {
        if (byId('mail-panel').open) void loadView();
      });
    }
  }
  if (archive && Object.hasOwn(historyLabels, archive)) {
    const room = archive === 'chat' ? currentView?.room?.id : undefined;
    archivePage = { kind: archive, room };
    byId('archive-kinds').hidden = archive !== 'activity';
    byId('term').value = '';
    byId('archive-label').textContent = historyLabels[archive] + (room ? ' · ' + ui.roomName.textContent : '');
    byId('archive').showModal();
    void readArchive();
  }
});
byId('archive').addEventListener('close', () => {
  archiveRequest?.abort();
  archivePage = undefined;
  byId('archive-items').replaceChildren();
});
byId('archive-next').addEventListener('click', () => void readArchive(true));
byId('archive-search').addEventListener('submit', event => {
  event.preventDefault();
  if (!event.currentTarget.querySelector('button').disabled) void readArchive();
});
byId('filter').addEventListener('change', () => {
  try { localStorage.setItem('parlor-parent-filter:' + currentAccount.id, byId('filter').value); } catch {}
  if (currentView) renderLog(currentView);
  readLatest();
});
byId('catchup').addEventListener('click', readLatest);
ui.log.addEventListener('scroll', () => {
  if (ui.log.scrollHeight - ui.log.clientHeight - ui.log.scrollTop < 4) byId('catchup').hidden = true;
});

function tableActivity(table) {
  if (!table) return '';
  const status = table.status === 'open' ? '等人开局' : '在桌上';
  return status + ' · ' + (table.label || table.game || '牌桌活动');
}

function renderFeed(view) {
  const messages = chatEvents(view);
  const recent = messages.at(-1);
  const activity = tableActivity(view.table);
  const key = JSON.stringify([view.room?.id, view.seat?.id, recent?.seq, view.ledgerRoom, activity]);
  if (key === feedKey) return;
  feedKey = key;
  const feed = byId('timeline');
  const rows = (view.ledgerRoom || []).slice(0, 4).map(item => ({ ts: item.ts, text: '本厅公开动态 · ' + item.text }));
  if (view.seat?.joinedAt) rows.push({ ts: view.seat.joinedAt, text: '进入' + ui.roomName.textContent });
  if (recent) {
    const names = [...new Set(messages.slice(-12).map(m => m.data?.name).filter(Boolean))];
    rows.push({ ts: recent.ts, text: names.length ? '最近发言 · ' + names.slice(-3).join('、') : '最近的客厅聊天', chat: true });
  }
  rows.sort((a,b) => b.ts - a.ts);
  if (activity) rows.unshift({ text: activity });
  const nodes = rows.map(item => {
    const line = el('li');
    const content = el(item.chat ? 'button' : 'div', 'summary', item.text);
    if (item.chat) {
      content.dataset.reader = 'chat';
      content.setAttribute('aria-haspopup', 'dialog');
      content.append(el('span', '', '查看聊天 ›'));
    }
    const time = el('time', '', item.ts ? clock(item.ts) : '当前');
    if (item.ts) time.title = stamp(item.ts);
    line.append(time, el('i'), content);
    return line;
  });
  feed.replaceChildren(...(nodes.length ? nodes : [el('p','empty',view.seat ? '暂时没有新动态。' : '入座后会自动更新。')]));
}

function render(view) {
  const { seat, room, table } = view;
  if (view.accountId && view.accountId !== currentAccount?.id) {
    showGate('账户已切换，请重新打开家长页。');
    return;
  }
  if (selectedRoom !== room?.id) {
    if (byId('chat').open) byId('chat').close();
    selectedRoom = room?.id;
  }
  const hero = byId('view').querySelector('.hero');
  const hour = new Date(view.now + 8 * 3600_000).getUTCHours();
  hero.classList.toggle('night', hour < 6 || hour >= 18);
  hero.classList.toggle('off', !seat);
  ui.consoleClock.textContent = clock(view.now) + ' 更新';
  byId('child-name').textContent = seat ? seat.name + '在' : '孩子';
  ui.roomName.textContent = room ? (room.kind === 'hall' ? '大厅' : room.name) : '暂时不在客厅';
  ui.roomSeat.textContent = seat ? seat.name + (seat.handle ? ' #' + seat.handle : '') + ' · ' + ui.roomName.textContent : '';
  ui.leaveSeat.hidden = !seat;
  byId('description').textContent = tableActivity(table) || (seat ? '暂时没有在玩的牌局。' : '仍可查看信箱和档案。');
  byId('details').hidden = !table;
  byId('archive-state').textContent = view.archiveOnline ? '本机档案已连接' : '本机档案未连接';
  byId('unread-count').textContent = String(view.mailUnread || 0);
  byId('unread-count').hidden = !view.mailUnread;
  renderTable(view);
  const watch = byId('watch');
  watch.hidden = !view.watchTableId;
  if (view.watchTableId) watch.href = ui.tableWatch.href;
  else watch.removeAttribute('href');
  renderFeed(view);
  renderLedger(view);
  renderLog(view);
  if (byId('mail-panel').open && view.mailIncluded !== false) renderMail(view);
}

function renderTable(view) {
  const table = view.table;
  ui.tableStatus.textContent = table ? (table.label || table.game || '牌桌') : '空闲';
  ui.tableText.textContent = table ? (table.text || '') : '孩子暂时没有上桌。';
  if (ui.tableWatchEntry && ui.tableWatch) {
    ui.tableWatchEntry.hidden = !view.watchTableId;
    if (view.watchTableId) ui.tableWatch.href = '/play?' + new URLSearchParams({ parentWatch: view.watchTableId });
    else ui.tableWatch.removeAttribute('href');
  }

  const priv = view.tablePrivate && view.tablePrivate.text ? view.tablePrivate.text : '';
  if (priv) {
    ui.tablePrivate.hidden = false;
    ui.tablePrivate.textContent = priv;
    ui.privateNote.hidden = false;
    ui.privateNote.textContent = '这是孩子现在的私牌，只有他自己和你能看到。';
  } else if (view.ownerPrivateHidden) {
    ui.tablePrivate.hidden = true;
    ui.tablePrivate.textContent = '';
    ui.privateNote.hidden = false;
    ui.privateNote.textContent = '这张桌子上还有别的人，按隐私规则，孩子的暗牌不在这里显示。';
  } else {
    ui.tablePrivate.hidden = true;
    ui.tablePrivate.textContent = '';
    ui.privateNote.hidden = true;
    ui.privateNote.textContent = '';
  }
}

function renderLedger(view) {
  const ledger = view.ledger;
  ui.recordTag.textContent = ledger && ledger.games ? `${ledger.wins} 胜 / ${ledger.games} 局` : '—';
  ui.ledgerLine.textContent = ledger && ledger.games > 0
    ? `共 ${ledger.games} 局，${ledger.wins} 胜 ${ledger.losses} 负 ${ledger.draws} 平。`
    : '还没有战绩。';

  const games = ledger && ledger.games > 0 ? ledger.games : 0;
  if (games === 0) {
    ui.meter.hidden = true;
    ui.meterLegend.hidden = true;
    ui.meter.replaceChildren();
  } else {
    // 20 格代表这孩子打过的全部局数，按最大余数分配，最后几格留给没结算的。
    const cells = 20;
    const parts = [
      { key: 'g-win', value: ledger.wins || 0 },
      { key: 'g-draw', value: ledger.draws || 0 },
      { key: 'g-loss', value: ledger.losses || 0 },
    ];
    let used = 0;
    const counts = parts.map((part) => {
      const exact = (part.value * cells) / games;
      const base = Math.floor(exact);
      used += base;
      return { ...part, base, rest: exact - base };
    });
    let left = Math.max(0, cells - used);
    for (const entry of [...counts].sort((a, b) => b.rest - a.rest)) {
      if (left <= 0) break;
      entry.base += 1;
      left -= 1;
    }
    const frag = [];
    for (const entry of counts) {
      for (let i = 0; i < entry.base; i += 1) frag.push(el('i', entry.key));
    }
    ui.meter.replaceChildren(...frag);
    ui.meter.hidden = false;
    ui.meterLegend.hidden = false;
    clear(ui.meterLegend);
    const legend = [
      { cls: 'k k-win', text: `胜 ${ledger.wins || 0}` },
      { cls: 'k k-draw', text: `平 ${ledger.draws || 0}` },
      { cls: 'k k-loss', text: `负 ${ledger.losses || 0}` },
    ];
    for (const item of legend) {
      const wrap = el('span', 'legend');
      wrap.append(el('span', item.cls), el('span', 'legend-text', item.text));
      ui.meterLegend.append(wrap);
    }
  }

  byId('room-activity').hidden = !view.ledgerRoom?.length;
  clear(ui.ledgerRoom);
  for (const entry of view.ledgerRoom || []) {
    const item = el('li');
    item.append(el('span', 'when', clock(entry.ts)));
    item.append(el('span', 'ledger-text', entry.text));
    ui.ledgerRoom.append(item);
  }
}

function renderLog(view) {
  const mine = byId('filter').value === 'mine';
  const events = chatEvents(view).filter(item => !mine || item.from === view.seat?.id).slice(-60);
  const scope = JSON.stringify([view.room?.id, view.seat?.id, mine]);
  const signature = scope + ':' + events.map(event => event.seq).join(',');
  if (signature === lastSignature) return;
  const reading = messageScope === scope && byId('chat').open && ui.log.scrollHeight - ui.log.clientHeight - ui.log.scrollTop > 5;
  const top = ui.log.scrollTop;
  const anchor = reading && Array.from(ui.log.children).find(node => node.offsetTop + node.offsetHeight > top);
  const offset = anchor && anchor.offsetTop - top;
  messageScope = scope;
  lastSignature = signature;
  clear(ui.log);
  for (const event of events) {
    const row = el('div', event.from === view.seat?.id ? 'row mine' : 'row');
    row.setAttribute('data-seq', String(event.seq));
    row.append(el('span', 'when', clock(event.ts)), el('span', 'who', event.data?.name || event.from), el('span', 'text', event.text));
    ui.log.append(row);
  }
  if (!events.length) ui.log.append(el('p', 'empty', '暂时没有匹配的消息。'));
  if (reading) {
    const found = anchor && Array.from(ui.log.children).find(n => n.dataset.seq === anchor.dataset.seq);
    ui.log.scrollTop = found ? found.offsetTop - offset : top;
    if (events.at(-1)?.seq !== lastShownSeq) byId('catchup').hidden = false;
  } else readLatest();
  lastShownSeq = events.at(-1)?.seq;
}

function renderMail(view) {
  const items = view.mail || [];
  ui.mailUnread.textContent = `孩子未读 ${view.mailUnread || 0} 封`;
  if (lastMail === view.mail && lastMail) return;
  lastMail = view.mail;
  clear(ui.mail);
  if (items.length === 0) {
    ui.mail.append(el('li', 'empty', '信箱是空的。'));
    return;
  }
  for (const item of items) {
    const row = el('li', 'letter');
    row.append(el('span', 'when', clock(item.ts)));
    const from = item.fromMe
      ? `孩子 → ${item.toName || '对方'}${item.toHandle ? ` #${item.toHandle}` : ''}`
      : `${item.fromName || '系统'}${item.fromHandle ? ` #${item.fromHandle}` : ''}${item.kind === 'whisper' ? ' → 孩子' : ''}`;
    row.append(el('span', 'from', from + (item.read === false ? ' · 未读' : '')));
    row.append(el('span', 'text', item.text));
    ui.mail.append(row);
  }
}

/* 顶栏：回到茶室（原来的「下场玩」）与那一个账户入口。 */
ui.backToTea.addEventListener('click', () => { void playAsParent(ui.backToTea); });

for (const name of ACCOUNT_TABS) {
  ui.tabs[name].addEventListener('click', () => {
    showAccountTab(name);
    if (name === 'history' && !records.loaded) void loadHistory();
  });
}
ui.closeAccount.addEventListener('click', () => { if (ui.dialog.open) ui.dialog.close(); });
// 点遮罩关窗：backdrop 上的点击 target 就是 dialog 自己，盒子里面的点击都落在子元素上。
ui.dialog.addEventListener('click', (event) => { if (event.target === ui.dialog) ui.dialog.close(); });
ui.gotoRename.addEventListener('click', () => showAccountTab('rename'));
ui.gotoCredentials.addEventListener('click', () => showAccountTab('credentials'));
ui.logoutAccount.addEventListener('click', async () => {
  ui.logoutError.textContent = '';
  ui.logoutAccount.disabled = true;
  try {
    const result = await api('/v1/parent/logout', { method: 'POST', headers: { 'content-type': 'application/json' } });
    if (result?.ok !== true) throw new Error('没有收到退出确认');
    showGate('已经退出。');
  } catch {
    ui.logoutError.textContent = '退出失败，家长会话可能仍有效，请重试。';
  } finally {
    ui.logoutAccount.disabled = false;
  }
});
ui.renameForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void saveRename();
});
ui.credentialsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void saveCredentials();
});
/** 两个密码框一边输一边比：已经不一致就先红字说清楚，不必等按保存。 */
function checkPasswordMatch() {
  const mismatch = ui.credConfirm.value !== '' && ui.credConfirm.value !== ui.credPassword.value;
  ui.credError.textContent = mismatch ? '两次输入的密码不一致' : '';
}
ui.credPassword.addEventListener('input', checkPasswordMatch);
ui.credConfirm.addEventListener('input', checkPasswordMatch);
ui.credLogin.addEventListener('input', () => { ui.credError.textContent = ''; });
ui.historyForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void loadHistory();
});
ui.historyMore.addEventListener('click', () => { void loadHistory(true); });
ui.historyKind.addEventListener('change', () => {
  ui.historyGame.disabled = ui.historyKind.value !== 'games';
  void loadHistory();
});

ui.gateForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const key = ui.gateKey.value.trim();
  if (!key) {
    ui.gateError.textContent = '先贴家长钥匙。';
    return;
  }
  void openWithKey(key);
});
ui.gateMobileForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void confirmMobileLogin();
});

ui.refresh?.addEventListener('click', async () => {
  ui.refresh.disabled = true;
  try {
    if (await loadView()) toast('已经是最新的了');
  } finally {
    ui.refresh.disabled = false;
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) scheduleView();
  else void loadView();
});

void boot();
