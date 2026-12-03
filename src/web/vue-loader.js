/**
 * 网页客户端的唯一入口：载入 Vue 应用。
 *
 * 旧 play.js 已在 0.40.0 下线；带 ?legacy=1 的旧链接由服务器 302 回 /play，
 * 这里不再分派第二支，也就不会同时跑两张 SSE 连接、两份席位状态。
 *
 * 同时收集 CSP 拦截：页面的 script-src / style-src 都是 'self'，Vue 产物一旦出现
 * eval 或内联样式就会在这里留下一条，验收时直接读 window.__parlorCsp。
 */
const violations = [];
window.__parlorCsp = violations;
document.addEventListener('securitypolicyviolation', (event) => {
  violations.push({
    directive: event.violatedDirective,
    blocked: event.blockedURI,
    sample: event.sample,
  });
  console.error('[parlor] CSP 拦截', event.violatedDirective, event.blockedURI);
});

// 发布时同步 play.html 的预载和 loader 版本；正式请求沿用 loader 的同一版本。
const version = new URL(import.meta.url).searchParams.get('v') || '';
const withVersion = (path) => (version ? path + '?v=' + encodeURIComponent(version) : path);
const style = document.createElement('link');
style.rel = 'stylesheet';
style.href = new URL(withVersion('./vue/vue-style.css'), import.meta.url).href;
document.head.append(style);

const bootState = document.getElementById('boot-state');
const bootNote = document.getElementById('boot-note');
const bootDetail = document.getElementById('boot-detail');
const bootRetry = document.getElementById('boot-retry');
bootRetry?.addEventListener('click', () => location.reload());
const slow = window.setTimeout(() => {
  if (bootDetail) bootDetail.textContent = '网速较慢，会馆还在加载。';
  if (bootRetry) bootRetry.hidden = false;
}, 5000);

import(withVersion('./vue/main.js'))
  .catch((error) => {
    console.error('[parlor] 客户端载入失败', error);
    if (bootState) {
      bootState.dataset.loading = 'false';
      if (!bootState.isConnected) document.getElementById('app')?.replaceChildren(bootState);
    }
    if (bootNote) bootNote.textContent = '页面载入失败';
    if (bootDetail) bootDetail.textContent = '可以刷新页面重试。';
    if (bootRetry) bootRetry.hidden = false;
  })
  .finally(() => window.clearTimeout(slow));
