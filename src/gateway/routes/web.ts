import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '../http/http.ts';
import { fillOrigin, isPublicAsset, sendWebAsset } from '../../protocol/web-assets.ts';
import type { WorldServerContext } from '../world-server.ts';

/**
 * 网页客户端的静态文件：/（对外页）、/play、/parent 与它们的 assets。
 * 没有钥匙的人（家长误点、朋友收到旧链接）落到对外页，而不是一串 404 JSON。
 */
export function serveWeb(this: WorldServerContext, pathname: string, req: IncomingMessage, res: ServerResponse): boolean {
  if (pathname === '/') {
    this.serveOriginFile('welcome.html', req, res); return true;
  }
  if (pathname === '/welcome' || pathname === '/welcome/') {
    res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  if (pathname === '/robots.txt' || pathname === '/sitemap.xml') {
    this.serveOriginFile(pathname.slice(1), req, res); return true;
  }
  if (pathname === '/support' || pathname === '/support/') {
    this.sendWeb('support.html', req, res, true, true); return true;
  }
  if (pathname === '/identity' && this.identityAuthority === 'self') {
    this.sendWeb('identity.html', req, res, true, true); return true;
  }
  if (pathname === '/play' || pathname === '/play/') {
    // 旧页已下线：带 ?legacy=1 的书签 / 外链 302 回默认页，其余参数（room 等）原样保留。
    const url = new URL(req.url ?? '/play', 'http://localhost');
    if (url.searchParams.has('legacy')) {
      url.searchParams.delete('legacy');
      const query = url.searchParams.toString();
      res.writeHead(302, {
        location: '/play' + (query ? '?' + query : ''),
        'cache-control': 'no-store',
      });
      res.end();
      return true;
    }
    this.sendWeb('play.html', req, res, true, true);
    return true;
  }
  if (pathname === '/parent' || pathname === '/parent/') {
    this.sendWeb('parent.html', req, res, true, true);
    return true;
  }
  const prefix = pathname.startsWith('/parent/assets/') ? '/parent/assets/'
    : pathname.startsWith('/welcome/assets/') ? '/welcome/assets/'
      : '/play/assets/';
  if (!pathname.startsWith(prefix)) return false;
  const rel = pathname.slice(prefix.length);
  if (!rel || rel.startsWith('/') || rel.includes('..') || rel.includes('\\')
    || !/^[A-Za-z0-9._/-]+$/.test(rel)) {
    throw new HttpError(404, '没有这个文件');
  }
  // assets 下只发资源：页面模板要走带 CSP 的分支，robots/sitemap 要走替换 {{origin}} 的分支。
  if (!isPublicAsset(rel)) throw new HttpError(404, '没有这个文件');
  this.sendWeb(rel, req, res, false);
  return true;
}

/**
 * 对外页、robots.txt 与 sitemap.xml：文件里留着 `{{origin}}`，发之前换成实例的公开地址。
 * 地址来自 `--public-url`（没配就用监听地址），不是请求头，所以不能借它注入内容。
 */
export function serveOriginFile(this: WorldServerContext, rel: string, req: IncomingMessage, res: ServerResponse): void {
  const origin = this.audienceUrl();
  const ok = sendWebAsset(rel, req, res, rel.endsWith('.html'), (body) => fillOrigin(body, origin));
  if (!ok) throw new HttpError(404, '没有这个文件');
}

export function sendWeb(this: WorldServerContext, rel: string, req: IncomingMessage, res: ServerResponse, page: boolean, noindex = false): void {
  if (!sendWebAsset(rel, req, res, page, undefined, noindex)) throw new HttpError(404, '没有这个文件');
}
