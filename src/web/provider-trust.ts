import { RequestError } from "./api.ts";
import { button, el, notice, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

export function trustControl(state: Wire, { cwd, request }: PanelActions) {
  const known = state.bridge && typeof state.trusted === "boolean";
  const label = !known ? tr("Pi 尚未报告项目信任状态。", "Pi has not reported project trust.")
    : state.trusted ? tr("当前会话已信任此项目。", "This session trusts the project.")
    : tr("当前会话未信任此项目。", "This session does not trust the project.");
  const panel = section("trust", tr("项目信任", "Project trust"), el("p", "path small", cwd), el("strong", "small", label));
  const area = panel.querySelector(".fold-body")!;
  if (!state.packageLocal || !known) {
    area.append(el("p", "small muted", tr("管理信任需要前台启动的本机直连工作台、已指定的 Pi 目录和已加载的 Web 扩展。",
      "To change trust, connect directly to the foreground workbench with a Pi directory and the Web extension loaded.")));
    return panel;
  }
  const body = el("fieldset", "stack stack--tight");
  const status = el("p", "small break");
  status.setAttribute("role", "status");
  const controls = el("div", "stack stack--tight");
  const scope = tr("只写当前目录的记录。子目录可继承此决定。下次启动 Pi 时生效，启动参数和扩展仍可覆盖。",
    "Saves a decision for this directory. Subdirectories may inherit it. Applies on the next Pi start unless overridden by flags or extensions.");
  const risk = tr("信任后 Pi 可执行项目扩展、安装依赖并连接 MCP 服务。", "Trust allows Pi to execute project extensions, install dependencies and connect to MCP services.");
  body.append(el("p", "small muted", scope), el("p", "small", risk), button(tr("刷新信任记录", "Refresh trust"), () => void load()), status, controls);
  area.append(body);
  let loaded = false;

  function render(data: Wire) {
    const saved = data.saved === null ? tr("没有保存的决定", "No saved decision")
      : (data.inherited ? tr("继承父目录", "Inherited") : tr("当前目录", "Saved here")) +
        (data.saved ? tr(" · 信任", " · Trusted") : tr(" · 不信任", " · Not trusted"));
    controls.replaceChildren(el("strong", "small", saved));
    const apply = (trusted: boolean) => {
      const action = trusted ? tr("将此目录设为可信？", "Trust this directory?") : tr("将此目录设为不信任？", "Do not trust this directory?");
      const consequence = trusted ? risk : tr("这会覆盖父目录的信任决定。已运行的扩展不会自动停止。",
        "This overrides inherited trust. Extensions that are already running will not stop automatically.");
      if (window.confirm([action, cwd, saved, scope, consequence].join("\n"))) {
        void load({ action: "trustSet", cwd, revision: data.revision, confirmed: true, trusted,
          receipt: trusted ? data.allow : data.deny });
      }
    };
    if (data.saved !== false || data.inherited) controls.append(button(tr("保存不信任", "Do not trust"), () => apply(false)));
    if (data.saved !== true || data.inherited) {
      const checked = el("input");
      checked.type = "checkbox";
      checked.autocomplete = "off";
      const label = el("label", "row small break");
      label.append(checked, el("span", "", tr("我已审查此目录的设置与代码", "I reviewed this directory’s settings and code")));
      const allow = button(tr("保存信任", "Trust directory"), () => { if (checked.checked) apply(true); }, "button--danger");
      allow.disabled = true;
      checked.addEventListener("change", () => { allow.disabled = !checked.checked; });
      controls.append(label, allow);
    }
  }
  async function load(input: Wire = { action: "trustRead", cwd }) {
    if (!panel.isConnected || body.disabled) return;
    body.disabled = true;
    panel.dataset.editing = "";
    status.classList.remove("error");
    notice(status, tr("正在核对信任记录…", "Checking trust…"));
    try {
      const data = await request(input);
      if (!panel.isConnected) return;
      render(data);
      loaded = true;
      notice(status, input.action === "trustSet" ? tr("已保存。当前会话保持原状。", "Saved. The current session is unchanged.") : "");
    } catch (error) {
      controls.replaceChildren();
      status.classList.add("error");
      const code = error instanceof RequestError && error.code;
      notice(status, code === "trust_conflict" ? tr("确认已过期，或目录与设置已变化。请刷新核对。", "Review expired or directory or settings changed. Refresh and review.")
        : code === "session_busy" || code === "scope_busy" ? tr("请等当前操作结束后刷新。", "Wait for the current operation to finish, then refresh.")
        : tr("无法核验目录或信任记录。请检查官方 npm 版 Pi 1.8.0、Node.js 与路径权限。根目录、个人主目录及 Pi 配置目录请在本机 Pi 中管理。",
          "Cannot verify this directory or its trust record. Check npm Pi 1.8.0, Node.js and permissions. Manage root, home and Pi configuration directories in local Pi."));
    } finally {
      body.disabled = false;
      if (!panel.open) delete panel.dataset.editing;
    }
  }
  panel.addEventListener("toggle", () => {
    if (panel.open && !loaded) void load();
    if (!panel.open && !body.disabled) { loaded = false; controls.replaceChildren(); delete panel.dataset.editing; }
  });
  return panel;
}
