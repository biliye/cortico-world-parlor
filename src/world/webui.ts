import { readFileSync } from 'node:fs';
import type { StoragePart, WorldWebUiDecl } from 'cortico/core/types.ts';
import { PARLOR_CONFIG_GROUP } from '../config.ts';
import { ParlorHttpError } from '../client/client.ts';
import { hasInvalidNameCharacters, MAX_DISPLAY_NAME, normalizeNameText } from '../protocol/name-length.ts';
import type { HistoryQuery } from '../local-history.ts';
import { ENV_PROMPT_FILE } from './support.ts';
import type { ParlorWorldContext } from '../world.ts';

export function webUi(this: ParlorWorldContext): WorldWebUiDecl {
  const links = this.baseUrl && !this.connectionProblem
    ? [
      // 访客入口默认关；关了就不给可转发的公开链接，只留带钥匙的那两条。
      ...(this.allowGuestJoin
        ? [{ label: '客厅 · 网页牌桌（可发给群友）', href: `${this.baseUrl}/play`, inheritTheme: true }]
        : []),
      // 带钥匙的那条只给自己：点开就换家长会话并下场，不能转发。
      ...(this.multiRoom && this.ownerToken
        ? [{
          label: '客厅 · 我下场玩（带钥匙，勿转发）',
          href: `${this.baseUrl}/play#key=${encodeURIComponent(this.ownerToken)}`,
          inheritTheme: true,
        }]
        : []),
      ...(this.ownerToken
        ? [{
          label: '客厅 · 家长页（只读，带钥匙）',
          href: this.multiRoom
            ? `${this.baseUrl}/parent#key=${encodeURIComponent(this.ownerToken)}`
            : `${this.baseUrl}/v1/owner?token=${encodeURIComponent(this.ownerToken)}`,
          inheritTheme: true,
        }]
        : []),
    ]
    : [];
  links.push({ label: '客厅 · 本地消息档案（按时间查看）',
    href: '/api/webui/providers/world%3Aparlor/panels/history/page', inheritTheme: false });
  const storage: StoragePart[] = [];
  if (!this.ctx.cfg.serverUrl.trim()) storage.push(this.roomStorage());
  storage.push(this.cursorStorage(), this.identityStorage());
  return {
    lamps: [this.connectionLamp],
    config: [PARLOR_CONFIG_GROUP],
    panels: [
      { id: 'history', title: '本地消息档案', getMethods: ['page', 'script', 'story-script', 'bundle', 'style', 'query', 'info', 'stories'],
        description: '孩子电脑上的持久消息记录，按时间查询；无需打开网页也会持续记录。' },
      { id: 'account', title: '账户' },
    ],
    invoke: async (panel, method, args) => {
      if (panel === 'account') return this.accountPanel(method, args);
      if (panel !== 'history') throw new Error('没有这个面板');
      if (method === 'bundle' || method === 'style') {
        const css = method === 'style';
        const url = new URL(css ? '../../dist/webui.css' : '../../dist/webui.js', import.meta.url);
        return { $binary: { mime: css ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
          base64: readFileSync(url).toString('base64') } };
      }
      if (method === 'page' || method === 'script' || method === 'story-script') {
        const file = method === 'page' ? 'local-history.html' : method === 'script' ? 'local-history.js' : 'story-archive.js';
        return { $binary: { mime: method === 'page' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
          base64: readFileSync(new URL(`../web/${file}`, import.meta.url)).toString('base64') } };
      }
      const history = this.historyStore();
      const privateHidden = this.focused || !this.seat || this.stopped;
      if (method === 'info') return { ...history.info(), error: this.historyError || this.mailHistoryError,
        syncing: !!(this.historyTask || this.mailHistoryTask), privateHidden, server: this.baseUrl, name: this.seat?.name };
      if (method === 'query') return history.query((args[0] ?? {}) as HistoryQuery, privateHidden);
      if (method === 'stories') {
        const query = (args[0] ?? {}) as { id?: string; imageId?: string; before?: import('../protocol/story-protocol.ts').StoryCursor };
        if (typeof query.id === 'string' && typeof query.imageId === 'string') {
          const data = history.image(query.id, query.imageId)
            ?? await this.fetchStoryImage(history, query.id, query.imageId);
          return 'data:image/webp;base64,' + Buffer.from(data).toString('base64');
        }
        return typeof query.id === 'string' ? history.story(query.id) : history.storyList(query.before);
      }
      throw new Error('没有这个查询方法');
    },
    links,
    storage,
    promptDocs: [
      {
        key: 'worlds.parlor.envPrompt',
        title: '客厅 · 环境提示词',
        description: '客厅进 system 前缀的那一段。',
        path: ENV_PROMPT_FILE,
        role: 'envPrompt',
        vars: [
          { name: 'parlor.room', description: '当前客厅的编号。' },
          { name: 'parlor.seat', description: '本机配置的席位名。' },
          { name: 'parlor.tier', description: '当前提醒挡位。' },
          { name: 'parlor.address', description: '客厅地址；未连接时是占位。' },
          { name: 'parlor.focus', description: '专注牌桌 / 普通。' },
        ],
      },
    ],
  };
}

export async function accountPanel(this: ParlorWorldContext, method: string, args: unknown[]): Promise<unknown> {
  if (method === 'info') {
    return {
      cooName: this.ctx.cfg.seatName,
      defaultCooName: this.baseSeatName(''),
      parentAvailable: !!this.client && this.multiRoom && !this.connectionProblem,
    };
  }
  if (method === 'coo-name') return this.saveSeatName(args[0]);
  const client = this.client;
  if (!client || !this.multiRoom || this.connectionProblem) throw new Error('连接会馆网关后才能管理家长账户');
  try {
    if (method === 'parent-profile') return await client.parentProfile();
    if (method === 'parent-name' && typeof args[0] === 'string') return (await client.renameParent(args[0])).account;
    if (method === 'credentials' && typeof args[0] === 'string' && typeof args[1] === 'string') {
      return await client.saveParentCredentials(args[0], args[1]);
    }
    if (method === 'mobile-login') return await client.mobileLogin();
  } catch (error) {
    if (error instanceof ParlorHttpError && [404, 405].includes(error.status)) {
      throw new Error('当前会馆网关尚未支持账户设置，请升级网关后再试');
    }
    throw error;
  }
  throw new Error('账户设置参数无效');
}

export async function saveSeatName(this: ParlorWorldContext, value: unknown) {
  if (typeof value !== 'string' || hasInvalidNameCharacters(value)) throw new Error('名字不能包含控制字符或不可见字符');
  const cooName = normalizeNameText(value);
  if (cooName.length > MAX_DISPLAY_NAME) throw new Error(`名字最多 ${MAX_DISPLAY_NAME} 个字`);
  if (cooName.endsWith('的家长')) throw new Error('这个称呼由会馆保留给家长默认名，请换一个名字');
  if (this.savingSeatName) throw new Error('正在保存 Coo 显示名，请稍后再试');
  this.savingSeatName = true;
  try {
    const client = this.client;
    const token = this.token;
    const name = this.baseSeatName(cooName);
    let pending = !this.seat || !token || !client || !!this.connectionProblem;
    if (client && token && this.seat && !this.connectionProblem && this.seat.name !== name) {
      try {
        const renamed = await client.rename(token, name);
        if (this.token === token && this.seat) this.seat = { ...this.seat, name: renamed.name };
      } catch (error) {
        if (!(error instanceof ParlorHttpError) || ![401, 404, 405].includes(error.status)) throw error;
        pending = true;
      }
    }
    this.ctx.persist({ seatName: cooName });
    await client?.setIdentityName(name);
    return { cooName, pending };
  } finally {
    this.savingSeatName = false;
  }
}
