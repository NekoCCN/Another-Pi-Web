import { button, el, notice, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import type { PanelActions } from "./provider-panel.ts";

/** No automatic navigation, redirect-URL input, secret entry or automatic
 * credential commit. Closing a pending flow discards it at the helper. */
export function mcpAuthorization(panel: HTMLDetailsElement, body: HTMLFieldSetElement, { request }: PanelActions) {
  const area = el("div", "stack stack--tight");
  const heading = el("strong", "small break");
  const status = el("p", "small break");
  status.setAttribute("aria-live", "polite");
  area.dataset.mcpAuth = "";
  const choices = el("div", "stack stack--tight");
  const close = button(tr("关闭", "Close"), dismiss, "button--quiet small");
  area.hidden = true;
  area.append(heading, status, choices, close);
  panel.querySelector(".fold-body")!.prepend(area);
  let generation = 0, timer: number | undefined;
  let flow: Wire | undefined;

  function dismiss() {
    generation++;
    clearTimeout(timer);
    if (flow) void request({ action: "mcpLoginCancel", ...flow }).catch(() => {});
    flow = undefined;
    area.hidden = true;
    choices.replaceChildren();
    body.disabled = false;
  }
  panel.addEventListener("toggle", () => { if (!panel.open && !area.hidden) dismiss(); });

  return async (name: string, revision: string) => {
    if (body.disabled || !panel.open || !panel.isConnected) return;
    const id = ++generation;
    const live = () => generation === id && panel.isConnected && panel.open;
    const selected = { name, revision };
    area.hidden = false;
    close.disabled = false;
    close.textContent = tr("关闭", "Close");
    body.disabled = true;
    heading.textContent = name;
    status.classList.remove("error");
    notice(status, tr("正在核对本机登录记录…", "Checking local sign-in…"));
    choices.replaceChildren();
    area.scrollIntoView({ block: "nearest" });

    function failed() {
      if (!live()) return;
      clearTimeout(timer);
      if (flow) void request({ action: "mcpLoginCancel", ...flow }).catch(() => {});
      flow = undefined;
      close.disabled = false;
      close.textContent = tr("关闭", "Close");
      choices.replaceChildren();
      status.classList.add("error");
      notice(status, tr("此服务不支持网页认证，或授权已过期、设置已变化。请刷新核对。跨域登录、自定义认证和旧版共享凭据请在本机 Pi 终端操作。",
        "Web sign-in is unavailable, expired or changed. Refresh and review. Use the local Pi terminal for cross-origin sign-in, custom authentication or shared legacy credentials."));
    }

    async function commit(input: Wire, logout: boolean) {
      if (!live() || close.disabled) return;
      const question = logout
        ? tr("删除此服务的本机 OAuth 凭据？这不会撤销远端授权，已连接的会话可能继续可用。", "Remove this server’s local OAuth credentials? Remote authorization and existing connections may remain active.")
        : tr("将此服务的登录凭据保存到个人 Pi 目录？", "Save this server’s credentials to your personal Pi directory?");
      if (!window.confirm([question, heading.textContent].join("\n"))) return;
      close.disabled = true;
      choices.replaceChildren();
      notice(status, tr("正在核验并保存…", "Checking and saving…"));
      try {
        const result = await request({ ...input, confirmed: true });
        if (!live()) return;
        if (result.stage !== "complete") return failed();
        flow = undefined;
        close.disabled = false;
        close.textContent = tr("关闭", "Close");
        notice(status, logout
          ? tr("已移除本机凭据。请关闭已有连接，并按需在服务端撤销授权。", "Local credentials removed. Close existing connections and revoke remote authorization if needed.")
          : tr("已保存本机凭据。刷新状态后，可按需手动重连。", "Credentials saved locally. Refresh status and reconnect if needed."));
      } catch { failed(); }
    }

    async function poll() {
      if (!live() || !flow) return;
      try {
        const response = await request({ action: "mcpLoginPoll", ...flow });
        if (!live() || !flow) return;
        if (response.stage === "pending") { timer = window.setTimeout(poll, 1200); return; }
        if (response.stage !== "authorized") return failed();
        notice(status, tr("Pi 已收到授权。确认保存前，凭据只在临时进程内。", "Pi received authorization. Credentials remain temporary until you confirm."));
        const save = { action: "mcpLoginSave", ...flow };
        choices.replaceChildren(button(tr("保存登录", "Save sign-in"), () => void commit(save, false)));
      } catch { failed(); }
    }

    async function signIn(origin: string, receipt: string) {
      if (!live() || !window.confirm([tr("允许 Pi 连接此服务并开始登录？", "Allow Pi to connect and begin sign-in?"), name,
        origin, tr("Pi 可能向此服务注册 OAuth 客户端。请仅连接可信服务。", "Pi may register an OAuth client. Only connect to a trusted service.")].join("\n"))) return;
      choices.replaceChildren();
      notice(status, tr("正在请求授权链接…", "Requesting an authorization link…"));
      try {
        const result = await request({ action: "mcpLogin", ...selected, receipt, confirmed: true });
        if (result.stage !== "pending" || !str(result.flowId)) return failed();
        const pending = { ...selected, flowId: result.flowId };
        if (!live()) { void request({ action: "mcpLoginCancel", ...pending }).catch(() => {}); return; }
        flow = pending;
        const url = new URL(str(result.url));
        if (url.origin !== origin || (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
            url.username || url.password || url.hash) return failed();
        const link = el("a", "small break", tr("打开授权页", "Open authorization page") + " · " + origin);
        link.href = url.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        choices.replaceChildren(link);
        close.textContent = tr("取消登录", "Cancel sign-in");
        notice(status, tr("核对地址，手动打开链接并在 3 分钟内授权。请勿分享链接。", "Verify the address, open the link and approve within 3 minutes. Keep the link private."));
        timer = window.setTimeout(poll, 1000);
      } catch { failed(); }
    }

    try {
      const view = await request({ action: "mcpAuthRead", ...selected });
      if (!live()) return;
      const origin = str(view.origin), receipt = str(view.receipt);
      if (view.stage !== "review" || !origin || !receipt) return failed();
      heading.textContent = name + " · " + origin;
      if (view.present) {
        notice(status, tr("有本机 OAuth 凭据。有效性由服务端决定。", "Local OAuth credentials exist. The server determines their validity."));
        choices.append(button(tr("退出此服务", "Sign out of this server"), () =>
          void commit({ action: "mcpLogout", ...selected, receipt }, true), "button--danger"));
      } else if (view.enabled) {
        notice(status, tr("未发现本机 OAuth 凭据。仅支持与服务同源的授权页。", "No stored OAuth credentials. Only same-origin authorization is supported."));
        choices.append(button(tr("开始登录", "Start sign-in"), () => void signIn(origin, receipt)));
      } else notice(status, tr("服务已停用，没有可移除的凭据。", "Server disabled. No credentials to remove."));
    } catch { failed(); }
  };
}
