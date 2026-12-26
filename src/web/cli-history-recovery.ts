import type { Api } from "./api.ts";
import { historyTime } from "./cli-history-tree.ts";
import { byId, button, el, list, notice, object, str } from "./dom.ts";
import { tr } from "./locale.ts";

const base = "/api/session-overview/";
const opaque = /^[a-f0-9]{64}$/u;
const manual = () => tr("此记录需要在本机手动恢复。", "Restore this backup manually on the host.");

function message(status: string) {
  switch (status) {
    case "restored": return tr("已恢复，备份仍保留。", "Restored. The backup is still available.");
    case "conflict": return tr("已存在同名文件或相同会话，未覆盖。", "The file or session already exists. Nothing was replaced.");
    case "stale": return tr("记录已变化，请刷新。", "This record changed. Refresh the list.");
    case "in_use": return tr("会话正在使用，请先关闭它。", "Close the active session before restoring.");
    case "unsafe": return tr("目录或文件校验未通过，请检查本机记录。", "Check the original folders and backup file.");
    case "unverified": return tr("无法核实会话占用或目录状态，请稍后重试。", "Session or folder status could not be verified. Try again.");
    case "unsupported": return manual();
    case "failed": return tr("恢复失败，请检查磁盘空间和目录权限。", "Check available disk space and folder permissions.");
    default: return tr("无法确认结果，请刷新后检查原会话目录。", "Refresh and check the original session folder to confirm the result.");
  }
}

export function bindHistoryRecovery(api: Api, updated: () => void) {
  const box = (id: string) => byId("session-overview-" + id, HTMLElement);
  const btn = (id: string) => byId("session-overview-" + id, HTMLButtonElement);
  const launcher = btn("removed"), back = btn("removed-back"), refresh = btn("removed-refresh"), more = btn("removed-more");
  const dialog = byId("session-overview-removed-dialog", HTMLDialogElement);
  const confirm = byId("session-overview-restore-confirm", HTMLDialogElement);
  const cancel = btn("restore-cancel"), apply = btn("restore-apply");
  const entries = box("removed-list"), status = box("removed-status");
  let next: string | undefined;
  let request: AbortController | undefined;
  let selected: { id: string; restore: HTMLButtonElement; outcome: HTMLElement } | undefined;
  let writing = false, changed = false;
  const buttons = new Set<HTMLButtonElement>();

  function controls(busy: boolean) {
    back.disabled = writing;
    more.disabled = refresh.disabled = busy;
    for (const row of buttons) row.disabled = busy;
  }

  async function load(cursor?: string) {
    if (writing) return;
    request?.abort();
    const { signal } = request = new AbortController();
    if (!cursor) {
      buttons.clear();
      entries.replaceChildren();
      more.hidden = true;
      next = undefined;
    }
    controls(true);
    notice(status, tr("正在读取备份…", "Loading backups…"));
    try {
      const data = await api.request(base + "removed" + (cursor ? "?cursor=" + cursor : ""), undefined, signal);
      if (signal.aborted) return;
      for (const item of list(data.sessions).map(object)) {
        const id = str(item.id), cwd = str(item.cwd), name = str(item.name);
        if (!opaque.test(id) || !cwd || !name) continue;
        const row = el("li", "subpanel stack stack--tight session-overview-name");
        const removed = historyTime(Number(item.removedAt));
        const updated = historyTime(Number(item.updatedAt));
        const time = tr(`移除于 ${removed} · 更新于 ${updated}`, `Removed ${removed} · Updated ${updated}`);
        const outcome = el("span", "small");
        outcome.setAttribute("role", "status");
        const actions = el("div", "row");
        if (item.state === "ready") {
          const restore = button(tr("恢复", "Restore"), () => {
            selected = { id, restore, outcome };
            box("restore-name").textContent = name + " · " + cwd + " · " + time;
            confirm.showModal();
            cancel.focus();
          });
          restore.setAttribute("aria-haspopup", "dialog");
          restore.setAttribute("aria-label", tr("恢复 " + name, "Restore " + name));
          buttons.add(restore);
          actions.append(restore);
        } else notice(outcome, item.state === "conflict" ? message("conflict") : manual());
        actions.append(outcome);
        row.append(el("strong", "", name), el("span", "small muted", cwd), el("span", "small muted", time), actions);
        entries.append(row);
      }
      next = opaque.test(str(data.nextCursor)) ? str(data.nextCursor) : undefined;
      more.hidden = !next;
      notice(status, data.truncated ? tr("仅列出部分备份。", "Some backups are outside the listing limit.") :
        entries.childElementCount ? "" : tr("没有可显示的备份。", "No backups to show."));
    } catch {
      if (!signal.aborted) notice(status, tr("无法读取备份，请刷新。", "Unable to load backups. Refresh to retry."));
    } finally { if (!signal.aborted) controls(false); }
  }

  async function restore() {
    if (writing || !selected || !confirm.open) return;
    const row = selected;
    writing = true;
    controls(true);
    confirm.close();
    notice(row.outcome, tr("正在恢复…", "Restoring…"));
    let result = "outcome_unknown";
    try {
      const reply = await api.request(base + "restore", { id: row.id, confirm: true }, AbortSignal.timeout(90_000));
      result = str(reply.status);
    } catch { /* Confirm the outcome from disk on refresh, never auto-retry. */ }
    if (result === "restored" || result === "outcome_unknown") changed = true;
    if (["restored", "conflict", "stale", "unsafe", "unsupported", "outcome_unknown"].includes(result)) buttons.delete(row.restore);
    notice(row.outcome, message(result));
    row.outcome.dataset.status = result;
    writing = false;
    controls(false);
    if (row.restore.disabled) {
      row.outcome.tabIndex = -1;
      row.outcome.focus({ preventScroll: true });
    } else row.restore.focus({ preventScroll: true });
  }

  launcher.addEventListener("click", () => { dialog.showModal(); void load(); });
  refresh.addEventListener("click", () => void load());
  more.addEventListener("click", () => { if (next) void load(next); });
  cancel.addEventListener("click", () => confirm.close());
  apply.addEventListener("click", () => void restore());
  confirm.addEventListener("close", () => { if (!writing) selected?.restore.focus(); selected = undefined; });
  back.addEventListener("click", () => { if (!writing) dialog.close(); });
  dialog.addEventListener("cancel", event => { if (writing) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    request?.abort();
    entries.replaceChildren();
    buttons.clear();
    launcher.focus();
    if (changed) { changed = false; updated(); }
  });
  return launcher;
}
