import type { Disposable, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import qrcode from 'qrcode-generator';
import type { ParlorMobileLogin, ParlorParentProfile } from '../client/client.ts';
import { MAX_DISPLAY_NAME } from '../protocol/name-length.ts';
import './account.css';

interface AccountPanelInfo {
  cooName: string;
  defaultCooName: string;
  parentAvailable: boolean;
}

export async function mountAccount(ctx: WebUiPanelContext): Promise<void> {
  const { ui, signal } = ctx;
  const panel = ui.h('div', 'parlor-account');
  ctx.root.append(panel);

  function status() {
    const line = ui.msgline();
    line.setAttribute('role', 'status');
    return line;
  }

  function report(line: HTMLElement, message = '', bad = false) {
    line.textContent = message;
    line.classList.toggle('bad', bad);
  }

  async function run(button: HTMLButtonElement, line: HTMLElement, action: () => Promise<void>) {
    if (button.disabled) return;
    button.disabled = true;
    report(line);
    try { await action(); }
    catch (error) {
      if (!signal.aborted) report(line, error instanceof Error ? error.message : String(error), true);
    } finally { button.disabled = false; }
  }

  function form(fields: HTMLElement[], label: string, save: () => Promise<string>) {
    const form = ui.h('form', 'parlor-account-form');
    const button = ui.button(label);
    button.type = 'submit';
    const actions = ui.actions();
    const line = status();
    actions.append(button, line);
    form.append(...fields, actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void run(button, line, async () => {
        const message = await save();
        if (!signal.aborted) report(line, message);
      });
    }, { signal });
    return form;
  }

  const info = await ctx.invoke<AccountPanelInfo>('info');
  if (signal.aborted) return;

  const mobile = ui.sheet({ title: '手机扫码登录' });
  const mobileBody = ui.h('div', 'parlor-account-mobile');
  const mobileControls = ui.h('div');
  const generate = ui.button('生成登录二维码', { variant: 'primary' });
  const mobileStatus = status();
  const qr = ui.h('img', 'parlor-account-qr');
  qr.alt = '手机浏览器登录二维码';
  qr.hidden = true;
  const mobileActions = ui.actions();
  mobileActions.append(generate, mobileStatus);
  mobileControls.append(ui.h('p', null, info.parentAvailable
    ? '请用自己的手机扫码，勿转发二维码。二维码 5 分钟内可用一次。浏览器确认后即可进入家长页。'
    : '连接会馆网关后可以扫码登录。'), mobileActions);
  mobileBody.append(mobileControls, qr);
  mobile.body.append(mobileBody);
  generate.disabled = !info.parentAvailable;
  let expiry: Disposable | undefined;
  function hideQr() {
    qr.hidden = true;
    qr.removeAttribute('src');
  }
  generate.addEventListener('click', () => {
    void run(generate, mobileStatus, async () => {
      expiry?.dispose();
      hideQr();
      const { url, expiresInMs } = await ctx.invoke<ParlorMobileLogin>('mobile-login');
      if (signal.aborted) return;
      const code = qrcode(0, 'M');
      code.addData(url);
      code.make();
      qr.src = code.createDataURL(5, 20);
      qr.hidden = false;
      generate.textContent = '重新生成';
      report(mobileStatus, '请在手机上确认登录。');
      expiry = ctx.timeout(() => {
        hideQr();
        report(mobileStatus, '二维码已过期，可以重新生成。');
      }, expiresInMs);
    });
  }, { signal });

  const parent = ui.sheet({ title: '家长账户' });
  const profileStatus = status();
  const reloadProfile = ui.button('重新读取');
  reloadProfile.hidden = true;
  const parentName = ui.input();
  parentName.required = true;
  parentName.maxLength = MAX_DISPLAY_NAME;
  const rename = form([ui.field('家长显示名', parentName)], '保存家长显示名', async () => {
    const result = await ctx.invoke<{ displayName: string }>('parent-name', [parentName.value]);
    parentName.value = result.displayName;
    return '已保存家长显示名。';
  });
  const login = ui.input();
  login.autocomplete = 'username';
  login.required = true;
  login.maxLength = 48;
  const password = ui.input({ type: 'password' });
  password.autocomplete = 'new-password';
  password.required = true;
  const confirmation = ui.input({ type: 'password' });
  confirmation.autocomplete = 'new-password';
  confirmation.required = true;
  const credentials = form([
    ui.field('家长登录名', login),
    ui.field('新密码', password),
    ui.field('确认新密码', confirmation),
  ], '保存登录名和密码', async () => {
    if ([...password.value].length < 12) throw new Error('密码至少 12 个字符');
    if (password.value !== confirmation.value) throw new Error('两次输入的密码不一致');
    const result = await ctx.invoke<{ loginName: string }>('credentials', [login.value, password.value]);
    login.value = result.loginName;
    password.value = confirmation.value = '';
    return '已保存。其他设备需重新登录会馆。';
  });
  rename.hidden = credentials.hidden = true;
  parent.body.append(profileStatus, reloadProfile, rename, credentials);
  async function loadProfile() {
    report(profileStatus, '正在读取家长账户…');
    try {
      const profile = await ctx.invoke<ParlorParentProfile>('parent-profile');
      if (signal.aborted) return;
      parentName.value = profile.parentName;
      login.value = profile.loginName ?? '';
      rename.hidden = credentials.hidden = false;
      reloadProfile.hidden = true;
      report(profileStatus);
    } catch (error) {
      reloadProfile.hidden = false;
      throw error;
    }
  }
  reloadProfile.addEventListener('click', () => { void run(reloadProfile, profileStatus, loadProfile); }, { signal });

  const coo = ui.sheet({ title: 'Coo 显示名' });
  const cooName = ui.input({ value: info.cooName, placeholder: info.defaultCooName });
  cooName.maxLength = MAX_DISPLAY_NAME;
  coo.body.append(ui.h('p', null, '这是 Coo 在茶室里的席位名。留空时使用 Coo 自己的显示名。'),
    form([ui.field('茶室显示名', cooName)], '保存 Coo 显示名', async () => {
      const result = await ctx.invoke<{ cooName: string; pending: boolean }>('coo-name', [cooName.value]);
      cooName.value = result.cooName;
      return result.pending ? '已保存，重新入座后使用新名字。' : '已保存 Coo 显示名。';
    }));
  panel.append(mobile.el, parent.el, coo.el);
  if (info.parentAvailable) await run(reloadProfile, profileStatus, loadProfile);
  else report(profileStatus, '连接会馆网关后可以管理家长账户。');
}
