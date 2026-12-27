import { sessionPath, type Api } from "./api.ts";
import { byId, button, el, errorText, field, fold, notice, object, option, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { sessionDownloadBase } from "./path-download.ts";

export type PanelActions = {
  cwd: string;
  save: (settings: Wire) => void;
  run: (action: string, fields?: Wire) => void;
  request: (input: Wire | File) => Promise<Wire>;
  draft: (text: string, prefix?: boolean) => void;
};

export function choice(label: string, name: string, current: string, options: readonly (readonly [string, string])[]) {
  const select = el("select");
  select.name = name;
  if (!options.some(([id]) => id === current)) {
    const fallback = option(current || tr("未报告", "Not reported"), current);
    fallback.disabled = true;
    select.append(fallback);
  }
  for (const [id, title] of options) select.append(option(title, id));
  select.value = current;
  return field(label, select);
}

export function section(key: string, label: string, ...content: HTMLElement[]) {
  const node = fold(label, ...content);
  node.classList.add("metric-breakdown");
  node.dataset.panel = key;
  return node;
}

export function bindProviderPanel(api: Api, providerControls: (state: Wire, actions: PanelActions) => HTMLElement[]) {
  const panel = byId("provider-panel", HTMLElement);
  const body = el("fieldset", "stack stack--tight");
  const status = el("p", "small muted");
  status.setAttribute("role", "status");
  const receipt = el("div", "stack stack--tight");
  const refresh = button(tr("刷新", "Refresh"), () => void load(), "button--quiet small");
  panel.querySelector("header")!.append(refresh);
  panel.append(status, receipt, body);
  let active: { id: string; cwd: string; changed: () => void; draft: (text: string, prefix?: boolean) => void;
    abort: AbortController; pending: Set<Promise<Wire>> } | undefined;
  let read: AbortController | undefined;
  let poll: number | undefined;
  let focusPanel: string | undefined;

  function report(message: string, error = false) {
    status.classList.toggle("error", error);
    notice(status, message);
  }

  async function load(endpoint?: "settings" | "actions", input?: Wire) {
    const owner = active;
    if (!owner || refresh.disabled) return;
    clearTimeout(poll);
    const path = sessionPath(owner.id) + "/provider";
    const opened = new Set([...body.querySelectorAll<HTMLDetailsElement>("details[open]")].map(item => item.dataset.panel));
    const focused = document.activeElement;
    const fieldName = focused instanceof HTMLInputElement || focused instanceof HTMLSelectElement ? focused.name : "";
    const shouldFocus = body.contains(focused);
    refresh.disabled = body.disabled = true;
    body.setAttribute("aria-busy", "true");
    receipt.replaceChildren();
    report(endpoint ? tr("操作中…", "Working…") : tr("正在读取设置…", "Loading settings…"));
    let confirmed = false;
    try {
      if (endpoint) {
        // Expanding MCP starts a built-in Pi command. Finish that request
        // before sending a confirmed shell or settings action on this session.
        if (owner.pending.size) await Promise.allSettled(owner.pending);
        if (active !== owner) return;
        const result = await api.request(path + "-" + endpoint, input, AbortSignal.timeout(100_000));
        confirmed = true;
        if (active !== owner) return;
        owner.changed();
        if (str(result.path)) {
          const file = el("a", "break", tr("下载导出的 HTML", "Download exported HTML"));
          file.href = sessionDownloadBase("web", owner.id) + "?" + new URLSearchParams({ path: str(result.path) });
          file.download = "session.html";
          receipt.append(file, el("p", "path small muted", str(result.path)));
        }
      }
      read = new AbortController();
      const state = await api.request(path, undefined, AbortSignal.any([read.signal, AbortSignal.timeout(40_000)]));
      if (active !== owner) return;
      const actions: PanelActions = {
        cwd: owner.cwd,
        save: data => void load("settings", data),
        run: (action, fields) => void load("actions", { action, ...fields }),
        request: input => {
          const pending = api.request(path + (input instanceof File || "ticket" in input ? "-journal" : "-actions"), input,
            AbortSignal.any([owner.abort.signal, AbortSignal.timeout(65_000)]));
          owner.pending.add(pending);
          return pending.finally(() => owner.pending.delete(pending));
        },
        draft: owner.draft,
      };
      const sections = providerControls(state, actions);
      if (object(object(state.shell).current).running) {
        poll = window.setTimeout(() => { if (active === owner) void load(); }, 1400);
      }
      const firstLoad = !body.childElementCount;
      // Background snapshots must not discard uploads or outstanding profile changes.
      const editing = new Map([...body.querySelectorAll<HTMLElement>("[data-panel][data-editing]")]
        .map(part => [part.dataset.panel, part]));
      body.replaceChildren(...sections.map(part => editing.get(part.dataset.panel) ?? part));
      if (focusPanel === "packageThemes") {
        focusPanel = "packages";
        const filter = body.querySelector<HTMLSelectElement>('select[name="package-kind"]');
        if (filter) {
          body.querySelector<HTMLInputElement>('input[name="package-search"]')!.value = "";
          filter.value = "themes";
          filter.dispatchEvent(new Event("change"));
        }
      }
      for (const part of body.querySelectorAll<HTMLDetailsElement>("details")) {
        part.open = opened.has(part.dataset.panel) || Boolean(focusPanel && (focusPanel === part.dataset.panel || part.querySelector('[data-panel="' + CSS.escape(focusPanel) + '"]')))
          || (firstLoad && !focusPanel && part === body.querySelector("details"));
      }
      report(confirmed ? tr("操作已确认。", "Confirmed.") : "");
    } catch (error) {
      if (active !== owner) return;
      report((confirmed ? tr("操作已确认，刷新失败。", "Confirmed. Refresh failed. ") : "") + errorText(error), true);
    } finally {
      if (active === owner) {
        read = undefined;
        refresh.disabled = body.disabled = false;
        body.removeAttribute("aria-busy");
        const section = [...body.querySelectorAll<HTMLDetailsElement>("details")].find(part => part.dataset.panel === focusPanel);
        if (section) section.querySelector("summary")?.focus();
        else if (shouldFocus) (fieldName ? [...body.querySelectorAll<HTMLElement>("[name]")].find(node => node.getAttribute("name") === fieldName) ?? refresh : refresh).focus({ preventScroll: true });
        focusPanel = undefined;
      }
    }
  }

  function reset() {
    clearTimeout(poll);
    active?.abort.abort();
    active = undefined;
    read?.abort();
    read = undefined;
    refresh.disabled = body.disabled = false;
    receipt.replaceChildren();
    body.replaceChildren();
    panel.hidden = true;
  }
  function show(id: string, cwd: string, changed: () => void, draft: (text: string, prefix?: boolean) => void, target?: string, reload = false) {
    if (active?.id === id) {
      if (target || (reload && !body.contains(document.activeElement))) {
        focusPanel = target;
        void load();
      }
      return;
    }
    reset();
    active = { id, cwd, changed, draft, abort: new AbortController(), pending: new Set() };
    focusPanel = target;
    panel.hidden = false;
    void load();
  }
  return { show, reset };
}
