import { button, el, errorText, field, notice, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

export function markdownPreview(state: Wire, actions: PanelActions) {
  const body = el("fieldset", "stack stack--tight");
  const panel = section("share", tr("分享对话正文", "Share conversation text"), body);
  if (!state.journalLocal) {
    body.append(el("p", "small muted", tr("请在本机直接打开此会话。", "Open this session directly on the local computer.")));
    return panel;
  }
  const note = el("p", "small muted break", tr(
    "仅提取当前分支里的用户和助手文字。请删掉密钥、内部链接和其他隐私。编辑不改变原记录。",
    "Only user and assistant text from the current branch. Remove secrets, internal links and private details. Edits leave history intact."));
  const message = el("p", "small break");
  message.setAttribute("role", "status");
  const editor = el("textarea", "mono");
  editor.rows = 12;
  editor.spellcheck = false;
  editor.autocomplete = "off";
  const preview = el("div", "stack stack--tight");
  preview.hidden = true;
  const load = button(tr("准备 Markdown 正文", "Prepare Markdown text"), async () => {
    body.disabled = true;
    panel.dataset.editing = "1";
    notice(message, tr("读取中…", "Loading…"));
    try {
      const data = await actions.request({ action: "exportJsonl", scope: "text", confirmed: true });
      if (!panel.isConnected) return;
      editor.value = str(data.markdown);
      if (!editor.value) throw new Error(tr("没有可导出的正文。", "No conversation text to export."));
      preview.hidden = false;
      load.hidden = true;
      notice(message);
      body.disabled = false;
      editor.focus();
      editor.setSelectionRange(0, 0);
    } catch (error) { notice(message, errorText(error)); delete panel.dataset.editing; }
    finally { body.disabled = false; }
  });
  const filename = "pi-session.md";
  const file = () => new File([editor.value], filename, { type: "text/markdown;charset=utf-8" });
  const controls = el("div", "row");
  const clear = button(tr("清空预览", "Clear preview"), () => {
    preview.hidden = true;
    editor.value = "";
    editor.dispatchEvent(new Event("input"));
    load.hidden = false;
    delete panel.dataset.editing;
    load.focus();
  }, "button--quiet");
  controls.append(button(tr("复制", "Copy"), async () => {
    try { await navigator.clipboard.writeText(editor.value); notice(message, tr("已复制。", "Copied.")); }
    catch { editor.select(); notice(message, tr("已选中正文，请手动复制。", "Text selected. Copy manually.")); }
  }), button(tr("下载", "Download"), () => {
    const link = el("a");
    link.href = URL.createObjectURL(file());
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  }));
  if (navigator.share) controls.append(button(tr("系统分享", "Share via system"), async () => {
    const files = [file()];
    try { await navigator.share(navigator.canShare?.({ files }) ? { files } : { text: editor.value }); }
    catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) notice(message, errorText(error)); }
  }));
  controls.append(clear);
  preview.append(field(tr("分享前编辑", "Edit before sharing"), editor), controls);
  editor.oninput = () => notice(message);
  if (state.localNative) {
    const review = el("div", "stack stack--tight");
    const start = button(tr("核对 GitHub 账号", "Check GitHub account"), async () => {
      const markdown = editor.value;
      if (!markdown.trim() || file().size > 96 * 1024) {
        notice(message, tr("请将内容调整为 不超过 96 KiB 的非空正文。", "Use nonempty text of at most 96 KiB."));
        return;
      }
      body.disabled = true;
      notice(message, tr("仅核对账号…", "Checking account only…"));
      try {
        const data = await actions.request({ action: "gistReview", markdown });
        if (!panel.isConnected || markdown !== editor.value) return;
        const account = "@" + str(data.login);
        const warning = tr("任何获得链接的人都能阅读和转发。", "Anyone with the link can read and forward this.");
        const consent = el("input");
        consent.autocomplete = "off";
        consent.maxLength = 4;
        const send = button(tr("发布非公开 Gist", "Publish secret Gist"), async () => {
          if (consent.value !== "GIST" || markdown !== editor.value ||
              !confirm([account + " · " + filename, warning, tr("将以上正文发送到 GitHub.com？", "Send the reviewed text to GitHub.com?")].join("\n"))) return;
          body.disabled = true;
          review.replaceChildren();
          notice(message, tr("正在发布…", "Publishing…"));
          try {
            const result = await actions.request({ action: "gistPublish", markdown, review: data.review, consent: "GIST" });
            if (!panel.isConnected) return;
            const link = el("a", "break", str(result.href));
            link.href = link.textContent!;
            link.rel = "noopener noreferrer";
            link.target = "_blank";
            review.append(link);
            notice(message, tr("已发布。请妥善保管链接。", "Published. Treat this link as sensitive."));
          } catch (error) { start.hidden = false; notice(message, errorText(error)); }
          finally { body.disabled = false; }
        });
        send.disabled = true;
        consent.oninput = () => { send.disabled = consent.value !== "GIST"; };
        start.hidden = true;
        notice(message);
        review.replaceChildren(el("strong", "break", account + " · " + filename + " · " + data.bytes + " B"),
          el("p", "small break", warning), field(tr("输入 GIST 确认（两分钟内）", "Type GIST to confirm within two minutes"), consent),
          send, button(tr("取消", "Cancel"), () => { review.replaceChildren(); start.hidden = false; start.focus(); }));
      } catch (error) { notice(message, errorText(error)); }
      finally { body.disabled = false; }
    });
    editor.oninput = () => { notice(message); review.replaceChildren(); start.hidden = false; };
    preview.append(el("p", "small muted", tr("可选 · 通过本机 gh 发布非公开 Gist。先联网核对账号，确认后才上传正文。",
      "Optional · Publish a secret Gist via local gh. The account check goes online. Text stays local until you confirm.")), start, review);
  }
  body.append(note, load, preview, message);
  return panel;
}
