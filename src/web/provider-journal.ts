import { RequestError } from "./api.ts";
import { button, el, errorText, field, notice, object, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

function stats(data: Wire) {
  return [
    data.entries + tr(" 条记录", " entries"), data.branches + tr(" 个分支末端", " leaves"),
    data.messages + tr(" 条对话消息", " chat messages"), data.tools + tr(" 个工具结果", " tool results"),
    data.compactions + tr(" 次压缩", " compactions"), data.extensions + tr(" 条扩展记录", " extension records"),
  ].join(" · ");
}

function errorMessage(error: unknown) {
  if (error instanceof RequestError) {
    switch (error.code) {
      case "journal_wrong_workspace": return tr("原工作目录与当前会话不一致。", "The original workspace does not match the current session.");
      case "journal_too_large": return tr("超过 8 MiB 或 65,536 条记录。", "Exceeds 8 MiB or 65,536 entries.");
      case "journal_invalid": return tr("Pi v3 日志结构或消息格式有误。", "Invalid Pi v3 journal structure or message format.");
      case "journal_stale": return tr("预检失效或目录已变化，请重新预检。", "Preview expired or directory changed. Check the file again.");
      case "journal_unsafe": return tr("无法核对日志目录、权限或占用状态。", "Could not verify journal directory, permissions or active writers.");
      case "journal_unsupported": return tr("此文件系统不支持安全创建副本。", "This filesystem does not support safe copy creation.");
      case "journal_conflict": return tr("会话 ID 或文件名已存在，未覆盖。", "A session ID or filename already exists. Nothing overwritten.");
      case "journal_outcome_unknown": return tr("副本可能已创建。请刷新 CLI 历史核对，勿重复导入。", "The copy may exist. Check CLI history before retrying.");
      case "journal_mismatch": return tr("Pi 与磁盘记录不一致。请等写入完成再试。", "Disk and Pi records differ. Wait for writes to finish and retry.");
      case "branch_source_invalid": return tr("日志结构、文件路径或权限无法通过检查。", "Invalid journal, path or permissions.");
      case "session_busy": return tr("请等当前会话空闲后再试。", "Wait for the current session to be idle.");
    }
  }
  return errorText(error);
}

export function journalControls(state: Wire, actions: PanelActions) {
  const body = el("fieldset", "stack stack--tight");
  const panel = section("journal", tr("历史检查与导入导出", "History and import/export"), body);
  const summary = el("p", "small break");
  const status = el("p", "small break");
  status.setAttribute("role", "status");
  status.hidden = summary.hidden = true;
  const file = el("input");
  file.type = "file";
  file.accept = ".jsonl,application/x-ndjson";
  file.name = "pi-journal";

  function report(text: string, error = false) {
    status.classList.toggle("error", error);
    notice(status, text);
  }

  async function request(input: File | Wire, done: (data: Wire) => void) {
    if (body.disabled) return;
    body.disabled = true;
    panel.dataset.editing = "";
    report(tr("处理中…", "Working…"));
    try {
      const result = await actions.request(input);
      if (panel.isConnected) done(result);
    } catch (error) {
      const unknown = !(error instanceof RequestError) && "ticket" in input && input.confirmed;
      report(unknown ? tr("结果未知，请先刷新 CLI 历史核对。", "Outcome unknown. Check CLI history before retrying.") : errorMessage(error), true);
    } finally {
      body.disabled = false;
      if (!file.files?.length) delete panel.dataset.editing;
    }
  }

  const check = button(tr("检查当前日志", "Check journal"), () => void request({ action: "journalCheck" }, data => {
    notice(summary, stats(data) + " · " + tr("当前路径 ", "Current path ") + data.branchEntries);
    report(tr("磁盘记录和 Pi 会话树一致。", "Disk entries match the Pi session tree.") +
      (data.latest ? "" : tr("当前节点不是最新记录，全树副本会从最后写入的位置恢复。",
        " The current node is not the latest entry. A full copy resumes at the last written entry.")));
  }));
  const sensitive = tr("导出可能包含密钥、系统提示、工具输出、图片和本机路径。请妥善保存。",
    "Exports may include secrets, system prompts, tool output, images and local paths. Keep them private.");
  const controls = el("div", "provider-grid");
  controls.append(check, button(tr("导出 HTML", "Export HTML"), () => actions.run("exportHtml")));
  body.append(el("p", "small muted break", sensitive), controls, summary);
  if (state.journalLocal) {
    const download = (scope: "branch" | "all") => {
      const label = scope === "all" ? tr("完整树 JSONL", "Full tree JSONL") : tr("当前分支 JSONL", "Current branch JSONL");
      const note = scope === "all" ? tr("包含其他分支和放弃的消息。", "Includes other branches and discarded messages.") : "";
      return button(label, () => {
        if (!window.confirm([label, actions.cwd, sensitive, note].filter(Boolean).join("\n"))) return;
        void request({ action: "exportJsonl", scope, confirmed: true }, data => {
          const link = el("a");
          const blob = new Blob([str(data.data)], { type: "application/x-ndjson" });
          link.href = URL.createObjectURL(blob);
          link.download = "pi-session-" + scope + ".jsonl";
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
          report(tr("已请求下载 ", "Download requested for ") + link.download);
        });
      });
    };
    controls.append(download("branch"), download("all"));
  }

  if (state.journalImport !== "ok") {
    const reason = state.journalImport === "managed"
      ? tr("请在本机以前台模式启动工作台后导入。", "Start the workbench in the foreground to import.")
      : state.journalImport === "profile"
      ? tr("未连接 Pi 历史目录，无法导入。", "Connect a Pi history directory to import.")
      : state.journalImport === "platform"
      ? tr("安全导入需要 Linux x64、glibc 和支持匿名文件的文件系统。", "Safe import requires Linux x64, glibc and a filesystem supporting anonymous files.")
      : tr("JSONL 下载和导入仅限本机直连。", "JSONL download and import require a direct local connection.");
    body.append(el("p", "small muted", reason), status);
    return panel;
  }

  const details = el("div", "stack stack--tight");
  const clear = () => {
    details.replaceChildren();
    file.value = "";
    file.disabled = false;
    preview.disabled = true;
    delete panel.dataset.editing;
  };
  const preview = button(tr("预检文件", "Check file"), () => {
    const value = file.files?.[0];
    if (!value) return;
    if (value.size > 8 * 1024 * 1024 || !/\.jsonl$/iu.test(value.name)) {
      return report(tr("请选择不超过 8 MiB 的 .jsonl 文件。", "Choose a .jsonl file up to 8 MiB."), true);
    }
    void request(new File([value], "session.jsonl", { type: "application/x-ndjson" }), data => {
      preview.disabled = true;
      file.disabled = true;
      const { ticket } = data;
      const source = object(data.summary);
      const trust = tr("仅导入可信日志。恢复后，历史提示和扩展数据仍会影响 Pi。新副本在 Web 中以只读模式开始。",
        "Only import trusted journals. Prior prompts and extension data can affect Pi on resume. The copy starts in read-only mode in Web.");
      const create = button(tr("确认导入副本", "Import a copy"), () => {
        if (!window.confirm([tr("创建独立副本？", "Create an independent copy?"), actions.cwd, str(data.name), trust].join("\n"))) return;
        clear();
        void request({ ticket, confirmed: true }, result => {
          report(tr("已创建副本。请在 CLI 历史中打开 ", "Copy created. Open it in CLI history. ") + str(result.name));
        });
      });
      const cancel = button(tr("取消预检", "Discard preview"), () => {
        clear();
        void request({ ticket, confirmed: false }, () => report(tr("已取消，未写入。", "Cancelled. Nothing written.")));
      }, "button--quiet");
      details.replaceChildren(el("strong", "break", str(data.name)), el("p", "path small", str(data.cwd)),
        el("p", "small break", tr("原 ID ", "Source ID ") + str(source.sourceId)), el("p", "small break", stats(source)),
        el("p", "small break", trust), create, cancel);
      report(tr("预检通过，2 分钟内有效。尚未写入。", "Checked. Valid for two minutes. Nothing written yet."));
    });
  });
  preview.disabled = true;
  file.addEventListener("change", () => {
    details.replaceChildren();
    report("");
    preview.disabled = !file.files?.length;
    panel.toggleAttribute("data-editing", !preview.disabled);
  });
  body.append(field(tr("导入 Pi v3 日志", "Import a Pi v3 journal"), file),
    el("p", "small muted", tr("限原工作目录，最大 8 MiB。将创建新会话，不覆盖、不自动切换。",
      "Original workspace only, up to 8 MiB. A new session is created without overwriting or switching.")), preview, details, status);
  return panel;
}
