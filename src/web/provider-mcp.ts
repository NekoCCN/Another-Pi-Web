import { RequestError } from "./api.ts";
import { button, el, field, list, notice, object, option, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";
import { mcpAuthorization } from "./provider-mcp-auth.ts";

const exposure = new Map([
  ["codemode", tr("仅代码调用", "Code mode")],
  ["deferred", tr("搜索后可见", "Tool search")],
  ["direct", tr("直接提供给模型", "Direct to model")],
  ["hidden", tr("隐藏", "Hidden")],
]);
const states = new Map([
  ["connected", tr("已连接", "Connected")], ["connecting", tr("连接中", "Connecting")],
  ["disabled", tr("已停用", "Disabled")], ["failed", tr("连接失败", "Failed")],
  ["closed", tr("已关闭", "Closed")], ["disconnected", tr("已断开", "Disconnected")],
  ["starting", tr("正在启动", "Starting")], ["needs-auth", tr("需要登录", "Sign-in required")],
]);

export function mcpControls(state: Wire, actions: PanelActions, registered: HTMLElement) {
  const title = tr("MCP 服务与工具", "MCP servers and tools");
  const extra = el("div", "stack stack--tight");
  extra.append(el("h4", "small", tr("扩展注册的服务", "Extension servers")), registered, el("p", "small muted",
    registered.childElementCount ? tr("可在「工具与审批」中调整本次会话的工具权限。", "Use Tools and approvals for session permissions.")
      : tr("Pi 暂未报告扩展注册的服务。", "Pi has not reported any extension servers.")));
  if (!state.packageLocal) return section("mcp", title, el("p", "small muted", tr(
    "请从前台启动工作台，指定 Pi 目录并通过本机直连管理 MCP。", "Start in the foreground with a Pi directory and connect directly from this machine to manage MCP.")), extra);
  const body = el("fieldset", "stack stack--tight");
  const panel = section("mcp", title, body, extra);
  const authorize = mcpAuthorization(panel, body, actions);
  const status = el("p", "small break");
  status.setAttribute("role", "status");
  const area = el("div", "stack stack--tight");
  body.append(el("p", "small muted", tr("管理个人 mcp.json。保存后，新会话或手动重载才会使用新设置。项目配置和单个工具的规则可以覆盖默认值。",
    "Manage personal mcp.json. Changes apply to new sessions or after a manual reload. Project and individual tool rules can override these defaults.")),
    button(tr("刷新 MCP 状态", "Refresh MCP status"), () => void load()), status, area,
    el("p", "small muted break", tr("网页授权仅适用于可核验的个人 HTTP 服务。其他服务请在本机 Pi 终端使用 /mcp。会话工具权限见「工具与审批」。",
      "Web sign-in is for verified personal HTTP servers. For other servers use /mcp in local Pi. See Tools and approvals for session permissions.")));
  let loaded = false;

  function render(data: Wire) {
    const current = list(data.live).map(object);
    const saved = list(data.servers).map(object);
    area.replaceChildren(el("h4", "small", tr("当前会话", "Current session")));
    if (data.runtime !== "verified") area.append(el("p", "small muted", data.runtime === "different"
      ? tr("存在项目配置或个人设置已变更。当前连接来源无法核对，暂不可重连。",
        "Project settings exist or personal settings changed. Reconnect is disabled until the current source can be verified.")
      : data.runtime === "busy" ? tr("会话正忙，空闲后请刷新。", "Session busy. Refresh when idle.")
      : tr("无法确认内置 /mcp。请检查 Pi 版本和已加载的扩展。", "Cannot verify built-in /mcp. Check your Pi version and loaded extensions.")));
    if (current.length) {
      const live = el("div", "provider-list stack stack--tight");
      for (const row of current) live.append(el("p", "small break", [
        str(row.name), states.get(str(row.status)), row.count + tr(" 个工具", " tools"), exposure.get(str(row.exposure)),
      ].join(" · ")));
      area.append(live);
    } else if (data.runtime === "verified") area.append(el("p", "small muted", tr("Pi 暂未报告连接。", "Pi has not reported connections.")));
    area.append(el("h4", "small", tr("个人设置", "Personal settings")));
    if (data.skipped) area.append(el("p", "small muted", tr("存在无法核验或重名的服务。请先在本机 Pi 中检查。", "Unverifiable or duplicate services. Review in local Pi first.")));
    else if (!saved.length) area.append(el("p", "small muted", tr("没有个人服务。请在本机通过 pi mcp add 添加。", "No personal servers. Use pi mcp add locally.")));
    const servers = el("div", "provider-list stack stack--tight");
    for (const server of saved) {
      const name = str(server.name);
      const target = { name, revision: data.revision, confirmed: true };
      const main = el("div", "stack stack--tight");
      main.dataset.mcpServer = name;
      const label = [name, str(server.transport), server.enabled ? tr("启用", "Enabled") : tr("停用", "Disabled")].join(" · ");
      const submit = (question: string, input: Wire) => {
        const warning = input.action === "mcpReconnect"
          ? tr("将立即重连，会启动本机进程或连接网络。", "Reconnect now. This can start a process or contact a network service.")
          : tr("将修改个人设置。下次加载时，Pi 可能运行本机进程、联网或将工具提供给模型。", "Updates personal settings. On the next load Pi may run a local process, contact a service or expose tools to the model.");
        if (window.confirm([question, label, warning].join("\n"))) { void load({ ...target, ...input }); return true; }
        return false;
      };
      const toggle = button(server.enabled ? tr("停用", "Disable") : tr("启用", "Enable"), () =>
        submit(server.enabled ? tr("停用服务？", "Disable server?") : tr("启用服务？", "Enable server?"),
          { action: "mcpSet", enabled: !server.enabled }), "button--quiet small");
      toggle.disabled = !!data.skipped;
      const row = el("div", "row");
      row.append(toggle);
      if (data.runtime === "verified" && !data.skipped && server.transport === "http") {
        row.append(button(tr("登录或退出", "Sign in or out"), () => void authorize(name, str(data.revision)), "button--quiet small"));
      }
      const live = current.find(item => item.name === name);
      if (data.runtime === "verified" && !data.skipped && server.enabled && live && live.status !== "disabled" && live.exposure === server.exposure) {
        row.append(button(tr("重连", "Reconnect"), () => submit(tr("重新连接服务？", "Reconnect server?"), { action: "mcpReconnect" }), "button--quiet small"));
      }
      const select = el("select");
      for (const [id, title] of exposure) select.append(option(title, id));
      select.disabled = !!data.skipped;
      select.value = str(server.exposure);
      select.addEventListener("change", () => {
        if (!submit(tr("更改默认工具可见性？", "Change default tool exposure?") + "\n" +
          exposure.get(str(server.exposure)) + " → " + exposure.get(select.value), { action: "mcpSet", exposure: select.value })) select.value = str(server.exposure);
      });
      main.append(el("strong", "small break", label), row, field(tr("默认工具可见性", "Default tool exposure"), select));
      if (server.overrides) main.append(el("p", "small muted", tr("保留的单独工具规则数 ", "Preserved tool overrides ") + server.overrides));
      servers.append(main);
    }
    if (servers.childElementCount) area.append(servers);
  }

  async function load(input: Wire = { action: "mcpRead" }) {
    if (!panel.isConnected || body.disabled) return;
    panel.dataset.editing = "";
    body.disabled = true;
    status.classList.remove("error");
    notice(status, tr("正在核对 MCP…", "Checking MCP…"));
    try {
      const data = await actions.request(input);
      if (!panel.isConnected) return;
      render(data);
      loaded = true;
      notice(status, data.reconnected ? tr("已确认连接。", "Connection confirmed.") :
        input.action === "mcpSet" ? tr("已保存。新会话或手动重载后生效。", "Saved. Applies to new sessions or after a manual reload.") : "");
    } catch (error) {
      area.replaceChildren();
      status.classList.add("error");
      const code = error instanceof RequestError && error.code;
      notice(status, code === "mcp_unconfirmed" ? tr("未确认连接，请刷新核对。", "Connection not confirmed. Refresh and review.")
        : code === "mcp_conflict" || code === "mcp_source_changed" ? tr("服务或设置已变化，请刷新后核对。", "Servers or settings changed. Refresh and review.")
        : code === "session_busy" || code === "scope_busy" ? tr("请等当前操作结束后刷新。", "Wait for the current operation to finish, then refresh.")
        : tr("无法读取 MCP。请核对官方 npm 版 Pi 1.8.0、Node.js 及个人 mcp.json 的权限和格式。", "Cannot verify MCP. Check npm Pi 1.8.0, Node.js and your personal mcp.json permissions and format."));
    } finally {
      body.disabled = false;
      if (!panel.open) delete panel.dataset.editing;
    }
  }
  panel.addEventListener("toggle", () => {
    if (panel.open && !loaded) void load();
    if (!panel.open && !body.disabled) { loaded = false; delete panel.dataset.editing; }
  });
  return panel;
}
