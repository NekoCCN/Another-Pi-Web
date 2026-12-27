import type { Api } from "./api.ts";
import { el, field, list, notice, object, option, str } from "./dom.ts";
import { tr } from "./locale.ts";
import { prose } from "./markdown.ts";

export function openChangelog(api: Api, dialog: HTMLDialogElement) {
  if (dialog.open) return;
  const host = dialog.querySelector<HTMLElement>(".changelog-body")!;
  const select = el("select");
  const status = el("p", "small muted");
  status.setAttribute("role", "status");
  const entry = el("article", "prose");
  entry.tabIndex = 0;
  const link = el("a", "small", tr("查看 Pi 官方更新日志", "View Pi's official changelog"));
  link.href = "https://pi.dev/changelog";
  link.rel = "noopener noreferrer";
  link.target = "_blank";
  const picker = field(tr("版本", "Version"), select);
  picker.hidden = true;
  host.replaceChildren(picker, status, entry, link);
  const controller = new AbortController();
  async function show(version?: string) {
    notice(status, tr("正在读取本机 Pi 包…", "Reading the installed Pi package…"));
    select.disabled = true;
    try {
      const data = await api.request("/api/pi-changelog" + (version ? "?version=" + encodeURIComponent(version) : ""),
        undefined, controller.signal);
      if (controller.signal.aborted || !dialog.open) return;
      select.replaceChildren(...list(data.versions).map(value => {
        const { id, date } = object(value);
        return option([id, date, id === data.installed && tr("已安装", "Installed")].filter(Boolean).join(" · "), str(id));
      }));
      select.value = str(data.version);
      picker.hidden = false;
      prose(str(data.body), entry);
      entry.scrollTop = 0;
      notice(status);
    } catch {
      if (!controller.signal.aborted) {
        prose("", entry);
        notice(status, tr("当前安装没有可核对的版本记录，可查看官方日志。", "Local release notes unavailable. See the official changelog."));
      }
    } finally { select.disabled = false; }
  }
  select.onchange = () => void show(select.value);
  dialog.addEventListener("close", () => {
    controller.abort();
    if (!dialog.open) host.replaceChildren();
  }, { once: true });
  dialog.showModal();
  void show();
}
