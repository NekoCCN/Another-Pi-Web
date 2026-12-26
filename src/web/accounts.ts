import type { AccountControl, AccountView } from "../provider/account.ts";
import type { Api } from "./api.ts";
import { button, byId, el, errorText, notice } from "./dom.ts";
import { tr, uiLocale } from "./locale.ts";

const note = (text: string) => el("p", "small muted", text);
const loginStatus = {
  success: tr("登录成功。请重载资源或重新打开已有会话。", "Signed in. Reload resources or reopen existing sessions."),
  failed: tr("登录未完成，请重试或在本机 Pi 终端使用 /login。", "Sign-in failed. Try again or use /login in Pi."),
  canceled: tr("已取消登录。", "Sign-in canceled."),
  expired: tr("登录已过期，请重新开始。", "Sign-in expired. Start again."),
  pending: tr("等待授权…", "Waiting for authorization…"),
};

export function bindAccounts(api: Api) {
  const dialog = byId("account-dialog", HTMLDialogElement);
  const body = byId("account-body", HTMLElement);
  const status = el("p", "small notice");
  status.setAttribute("role", "status");
  const content = el("fieldset", "stack stack--tight");
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flow: string | undefined;
  let displayed: string | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function report(message: string, error = false) {
    status.classList.toggle("error", error);
    notice(status, message);
  }

  function cancel() {
    clearTimeout(timer);
    clearTimeout(expiry);
    report("");
    request?.abort();
    request = undefined;
    content.disabled = false;
    if (flow) void api.request("/api/account", { action: "cancel", flowId: flow }, AbortSignal.timeout(5000)).catch(() => {});
    flow = displayed = undefined;
    content.replaceChildren();
  }

  function expire() {
    cancel();
    report(loginStatus.expired, true);
    showRetry();
  }

  async function send(input?: AccountControl) {
    clearTimeout(timer);
    request?.abort();
    const controller = request = new AbortController();
    const polling = input?.action === "poll";
    if (!polling) {
      content.disabled = true;
      report(tr("正在读取 Pi 账号…", "Checking Pi accounts…"));
    }
    try {
      const data = await api.request("/api/account", input, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])) as AccountView;
      if (controller.signal.aborted || !dialog.open) return;
      if (data.login?.status === "pending") {
        const login = data.login;
        flow = login.flowId;
        const expires = login.expiresAt;
        if (Date.now() >= expires) { expire(); return; }
        // A stalled poll must not leave expired device codes on screen.
        clearTimeout(expiry);
        expiry = setTimeout(expire, expires - Date.now());
        report(loginStatus.pending);
        const key = JSON.stringify(login);
        if (displayed !== key) {
          displayed = key;
          const name = data.providers.find(row => row.id === login.provider)?.name || login.provider;
          content.replaceChildren(el("h3", "", name));
          if (login.userCode) content.append(note(tr("仅在下方提供商页面输入此设备码。", "Enter this device code only on the provider page below.")),
            el("code", "account-device", login.userCode));
          if (login.verificationUrl && new URL(login.verificationUrl).protocol === "https:") {
            const link = el("a", "button button--primary", tr("前往授权", "Authorize"));
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.href = login.verificationUrl;
            content.append(link);
          }
          content.append(note(tr("有效期至 ", "Expires at ") + new Date(expires).toLocaleTimeString(uiLocale)),
            button(tr("取消登录", "Cancel sign-in"), () => void send({ action: "cancel", flowId: login.flowId })));
        }
        timer = setTimeout(() => void send({ action: "poll", flowId: login.flowId }), 2500);
        return;
      }
      flow = displayed = undefined;
      clearTimeout(expiry);
      const success = input?.action === "logout" ? tr("已退出。请重载资源或重新打开会话。", "Signed out. Reload resources or reopen sessions.") : "";
      report(data.busy ? tr("另一个窗口正在处理登录。", "Sign-in is in progress in another window.")
        : data.login ? loginStatus[data.login.status] : success, data.login?.status === "failed");
      render(data);
    } catch (error) {
      if (controller.signal.aborted || !dialog.open) return;
      cancel();
      report(errorText(error), true);
      showRetry();
    } finally {
      if (controller === request) content.disabled = false;
    }
  }

  function showRetry() {
    content.append(button(tr("刷新状态", "Refresh status"), () => void send(), "button--quiet"));
  }

  function render(data: AccountView) {
    if (!data.available) {
      content.replaceChildren(note(data.reason === "local_only" || data.reason === "service"
        ? tr("账号管理仅限手动启动且直接连接的本机工作台。", "Account management requires a manually started, direct local connection.")
        : tr("未检测到兼容的 Pi 登录接口。", "A compatible Pi sign-in interface is unavailable.")),
        note(tr("请在本机 Pi 终端使用 /login 或 /logout。", "Use /login or /logout in the local Pi terminal.")));
      showRetry();
      return;
    }
    content.replaceChildren(note(tr("这些 OAuth 账号由本机 Pi 管理，所有使用同一配置目录的会话共用。", "These OAuth accounts are shared by sessions using this Pi profile.")));
    for (const provider of data.providers) {
      const row = el("section", "subpanel row row--between");
      const info = el("div", "stack stack--tight");
      const text = provider.loggedIn ? tr("已登录", "Signed in") : provider.canLogin ? tr("未登录", "Signed out") : tr("请在本机 Pi 中管理", "Manage in Pi");
      info.append(el("h3", "", provider.name), note(text));
      row.append(info);
      if (provider.canLogin || provider.canLogout) {
        const logout = provider.canLogout;
        const title = logout ? tr("退出登录", "Sign out") : tr("登录", "Sign in");
        const action = button(title, () => {
          const warning = logout
            ? tr("退出会影响共用此配置的所有 Pi 会话。确认退出？", "Signing out affects all sessions using this profile. Continue?")
            : provider.id === "meta" || provider.id === "openrouter"
            ? tr("授权时，提供商可能会创建平台访问密钥。Pi 会将凭据保存在本机。继续？",
              "This provider may create an access key during authorization. Pi stores the credential locally. Continue?")
            : tr("登录成功后，Pi 会在本机保存授权。继续？", "Pi will save this authorization locally after sign-in. Continue?");
          if (confirm(provider.name + "\n" + warning)) {
            void send({ action: logout ? "logout" : "login", provider: provider.id, confirmed: true });
          }
        }, logout ? "button--danger" : "");
        action.disabled = data.busy;
        action.setAttribute("aria-label", title + " " + provider.name);
        row.append(action);
      } else row.append(el("code", "small", "/login"));
      content.append(row);
    }
    showRetry();
  }

  byId("account-button", HTMLButtonElement).addEventListener("click", () => {
    if (dialog.open) return;
    body.replaceChildren(status, content);
    dialog.showModal();
    void send();
  });
  byId("account-close", HTMLButtonElement).addEventListener("click", () => { cancel(); dialog.close(); });
  dialog.addEventListener("cancel", cancel);
  dialog.addEventListener("close", () => { if (!dialog.open) { cancel(); body.replaceChildren(); } });
  window.addEventListener("pagehide", () => { if (dialog.open) dialog.close(); cancel(); });
}
