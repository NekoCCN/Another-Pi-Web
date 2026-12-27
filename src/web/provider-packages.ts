import { RequestError } from "./api.ts";
import { button, el, field, list, notice, object, option, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";
import { palettePreview, piPalette, verifiedPalette } from "./pi-palette.ts";
import type { PeerPalette } from "../../native/web-pi-palette.mjs";

const labels = new Map([
  ["extensions", tr("扩展", "Extensions")], ["skills", tr("技能", "Skills")],
  ["prompts", tr("提示模板", "Prompt templates")], ["themes", tr("主题", "Themes")],
]);
const issues = new Map([
  ["missing", tr("本机 Pi 目录中找不到此包。", "Not installed in this Pi directory.")],
  ["blocked", tr("部分路径、权限或清单无法安全核验。", "Some paths, permissions or manifests could not be verified.")],
  ["version", tr("安装版本与设置不符。", "Installed version does not match settings.")],
  ["unsupported", tr("单文件包请在本机 Pi 中管理。", "Manage single-file packages in local Pi.")],
]);

export function packageControls(state: Wire, actions: PanelActions) {
  const title = tr("Pi 扩展包与资源", "Pi packages and resources");
  if (!state.packageLocal) return section("packages", title, el("p", "small muted", tr(
    "请从前台启动工作台，指定 Pi 目录并通过本机直连管理扩展包。",
    "Start the workbench in the foreground with a Pi directory and connect directly from this machine.")));
  const body = el("fieldset", "stack stack--tight");
  const panel = section("packages", title, body);
  const area = el("div", "provider-list stack stack--tight");
  const status = el("p", "small break");
  status.setAttribute("role", "status");
  const count = el("p", "small muted");
  const search = el("input");
  search.type = "search";
  search.name = "package-search";
  search.placeholder = tr("按来源或路径搜索", "Search by source or path");
  search.setAttribute("aria-label", search.placeholder);
  const kind = el("select");
  kind.name = "package-kind";
  kind.append(option(tr("全部资源", "All resources"), ""));
  for (const [key, name] of labels) kind.append(option(name, key));
  const reload = button(tr("刷新包清单", "Refresh packages"), () => void load());
  const intro = tr("管理个人设置，保存不会自动重载。可注册 Pi 个人目录中 packages/ 下的本地包，再逐项启用。下载和更新请使用本机 Pi。",
    "Personal settings only. Register local packages from packages/ in the Pi profile, then enable individual resources. No automatic reload. Use Pi for downloads and updates.");
  body.append(el("p", "small muted", intro), reload, search, field(tr("类型", "Type"), kind), count, status, area);
  let groups: Wire[] = [], revision = "", loaded = false;
  const partial = el("p", "small muted");
  body.append(partial);

  function themeAction(row: Wire, line: HTMLElement) {
    const result = el("div", "stack stack--tight");
    result.hidden = true;
    const preview = button(tr("预览配色", "Preview colors"), () => {
      if (result.hidden) void read();
      else { result.hidden = true; result.replaceChildren(); preview.setAttribute("aria-expanded", "false"); }
    }, "button--quiet small");
    preview.dataset.packagePalette = str(row.path);
    preview.setAttribute("aria-label", preview.textContent + " " + str(row.path));
    preview.setAttribute("aria-expanded", "false");
    line.append(preview);
    area.append(result);
    async function read(expected?: PeerPalette) {
      if (body.disabled || !panel.open || !result.isConnected) return;
      const message = el("p", "small muted break", tr("正在核对主题…", "Checking theme…"));
      message.setAttribute("role", "status");
      body.disabled = true;
      preview.setAttribute("aria-expanded", "true");
      result.hidden = false;
      result.replaceChildren(message);
      try {
        const data = await actions.request({ action: "packagesRead", themeId: row.id });
        if (!panel.open || !result.isConnected) return;
        const item = object(data.preview);
        const palette = verifiedPalette(item.palette);
        if (data.revision !== revision || item.id !== row.id ||
            expected && JSON.stringify(expected) !== JSON.stringify(palette)) throw new Error();
        if (!palette) {
          notice(message, tr("无法转换这个主题，请检查 Pi 主题格式与大小。", "Cannot convert this theme. Check its format and size."));
        } else if (expected) {
          notice(message, piPalette().apply(palette)
            ? tr("已应用。可在「外观与语言」中恢复内置配色。", "Applied. Reset in Appearance and language.")
            : tr("浏览器无法保存，配色仅在本页生效。", "Storage unavailable. Palette applied to this page only."));
        } else {
          notice(message, tr("明暗预览为 Web 近似配色。仅保存在此浏览器，不影响 Pi 终端设置。",
            "Approximate Web colors for this browser only. Pi terminal settings stay unchanged."));
          const apply = button(tr("应用到此浏览器", "Apply to this browser"), () => void read(palette), "button--primary small");
          apply.dataset.applyPalette = "";
          result.append(palettePreview(palette), apply);
        }
      } catch {
        notice(message, tr("无法核对主题，请刷新包清单后重试。", "Cannot verify this theme. Refresh packages and try again."));
      } finally {
        body.disabled = false;
        if (!panel.open) delete panel.dataset.editing;
        else if (!loaded && panel.isConnected) void load();
        else if (result.isConnected) {
          result.scrollIntoView({ block: "nearest" });
          (result.querySelector("button") ?? preview).focus({ preventScroll: true });
        }
      }
    }
  }

  function render() {
    area.replaceChildren();
    const query = search.value.trim().toLowerCase();
    let total = 0, enabled = 0;
    for (const group of groups) {
      const source = group.kind === "builtin" ? tr("Pi 内置", "Built into Pi")
        : group.kind === "profile" ? tr("个人目录", "Personal directory") : str(group.source);
      const name = source + (group.version ? " · " + str(group.version) : "");
      const match = name.toLowerCase().includes(query);
      const resources = list(group.resources).map(object).filter(row =>
        (!kind.value || row.kind === kind.value) && (match || str(row.path).toLowerCase().includes(query)));
      if (!resources.length && (!match || kind.value || group.kind === "profile")) continue;
      const heading = el("h4", "small break", name + (group.filtered ? tr(" · 有过滤规则", " · Filtered") : ""));
      area.append(heading);
      const link = object(group.registration);
      if (link.id) {
        const label = link.registered ? tr("移除注册", "Unregister") : tr("注册本地包", "Register local package");
        const control = button(label, () => {
          const note = link.registered
            ? tr("从个人设置移除这个包及其过滤规则，保留原目录和文件。当前会话已加载的代码不会立即停止。",
              "Remove this package and its filters from personal settings. Files stay on disk. Already loaded code keeps running in this session.")
            : tr("仅注册到个人配置，所有资源初始停用。启用扩展后，Pi 在启动或重载时可能运行代码，请先检查包的来源。",
              "Register with all resources disabled. Enabled extensions may run code on startup or reload. Check the package source first.");
          if (confirm([label, name, note].join("\n"))) void load({ id: link.id, enabled: link.registered, registration: true });
        });
        control.dataset.packageRegistration = source;
        control.setAttribute("aria-label", label + " " + name);
        area.append(control);
      }
      const issue = issues.get(str(group.status));
      if (issue) area.append(el("p", "small muted", issue));
      else if (!resources.length) area.append(el("p", "small muted", tr("未发现可管理的资源。", "No manageable resources found.")));
      for (const row of resources) {
        if (link.registered === false) {
          area.append(el("p", "small muted break", labels.get(str(row.kind)) + " · " + str(row.path)));
          continue;
        }
        total++;
        if (row.enabled) enabled++;
        const path = str(row.path);
        const toggle = button(row.enabled ? tr("停用", "Disable") : tr("启用", "Enable"), () => {
          const question = row.enabled ? tr("停用此资源？", "Disable this resource?") : tr("启用此资源？", "Enable this resource?");
          const caution = tr("将修改个人 Pi 设置，影响新会话及下次重载。扩展可以执行本机代码，请仅启用可信资源。",
            "Changes personal Pi settings for new sessions and the next reload. Extensions can run local code. Only enable trusted resources.");
          if (window.confirm([question, name, path, caution].join("\n"))) void load(row);
        }, "button--quiet small");
        toggle.disabled = row.editable !== true;
        toggle.dataset.packageResource = path;
        toggle.setAttribute("aria-label", toggle.textContent + " " + name + " " + path);
        const line = el("div", "row small");
        line.append(el("span", "break", labels.get(str(row.kind)) + " · " +
          (row.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled"))), toggle);
        area.append(el("p", "small break", path), line);
        if (row.kind === "themes" && row.enabled && row.editable) themeAction(row, line);
      }
    }
    count.textContent = tr("已启用 ", "Enabled ") + enabled + " / " + total;
    if (!area.childElementCount) area.append(el("p", "small muted", kind.value === "themes" && !query
      ? tr("没有可用主题。请在 Pi 个人目录的 themes/ 中放置静态 JSON 主题，或注册含主题的包后刷新。",
        "No themes found. Add a static JSON theme under themes/ in your Pi profile or register a theme package, then refresh.")
      : tr("没有匹配项。", "No matching items.")));
  }

  async function load(change?: Wire) {
    if (body.disabled || !panel.isConnected) return;
    panel.dataset.editing = "";
    body.disabled = true;
    status.classList.remove("error");
    notice(status, change ? tr("正在保存…", "Saving…") : tr("正在核对本机包…", "Checking installed packages…"));
    try {
      const data = await actions.request(change
        ? { action: "packageSet", revision, id: change.id, enabled: !change.enabled, registration: change.registration, confirmed: true }
        : { action: "packagesRead" });
      if (!panel.isConnected) return;
      groups = list(data.groups).map(object);
      revision = str(data.revision);
      loaded = true;
      render();
      notice(partial, data.partial ? tr("已跳过目录外、链接或无法核验的内容。", "Skipped external, linked or unverifiable content.") : "");
      notice(status, change ? tr("已保存。新会话或手动重载后生效。", "Saved. Applies to new sessions or after a manual reload.") : "");
    } catch (error) {
      revision = "";
      area.replaceChildren();
      groups = [];
      notice(count);
      notice(partial);
      status.classList.add("error");
      const code = error instanceof RequestError && error.code;
      notice(status, code === "package_conflict"
        ? tr("资源已变化或规则会影响其他资源，请刷新后核对。", "Resources changed or this rule affects other resources. Refresh and review.")
        : code === "session_busy" || code === "scope_busy"
        ? tr("请等当前操作结束后刷新。", "Wait for the current operation to finish, then refresh.")
        : tr("无法核验本机包。请检查官方 npm 版 Pi 1.8.0、Node.js 和个人设置权限，再刷新核对。",
          "Cannot verify packages. Check the official Pi 1.8.0 npm installation, Node.js and personal settings permissions, then refresh."));
    } finally {
      body.disabled = false;
      if (!panel.open) delete panel.dataset.editing;
    }
  }
  panel.addEventListener("toggle", () => {
    if (panel.open && !loaded) void load();
    if (!panel.open) {
      loaded = false;
      area.replaceChildren();
      if (!body.disabled) delete panel.dataset.editing;
    }
  });
  search.addEventListener("input", render);
  kind.addEventListener("change", render);
  return panel;
}
