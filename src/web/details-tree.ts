import { Api, RequestError, type Action } from "./api.ts";
import { button, el, errorText, field, fold, notice, object, option, str } from "./dom.ts";
import { tr } from "./locale.ts";

type TreeNode = { id: string; parentId: string | null; type: string; role?: string; label?: string; summary?: string };
type Page = { nodes: TreeNode[]; leafId: string | null; nextCursor?: string;
  bookmarks: Map<string, string>; moreBookmarks: boolean };
type BranchSummary = Extract<Action, { action: "navigate" }>["summary"];

export const isStaleTree = (error: unknown): boolean => error instanceof RequestError && error.status === 409
  && (error.code === "tree_stale" || error.code === "session_changed" || error.code === "stale_leaf");

function readPage(raw: Awaited<ReturnType<Api["request"]>>): Page {
  const leafId = raw.leafId;
  const nextCursor = raw.nextCursor;
  const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  const optionalText = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";
  if (!Array.isArray(raw.nodes) || raw.nodes.length > 40 || (leafId !== null && !validId(leafId))
    || (nextCursor !== undefined && (!validId(nextCursor) || !raw.nodes.length))) throw new Error("Invalid tree page");
  const ids = new Set<string>();
  const nodes = raw.nodes.map(value => {
    const { id, parentId, type, role, label, summary } = object(value);
    if (!validId(id) || ids.has(id) || (parentId !== null && !validId(parentId)) || !validId(type)
      || !optionalText(role) || !optionalText(label) || !optionalText(summary)) throw new Error("Invalid tree node");
    ids.add(id);
    return { id, parentId, type, role, label, summary };
  });
  const bookmarks = new Map<string, string>();
  if (raw.bookmarks !== undefined) {
    if (!Array.isArray(raw.bookmarks) || raw.bookmarks.length > 296) throw new Error("Invalid bookmarks");
    for (const rawMark of raw.bookmarks) {
      const { id, label } = object(rawMark);
      if (!validId(id) || !validId(label) || label.length > 96 || bookmarks.has(id)) throw new Error("Invalid bookmark");
      bookmarks.set(id, label);
    }
  }
  return { nodes, leafId, nextCursor, bookmarks, moreBookmarks: raw.moreBookmarks === true };
}

const titles: Readonly<Record<string, string>> = {
  user: tr("你", "You"), assistant: tr("助手", "Assistant"), toolResult: tr("工具结果", "Tool result"),
  bashExecution: tr("命令输出", "Command output"), message: tr("消息", "Message"), compaction: tr("上下文压缩", "Context compaction"),
  branch_summary: tr("分支摘要", "Branch summary"), model_change: tr("模型变更", "Model change"),
  thinking_level_change: tr("思考档变更", "Thinking level change"), custom: tr("会话记录", "Session entry"), session_info: tr("会话信息", "Session info"),
  label: tr("书签变更", "Bookmark change"),
};
const staleMessage = tr("会话位置已变，请刷新。", "Session position changed. Refresh.");

export function createDetailsTree(api: Api, path: string, visible: () => boolean, canNavigate: () => boolean,
  navigate: (id: string | null, leaf: string | null, summary?: BranchSummary) => void) {
  const root = el("section", "subpanel stack stack--tight");
  root.id = "runtime-tree";
  const status = el("p", "small muted");
  status.setAttribute("role", "status");
  const hint = el("p", "small muted", tr("最新节点在前。选择历史用户消息可填入草稿。",
    "Newest entries first. Select a past user message to fill the draft."));
  const list = el("ul", "tree");
  const bookmarks = el("ul", "tree");
  bookmarks.dataset.treeBookmarks = "";
  const filters = el("div", "stack stack--tight");
  const search = el("input");
  search.type = "search";
  search.maxLength = 120;
  search.placeholder = tr("书签名、类型或节点编号", "Bookmark, type or entry ID");
  const kind = el("select");
  kind.dataset.treeFilter = "";
  kind.append(option(tr("已加载的节点", "Loaded entries"), "all"), option(tr("书签", "Bookmarks"), "bookmarks"),
    option(titles.user, "user"), option(titles.assistant, "assistant"), option(titles.toolResult, "toolResult"),
    option(titles.compaction, "compaction"), option(titles.branch_summary, "branch_summary"));
  const matchCount = el("p", "small muted");
  matchCount.setAttribute("role", "status");
  const summarize = el("input");
  summarize.type = "checkbox";
  summarize.dataset.treeSummary = "";
  const summaryLabel = el("label", "row small");
  summaryLabel.append(summarize, tr("切换时总结离开的分支，可能产生模型费用",
    "Summarize the branch when leaving. Model charges may apply."));
  const instructions = el("textarea");
  instructions.rows = 2;
  instructions.maxLength = 2000;
  const note = field(tr("摘要说明（选填）", "Summary instructions (optional)"), instructions);
  note.hidden = true;
  summarize.addEventListener("change", () => { note.hidden = !summarize.checked; });
  filters.append(field(tr("筛选节点", "Filter entries"), kind), field(tr("查找节点", "Find entries"), search),
    matchCount, summaryLabel, note);
  const actions = el("div", "row");
  const older = button(tr("加载更早节点", "Load older"), () => { if (cursor) void load(cursor); });
  older.dataset.treeOlder = "";
  const reload = button(tr("重新读取会话树", "Reload session tree"), () => { void load(); });
  reload.dataset.treeReload = "";
  const clear = button(tr("切换到空上下文", "Switch to an empty context"), () => select(null));
  actions.append(older, reload, clear);
  const disclosure = fold(tr("查看会话节点", "View session nodes"), status, hint, filters, list, bookmarks, actions);
  const title = disclosure.querySelector("summary")!;
  root.append(el("h3", "", tr("会话树", "Session tree")), disclosure);

  let request: AbortController | undefined;
  let leaf: string | null | undefined;
  let cursor: string | undefined;
  let head: string[] = [];
  let stale = false;
  let error = false;
  let message = "";
  const rows = new Map<string, HTMLButtonElement>();
  const entries = new Map<string, TreeNode>();
  const labels = new Map<string, string>();
  let moreBookmarks = false;
  let saving = false;
  let editor: HTMLFormElement | undefined;
  const active = () => visible() && disclosure.open;
  function syncWrites(): void {
    const blocked = saving || stale || !canNavigate();
    clear.disabled = blocked;
    for (const row of rows.values()) row.disabled = blocked;
    for (const control of root.querySelectorAll<HTMLButtonElement>("[data-tree-mark], [data-tree-bookmarks] button, form button")) {
      control.disabled = blocked;
    }
    summarize.disabled = blocked;
    search.disabled = kind.disabled = saving;
  }
  function select(id: string | null): void {
    if (!active() || stale || saving || leaf === undefined || !canNavigate()) return;
    const summary: BranchSummary = summarize.checked
      ? { confirmCost: true, ...(instructions.value.trim() && { instructions: instructions.value.trim() }) } : undefined;
    // Never carry consent into a second navigation or another conversation.
    summarize.checked = false;
    note.hidden = true;
    instructions.value = "";
    navigate(id, leaf, summary);
  }

  function markButton(id: string) {
    const control = button("", () => edit(id, control), "button--quiet small");
    control.dataset.treeMark = id;
    return control;
  }

  function edit(id: string, trigger: HTMLButtonElement): void {
    if (!active() || stale || saving || leaf === undefined || !canNavigate()) return;
    editor?.remove();
    const form = editor = el("form", "stack stack--tight");
    const name = el("input");
    name.required = true;
    name.maxLength = 96;
    name.value = labels.get(id) ?? "";
    const feedback = el("p", "small error");
    feedback.setAttribute("role", "alert");
    feedback.hidden = true;
    function close() {
      if (saving) return;
      form.remove();
      editor = undefined;
      trigger.focus();
    }
    const bar = el("div", "row");
    const save = el("button", "button button--primary small", tr("保存书签", "Save bookmark"));
    save.type = "submit";
    bar.append(save, button(tr("取消", "Cancel"), close, "button--quiet small"));
    if (labels.has(id)) bar.append(button(tr("移除书签", "Remove bookmark"), () => void apply(null), "button--danger small"));
    form.append(field(tr("书签名", "Bookmark name"), name), feedback, bar);
    trigger.after(form);
    name.focus();
    name.select();
    form.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!name.value.trim() || /[\p{Cc}\p{Cf}]/u.test(name.value)) {
        notice(feedback, tr("请输入不含控制字符的书签名。", "Enter a bookmark name without control characters."));
        name.focus();
      } else void apply(name.value.trim());
    });
    async function apply(label: string | null) {
      if (saving || !active() || stale || leaf === undefined || !canNavigate() || editor !== form) return;
      saving = name.readOnly = true;
      abort();
      syncWrites();
      notice(feedback);
      try {
        const result = await api.request(path + "/provider-actions", { action: "bookmark", targetId: id, expectedLeafId: leaf, label },
          AbortSignal.timeout(30_000));
        if (result.targetId !== id || result.label !== label || !str(result.leafId)) {
          throw new Error(tr("书签未确认，请重新读取。", "Bookmark unconfirmed. Reload the tree."));
        }
        if (active() && form.contains(document.activeElement)) title.focus({ preventScroll: true });
        invalidate();
        stale = false;
        message = "";
        saving = false;
        render();
        if (active()) await load();
      } catch (error) {
        if (isStaleTree(error) || !active()) invalidate();
        else notice(feedback, errorText(error));
      } finally {
        saving = name.readOnly = false;
        syncWrites();
      }
    }
  }

  function applyFilters() {
    const pinned = kind.value === "bookmarks";
    const query = search.value.trim().toLocaleLowerCase();
    list.hidden = pinned || !rows.size;
    bookmarks.hidden = !pinned || !rows.size;
    const matches = (id: string, text: string) => !query || (id + " " + text).toLocaleLowerCase().includes(query);
    let count = 0;
    for (const [id, action] of rows) {
      const node = entries.get(id)!;
      const role = node.role || node.type;
      const shown = (kind.value === "all" || kind.value === role) &&
        matches(id, role + " " + (titles[role] || "") + " " + action.textContent);
      action.parentElement!.hidden = !shown;
      if (shown) count++;
    }
    if (pinned) {
      for (const row of bookmarks.children) {
        const item = row as HTMLLIElement;
        item.hidden = !matches(item.dataset.entry!, labels.get(item.dataset.entry!) ?? "");
        if (!item.hidden) count++;
      }
    }
    const suffix = pinned && moreBookmarks && cursor
      ? tr(" · 加载较早节点可查看更多书签", " · Load older entries for more bookmarks") : "";
    notice(matchCount, query || kind.value !== "all" ? tr(`匹配 ${count} 项`, `${count} matches`) + suffix : "");
  }
  search.addEventListener("input", applyFilters);
  kind.addEventListener("change", applyFilters);

  function render(): void {
    const focused = document.activeElement;
    status.textContent = message || (leaf !== undefined && !rows.size
      ? leaf === null ? tr("无会话节点。", "No session entries.")
        : tr("此页无活动节点。", "Active entry absent from this page.")
      : rows.size && leaf !== null && leaf !== undefined && !rows.has(leaf)
        ? tr("活动节点尚未加载。", "Active entry not loaded.") : "");
    status.classList.toggle("error", stale || error);
    status.hidden = !status.textContent;
    hint.hidden = !rows.size;
    filters.hidden = !rows.size;
    applyFilters();
    older.hidden = stale || (!cursor && focused !== older);
    older.textContent = cursor ? tr("加载更早节点", "Load older") : tr("没有更早的节点", "No older entries");
    reload.hidden = !stale && !error && focused !== reload;
    clear.hidden = leaf === undefined || leaf === null || stale;
    actions.hidden = older.hidden && reload.hidden && clear.hidden;
    older.setAttribute("aria-disabled", String(Boolean(request) || !cursor));
    reload.setAttribute("aria-disabled", String(Boolean(request)));
    syncWrites();
    if (active() && ((focused === older && older.hidden) || (focused === clear && clear.hidden))) {
      (stale ? reload : title).focus({ preventScroll: true });
    }
  }

  function paint(page: Page, append: boolean): void {
    const ids = page.nodes.map(node => node.id);
    const sameHead = !append && leaf === page.leafId && ids.length === head.length && ids.every((id, i) => id === head[i]);
    if (!append && !sameHead) {
      editor?.remove();
      editor = undefined;
      labels.clear();
      const incoming = new Set(ids);
      for (const [id, action] of rows) if (!incoming.has(id)) {
        if (document.activeElement === action) title.focus({ preventScroll: true });
        action.parentElement?.remove();
        rows.delete(id);
        entries.delete(id);
      }
    }
    if (!append) moreBookmarks = page.moreBookmarks;
    for (const [id, label] of page.bookmarks) labels.set(id, label);
    for (const node of page.nodes) {
      entries.set(node.id, node);
      if (node.label) labels.set(node.id, node.label);
    }
    const markText = (control: HTMLButtonElement, id: string) => {
      const text = labels.has(id) ? tr("编辑书签", "Edit bookmark") : tr("添加书签", "Bookmark");
      control.textContent = text;
      control.setAttribute("aria-label", text + " · " + (labels.get(id) || id));
    };
    if (!append && !sameHead) bookmarks.replaceChildren();
    const pinnedIds = new Set([...bookmarks.children].map(child => (child as HTMLElement).dataset.entry));
    for (const [id, caption] of labels) {
      if (pinnedIds.has(id)) continue;
      const row = el("li");
      row.dataset.entry = id;
      const action = button(caption + " · " + id.slice(0, 12), () => select(id), "button--quiet break");
      if (page.leafId === id) action.setAttribute("aria-current", "true");
      const edit = markButton(id);
      markText(edit, id);
      row.append(action, edit);
      bookmarks.append(row);
    }
    leaf = page.leafId;
    if (!sameHead || rows.size === head.length) cursor = page.nextCursor;
    if (!append) head = ids;
    const ordered: HTMLLIElement[] = [];
    for (const node of [...page.nodes].reverse()) {
      let action = rows.get(node.id);
      if (!action) {
        action = button("", () => select(node.id), "button--quiet break");
        rows.set(node.id, action);
        const item = el("li");
        item.append(action);
        if (node.type !== "label") item.append(markButton(node.id));
        list.append(item);
      }
      const kind = node.role || node.type;
      const label = Object.hasOwn(titles, kind) ? titles[kind] : kind;
      action.textContent = [labels.get(node.id), label, str(node.summary) || node.id.slice(0, 12)].filter(Boolean).join(" · ");
      const mark = action.parentElement!.querySelector<HTMLButtonElement>("[data-tree-mark]");
      if (mark) markText(mark, node.id);
      if (node.id === leaf) action.setAttribute("aria-current", "true");
      else action.removeAttribute("aria-current");
      ordered.push(action.parentElement as HTMLLIElement);
    }
    if (!append && !sameHead) {
      let next: HTMLLIElement | null = null;
      for (const item of ordered.reverse()) {
        if (item.nextElementSibling !== next && !item.contains(document.activeElement)) list.insertBefore(item, next);
        next = item;
      }
    }
  }

  function invalidate(): void {
    abort();
    if (!disclosure.open && leaf === undefined) return;
    if (active() && [list, bookmarks, filters].some(node => node.contains(document.activeElement))) title.focus({ preventScroll: true });
    list.replaceChildren();
    bookmarks.replaceChildren();
    rows.clear();
    entries.clear();
    labels.clear();
    editor = undefined;
    summarize.checked = false;
    note.hidden = true;
    instructions.value = "";
    leaf = undefined;
    cursor = undefined;
    head = [];
    stale = true;
    error = false;
    message = staleMessage;
    render();
  }

  async function load(before?: string): Promise<void> {
    if (!active() || request || saving || (before !== undefined && stale)) return;
    const read = request = new AbortController();
    const live = () => request === read && active();
    const query = before === undefined ? "" : `?${new URLSearchParams({ cursor: before })}`;
    error = false;
    message = before === undefined ? tr("正在读取会话节点…", "Loading session entries…")
      : tr("正在读取更早的节点…", "Loading older entries…");
    let appended = false;
    render();
    try {
      const signal = AbortSignal.any([read.signal, AbortSignal.timeout(12_000)]);
      const data = await api.request(`${path}/tree${query}`, undefined, signal);
      if (!live()) return;
      const page = readPage(data);
      if (before !== undefined && page.leafId !== leaf) { invalidate(); return; }
      if (before !== undefined && (page.nextCursor === before || page.nodes.some(node => rows.has(node.id)))) throw new Error("Overlapping tree page");
      stale = false;
      message = "";
      paint(page, before !== undefined);
      appended = before !== undefined;
      if (document.activeElement === reload) title.focus({ preventScroll: true });
    } catch (failure) {
      if (!live()) return;
      if (isStaleTree(failure)) { invalidate(); return; }
      error = true;
      message = before === undefined ? tr("读取会话树失败。请重试。", "Could not load the session tree. Retry.")
        : tr("读取更早的节点失败。已保留之前的节点。", "Could not load older entries. The loaded entries are kept.");
    } finally {
      if (request === read) {
        request = undefined;
        if (active()) {
          render();
          if (appended && document.activeElement === older) older.scrollIntoView({ block: "nearest", behavior: "instant" });
        }
      }
    }
  }

  function abort(): void {
    if (!request) return;
    request.abort();
    request = undefined;
    message = stale ? staleMessage : "";
    render();
  }
  const activate = () => { if (leaf === undefined && !stale && !error) void load(); };
  disclosure.addEventListener("toggle", () => { if (active()) activate(); else abort(); });
  render();
  return {
    root, activate, abort, invalidate, syncWrites,
    checkLeaf: (next: string | null) => { if (leaf !== undefined && leaf !== next) invalidate(); },
    refresh: () => { void load(); },
  };
}
