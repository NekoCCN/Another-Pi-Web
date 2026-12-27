import { RequestError } from "./api.ts";
import { button, el, list, notice, object, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section } from "./provider-panel.ts";
import type { ScopeControl } from "../provider/controls.ts";

type Model = { provider: string; id: string };
type Pins = { getPins: () => (Model | undefined)[]; pin: (models: Model[]) => void };
type Item = Extract<ScopeControl, { action: "scopeSet" }>["items"][number];
const ref = (model: Model) => model.provider + "/" + model.id;
const note = (text: string) => el("p", "small muted break", text);

export function scopePanel(config: Wire, pins: Pins, signal: AbortSignal, request: (input: Wire) => Promise<Wire>) {
  const active = list(config.scopedModels).map(value => {
    const row = object(value);
    return { provider: str(row.provider), id: str(row.id), level: str(row.thinkingLevel) };
  });
  const current = el("div", "stack stack--tight");
  current.append(el("h4", "", tr("本会话实际范围", "Current session scope")));
  if (!Array.isArray(config.scopedModels)) {
    current.append(note(tr("Pi 未报告完整的轮换范围。", "Pi did not report a complete scope.")));
  } else if (!active.length) current.append(note(tr("全部可用模型", "All available models")));
  else {
    const order = el("ol", "small break");
    for (const model of active) order.append(el("li", "", ref(model) + (model.level ? " · " + model.level : "")));
    const copy = button(tr("按此顺序固定", "Pin in this order"), () => {
      if (confirm(tr("替换浏览器的固定列表？仅复制模型顺序，不复制思考档。",
        "Replace this browser’s pins? Only the model order is copied. Thinking levels stay in Pi."))) pins.pin(active);
    }, "small");
    copy.dataset.scope = "pin";
    current.append(order, copy);
  }

  const status = note("");
  status.setAttribute("role", "status");
  const editor = el("fieldset", "stack stack--tight");
  editor.hidden = true;
  const global = el("legend", "", tr("Pi 全局范围", "Global Pi scope"));
  const rows = el("div", "stack stack--tight");
  const actions = el("div", "row");
  const refresh = button(tr("重新读取", "Reload"), () => {
    if (!dirty() || confirm(tr("放弃未保存的模型顺序？", "Discard unsaved model changes?"))) void load(false);
  }, "small button--quiet");
  const append = button(tr("追加固定项", "Append pins"), addPins, "small");
  const clear = button(tr("改为全部可用模型", "Use all available models"), () => { items = []; render(); }, "small");
  const save = button(tr("保存到 Pi", "Save to Pi"), () => void load(true), "small button--primary");
  append.dataset.scope = "append";
  clear.dataset.scope = "clear";
  save.dataset.scope = "save";
  actions.append(append, clear, save);
  editor.append(global, note(tr("调整下方顺序，或从工作台固定列表追加模型。保留的通配符和思考档会原样保存。",
    "Reorder entries or append pinned models. Existing patterns and thinking levels are kept as shown.")), rows, actions);
  const panel = section("scoped-models", tr("Pi CLI 轮换范围", "Pi CLI model scope"), current,
    note(tr("全局设置影响共用此配置的新会话及其初始模型。当前会话不会切换，项目或启动参数可覆盖全局值。",
      "Global settings affect new sessions and their initial model. This session stays unchanged. Project and launch options may override them.")),
    editor, status, refresh);
  let revision = "", patterns: string[] = [], items: Item[] = [];
  const label = (item: Item) => typeof item === "number" ? patterns[item] : item.provider + "/" + item.modelId;
  const dirty = () => JSON.stringify(items.map(label)) !== JSON.stringify(patterns);

  function render(focus?: number) {
    rows.replaceChildren();
    if (!items.length) rows.append(note(tr("全部可用模型", "All available models")));
    for (const [i, item] of items.entries()) {
      const name = label(item);
      const row = el("div", "row row--between");
      row.tabIndex = -1;
      const controls = el("div", "row");
      for (const [offset, glyph, title] of [[-1, "↑", tr("上移", "Move up")], [1, "↓", tr("下移", "Move down")],
        [0, "×", tr("移除", "Remove")]] as const) {
        const change = button(glyph, () => {
          items.splice(i, 1);
          if (offset) items.splice(i + offset, 0, item);
          render(Math.min(i + offset, items.length - 1));
        }, "small");
        change.setAttribute("aria-label", title + " " + name);
        change.title = title;
        change.disabled = i + offset < 0 || i + offset >= items.length;
        controls.append(change);
      }
      row.append(el("bdi", "small break", (i + 1) + ". " + name), controls);
      rows.append(row);
    }
    clear.disabled = !items.length;
    save.disabled = !dirty();
    panel.toggleAttribute("data-editing", dirty());
    notice(status);
    if (focus !== undefined) (rows.querySelectorAll<HTMLElement>("[tabindex]")[focus] ?? append).focus();
  }

  function addPins() {
    const selected = pins.getPins();
    if (!selected.length || selected.includes(undefined)) {
      return notice(status, tr("请先在模型列表固定可用模型，并移除已失效的固定项。",
        "Pin available models below and remove unavailable pins first."));
    }
    const next = [...items];
    for (const model of selected) {
      if (!model) continue;
      const name = ref(model);
      const matches = (value: string) => value === name || (value.startsWith(name + ":") &&
        /^(off|minimal|low|medium|high|xhigh|max)$/u.test(value.slice(name.length + 1)));
      if (next.some(item => matches(label(item)))) continue;
      const index = patterns.findIndex(matches);
      if (!/^[\w.-]+\/[\w./:@+-]+$/u.test(name) || name.length > 256 || next.length >= 256) {
        return notice(status, tr("此列表过长或含特殊模型名，请在 Pi 中设置。", "Use Pi for longer lists or special model names."));
      }
      next.push(index < 0 ? { provider: model.provider, modelId: model.id } : index);
    }
    if (next.length === items.length) return notice(status, tr("已包含所有固定项。", "All pins are already listed."));
    items = next;
    render();
  }

  async function load(write: boolean) {
    if (signal.aborted || refresh.disabled) return;
    if (write) {
      const all = tr("全部可用模型", "All available models");
      if (!revision || !dirty() || !confirm(tr("更新共用此配置的 Pi 全局启动和轮换设置？未列出的规则将移除。",
        "Update global Pi startup and cycling settings? Omitted patterns will be removed.") +
        "\n\n" + (patterns.join("\n") || all) + "\n↓\n" + (items.map(label).join("\n") || all))) return;
    }
    refresh.disabled = editor.disabled = true;
    panel.setAttribute("data-editing", "");
    notice(status, write ? tr("正在保存…", "Saving…") : tr("正在读取全局范围…", "Reading global scope…"));
    try {
      const state = await request(write ? { action: "scopeSet", revision, confirmed: true, items } : { action: "scopeRead" });
      if (signal.aborted) return;
      if (!str(state.revision) || !Array.isArray(state.patterns)) throw new Error();
      revision = str(state.revision);
      patterns = state.patterns.map(str);
      items = patterns.map((_, index) => index);
      editor.hidden = false;
      render();
      if (write) notice(status, tr("已保存。新会话启动时读取，当前会话保持原范围。", "Saved for new sessions. This session keeps its scope."));
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof RequestError ? error.code : "";
      notice(status, code === "scope_local_only" ? tr("仅本机直连前台服务可编辑全局范围。", "Editing requires a direct local foreground server.")
        : code === "scope_conflict" ? tr("Pi 设置已改变，请重新读取。", "Pi settings changed. Reload before saving.")
        : code === "scope_busy" || code === "session_busy" ? tr("请等当前操作结束后重试。", "Retry when idle.")
        : tr("无法确认全局范围。请检查官方 npm 版 Pi 1.8.0、可用模型和配置权限。", "Could not verify global scope. Check Pi 1.8.0 from npm, available models and settings permissions."));
    } finally {
      refresh.disabled = editor.disabled = false;
      panel.toggleAttribute("data-editing", dirty());
    }
  }
  panel.addEventListener("toggle", () => { if (panel.open && !revision) void load(false); });
  return panel;
}
