/** 独立阅读页复用控制台组件。只桥接本页允许的只读方法。 */
import bundle from './bundle';

const root = document.getElementById('archive');
const controller = new AbortController();
const owned = [];
const theme = document.getElementById('theme');
theme.onclick = () => document.body.classList.toggle('night');
window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  controller.abort();
  for (const item of owned) item.dispose();
}, { once: false });

async function invoke(method, args) {
  if (!['info', 'query', 'stories'].includes(method)) throw new Error('不支持的档案操作');
  const url = new URL(method, location.href);
  if (args) url.searchParams.set('args', JSON.stringify(args));
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `读取失败（${response.status}）`);
  return result;
}

void bundle.panels.history.mount({
  root, invoke, signal: controller.signal,
  own(item) { owned.push(item); return item; },
  timeout(fn, ms) { return setTimeout(fn, ms); },
});
