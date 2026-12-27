import { sessionPath, type Api } from "./api.ts";
import { button, el, errorText, field, fold, list, object, str, type Wire } from "./dom.ts";
import { tr, uiLocale } from "./locale.ts";
import { scopePanel } from "./provider-scope.ts";

type Model = { provider: string; id: string };
type Choose = (model: Model) => Promise<boolean>;
const rotationKey = "another-pi-web-pinned-models-v1";
const keyOf = (model: Model) => JSON.stringify([model.provider, model.id]);

function readPins(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(rotationKey) ?? "[]");
    return new Set(list(saved).flatMap(value => {
      const [provider, id] = list(value);
      return typeof provider === "string" && provider && typeof id === "string" && id
        ? [keyOf({ provider, id })] : [];
    }));
  } catch { return new Set(); }
}

function rotation(models: Wire[], initial: Wire, choose: Choose, signal: AbortSignal,
  onProvider: (provider: string) => void) {
  const available = new Map<string, Model>();
  for (const row of models) {
    const model = { provider: str(row.provider), id: str(row.id) };
    if (model.id && model.provider) available.set(keyOf(model), model);
  }
  const panel = el("section", "subpanel stack stack--tight");
  const title = el("h4", "", tr("工作台模型轮换", "Workbench model cycling"));
  const current = el("p", "small break");
  current.dataset.currentModel = "";
  current.setAttribute("aria-live", "polite");
  const caption = el("p", "small muted");
  const issue = el("p", "small error");
  issue.setAttribute("role", "alert");
  issue.hidden = true;
  const bar = el("div", "row");
  const prev = button(tr("上一模型", "Previous model"), () => cycle(-1), "small");
  const next = button(tr("下一模型", "Next model"), () => cycle(1), "small");
  const clear = button(tr("清空固定列表", "Clear pins"), () => save(new Set()), "small button--quiet");
  prev.dataset.cycle = "previous";
  next.dataset.cycle = "next";
  clear.dataset.cycle = "clear";
  bar.append(prev, next, clear);
  panel.append(title, current, bar, caption, el("p", "small muted",
    tr("按固定的先后顺序轮换，未固定时使用全部可用模型。仅保存在此浏览器，不改变 Pi CLI 的轮换范围。",
      "Cycles in pin order, or through all available models when none are pinned. Saved in this browser only. Pi CLI cycling is unchanged.")), issue);
  let pins = readPins();
  let active = keyOf({ provider: str(initial.provider), id: str(initial.id) });
  let modelUpdates = 0;
  let pending = false;
  const controls = new Map<string, { pin: HTMLInputElement; item: HTMLButtonElement; order: HTMLSpanElement }>();
  const sequence = () => pins.size ? [...pins].filter(key => available.has(key)) : [...available.keys()];
  const sync = () => {
    const keys = sequence();
    const selected = available.get(active);
    if (selected) onProvider(selected.provider);
    const missing = pins.size - keys.length;
    current.hidden = !selected;
    current.textContent = selected ? tr("当前 · ", "Current · ") + selected.provider + "/" + selected.id : "";
    prev.disabled = next.disabled = pending || !keys.length || (keys.length === 1 && keys[0] === active);
    clear.disabled = pending;
    clear.hidden = !pins.size;
    caption.textContent = pins.size
      ? tr(`已固定 ${pins.size} 个模型`, `${pins.size} pinned`) +
        (missing ? tr(` · 暂不可用 ${missing} 个`, ` · ${missing} unavailable`) : "")
      : tr(`可轮换 ${keys.length} 个模型`, `${keys.length} available`);
    const orderByKey = new Map([...pins].map((key, i) => [key, i + 1]));
    for (const [key, { item, pin, order }] of controls) {
      const position = orderByKey.get(key);
      pin.checked = position !== undefined;
      order.textContent = tr("固定", "Pin") + (position ? " · " + position : "");
      pin.disabled = item.disabled = pending;
      if (key === active) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
    }
  };
  function save(updated: Set<string>) {
    try {
      if (updated.size) localStorage.setItem(rotationKey, JSON.stringify([...updated].map(key => JSON.parse(key))));
      else localStorage.removeItem(rotationKey);
      pins = updated;
      issue.hidden = true;
    } catch {
      issue.textContent = tr("浏览器未能保存固定列表。", "This browser could not save the pinned models.");
      issue.hidden = false;
    }
    sync();
  }
  async function select(model: Model) {
    if (pending || signal.aborted) return;
    const before = modelUpdates;
    pending = true;
    issue.hidden = true;
    sync();
    try {
      if (await choose(model)) {
        // Another window may already have switched again before our request returned.
        if (before === modelUpdates) active = keyOf(model);
      } else {
        issue.textContent = tr("未切换模型，请在会话空闲后重试。", "Model unchanged. Retry when the session is idle.");
        issue.hidden = false;
      }
    } catch (error) {
      issue.textContent = errorText(error);
      issue.hidden = false;
    } finally {
      pending = false;
      if (!signal.aborted) sync();
    }
  }
  function cycle(step: number) {
    const keys = sequence();
    if (!keys.length) return;
    const index = keys.indexOf(active);
    const start = index < 0 && step < 0 ? 0 : index;
    const selected = available.get(keys[(start + step + keys.length) % keys.length]);
    if (selected) void select(selected);
  }
  function row(model: Model, text: string) {
    const key = keyOf(model);
    const ref = model.provider + "/" + model.id;
    const line = el("div", "row row--between");
    const item = button(text, () => void select(model), "small break");
    item.title = model.id;
    item.setAttribute("aria-label", tr("切换到 ", "Switch to ") + ref);
    const label = el("label", "row small");
    const pin = el("input");
    pin.type = "checkbox";
    pin.setAttribute("aria-label", tr("固定模型 ", "Pin model ") + ref);
    pin.dataset.pinModel = ref;
    pin.addEventListener("change", () => {
      const updated = readPins();
      if (pin.checked) updated.add(key);
      else updated.delete(key);
      save(updated);
    });
    const order = el("span");
    label.append(pin, order);
    controls.set(key, { pin, item, order });
    line.append(item, label);
    return line;
  }
  window.addEventListener("storage", event => {
    if (!event.key || event.key === rotationKey) { pins = readPins(); sync(); }
  }, { signal });
  function syncModel(model: Model) {
    modelUpdates++;
    const key = keyOf(model);
    if (key === active || signal.aborted) return;
    active = key;
    sync();
  }
  sync();
  return { panel, row, sync, syncModel, clearRows: () => controls.clear(),
    getPins: () => [...readPins()].map(key => available.get(key)),
    pin: (models: Model[]) => save(new Set(models.map(keyOf))) };
}

const sources: Record<string, string> = {
  stored: tr("凭据库", "Credential store"), runtime: tr("运行时", "Runtime"),
  environment: tr("环境变量", "Environment"), fallback: tr("后备凭据", "Fallback"),
  models_json_key: "models.json", models_json_command: tr("配置命令", "Configured command"),
};

function providers(config: Wire, options: Wire, choose: Choose, signal: AbortSignal, query: string, request: (input: Wire) => Promise<Wire>) {
  const rows = list(config.providers).map(object).sort((a, b) =>
    Number(Boolean(b.active)) - Number(Boolean(a.active)) ||
    Number(Boolean(b.configured)) - Number(Boolean(a.configured)) || str(a.name).localeCompare(str(b.name), uiLocale));
  const models = list(options.models).map(object);
  const title = el("h3", "", tr("模型提供商", "Model providers"));
  const note = el("p", "small muted", tr("状态来自 Pi 本地配置，未向供应商验证。更改账号后请重载资源或重新打开会话。",
    "Based on local Pi settings. Reload resources or reopen the session after changing accounts."));
  const header = el("section", "subpanel stack stack--tight");
  const search = el("input");
  search.type = "search";
  search.value = query;
  search.placeholder = tr("搜索提供商或模型", "Search providers or models");
  const summary = el("p", "small muted");
  summary.setAttribute("role", "status");
  const account = button(tr("管理 Pi 账号", "Manage Pi accounts"), () => document.getElementById("account-button")?.click());
  account.setAttribute("aria-haspopup", "dialog");
  header.append(title, note, account);
  if (config.modelsError) header.append(el("p", "notice error small", tr("模型配置读取失败，请在本机核对 models.json。", "Check models.json. Pi could not read the configuration.")));
  if (!rows.length) {
    header.append(el("p", "muted", tr("未收到提供商信息。请确认 Pi 扩展已启用。", "No providers reported. Check that the Pi extension is enabled.")));
    return { content: [header], syncModel: undefined };
  }
  header.append(field(tr("查找模型", "Find a model"), search), summary);
  const headings = new Map<string, { title: HTMLElement; name: string; status: string }>();
  let activeProvider = str(rows.find(entry => entry.active)?.id);
  const cycle = rotation(models, object(config.model), choose, signal, provider => {
    if (activeProvider === provider) return;
    activeProvider = provider;
    for (const [id, { title, name, status }] of headings) {
      title.textContent = name + " · " + (id === provider ? tr("当前", "Current") : status);
    }
  });
  const group = el("div", "profile-rows stack stack--tight");
  const render = () => {
    const q = search.value.trim().toLowerCase();
    cycle.clearRows();
    headings.clear();
    const parts: HTMLDetailsElement[] = [];
    for (const entry of rows) {
      const id = str(entry.id);
      const name = str(entry.name) || id;
      const match = !q || (name + " " + id).toLowerCase().includes(q);
      const visible = models.filter(model => model.provider === id &&
        (match || (str(model.name) + " " + str(model.id)).toLowerCase().includes(q)));
      if (!match && !visible.length) continue;
      const status = entry.configured ? tr("已配置", "Configured") : tr("未配置", "Not configured");
      const source = entry.oauth ? "OAuth" : sources[str(entry.source)];
      const info = el("p", "small muted", [source, tr("可用模型", "Available models") + " " + entry.available + " / " + entry.models].filter(Boolean).join(" · "));
      const row = fold(name + " · " + (id === activeProvider ? tr("当前", "Current") : status), info);
      headings.set(id, { title: row.querySelector("summary")!, name, status });
      row.classList.add("metric-breakdown");
      row.open = q ? visible.length > 0 : id === activeProvider;
      const listNode = row.querySelector(".fold-body")!;
      for (const m of visible) {
        listNode.append(cycle.row({ provider: id, id: str(m.id) }, str(m.name) || str(m.id)));
      }
      parts.push(row);
    }
    group.replaceChildren(...parts);
    cycle.sync();
    summary.textContent = tr(parts.length + " 个提供商", parts.length + " providers");
  };
  search.addEventListener("input", render);
  render();
  return { content: [header, scopePanel(config, cycle, signal, request), cycle.panel, group], syncModel: cycle.syncModel };
}

export function createProfile(api: Api) {
  let owner: string | undefined;
  let reading: AbortController | undefined;
  let mounted: AbortController | undefined;
  let target: HTMLElement | undefined;
  let currentModel: Model | undefined;
  let updateModel: ((model: Model) => void) | undefined;
  let revealScope = false;
  function reveal(panel?: HTMLDetailsElement | null) {
    if (!panel) return;
    panel.open = true;
    panel.querySelector("summary")?.focus();
    panel.scrollIntoView({ block: "nearest" });
  }
  function syncModel(id: string, selected: Wire) {
    if (owner !== id) return;
    const provider = str(selected.provider);
    const modelId = str(selected.id);
    if (!provider || !modelId || (currentModel?.provider === provider && currentModel.id === modelId)) return;
    currentModel = { provider, id: modelId };
    updateModel?.(currentModel);
  }
  function reset() {
    mounted?.abort();
    mounted = undefined;
    reading = undefined;
    currentModel = updateModel = undefined;
    revealScope = false;
    target?.replaceChildren();
    owner = target = undefined;
  }
  function show(host: HTMLElement, id: string, options: Wire, choose: Choose, reload: boolean, openScope = false) {
    const selector = 'details[data-panel="scoped-models"]';
    const existing = host.querySelector<HTMLDetailsElement>(selector);
    if (owner === id && (reading || !reload || existing?.hasAttribute("data-editing") || host.contains(document.activeElement))) {
      if (openScope && reading) revealScope = true;
      else if (openScope) reveal(existing);
      return;
    }
    const expanded = owner === id && existing?.open;
    const query = owner === id ? host.querySelector<HTMLInputElement>('input[type="search"]')?.value ?? "" : "";
    reset();
    revealScope = openScope;
    const controller = mounted = reading = new AbortController();
    target = host;
    owner = id;
    host.replaceChildren(el("p", "small muted", tr("读取模型提供商…", "Loading model providers…")));
    void api.request(sessionPath(id) + "/provider", undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]))
      .then(config => {
        if (controller !== reading) return;
        const page = providers(config, options, choose, controller.signal, query,
          input => api.request(sessionPath(id) + "/provider-actions", input, AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)])));
        updateModel = page.syncModel;
        if (currentModel) updateModel?.(currentModel);
        host.replaceChildren(...page.content);
        const scope = host.querySelector<HTMLDetailsElement>(selector);
        if (revealScope) reveal(scope);
        else if (scope && expanded) scope.open = true;
      })
      .catch(error => { if (controller === reading) host.replaceChildren(el("p", "notice error", errorText(error))); })
      .finally(() => { if (controller === reading) reading = undefined; });
  }
  return { show, reset, syncModel };
}
