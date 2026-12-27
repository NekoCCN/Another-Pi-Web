import { button, el, errorText, field, list, notice, num, object, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

const states = new Map([
  ["loaded", tr("已加载", "Loaded")], ["unloaded", tr("未加载", "Unloaded")], ["loading", tr("正在加载", "Loading")],
  ["sleeping", tr("休眠中", "Sleeping")], ["downloading", tr("下载中", "Downloading")],
  ["incomplete", tr("下载未完成", "Incomplete")], ["unloading", tr("正在卸载", "Unloading")],
]);
const issues = new Map([
  ["unconfigured", tr("请在本机 Pi 中登录 llama.cpp，或设置 LLAMA_BASE_URL。", "Sign in to llama.cpp in Pi or set LLAMA_BASE_URL.")],
  ["local", tr("此处只连接回环地址上的 llama.cpp 路由。", "This panel only connects to a loopback llama.cpp router.")],
  ["changed", tr("路由或模型状态已变化，请刷新后重新选择。", "Router or models changed. Refresh before choosing again.")],
  ["unconfirmed", tr("操作可能已提交，请刷新核对，避免重复提交。", "Request may have been submitted. Refresh before retrying.")],
]);
const note = (text: string) => el("p", "small muted break", text);

export function llamaControls(state: Wire, actions: PanelActions) {
  const fields = el("fieldset", "stack stack--tight");
  const panel = section("llama", "llama.cpp", fields);
  if (!state.bridge || !state.localNative) {
    fields.append(note(tr("需要本机前台直连且 Pi 控制扩展已加载。", "Requires a direct local session and the Pi control extension.")));
    return panel;
  }
  const message = note("");
  message.setAttribute("role", "status");
  const body = el("div", "stack stack--tight");
  const refresh = button(tr("读取路由状态", "Read router state"), () => void update("list"));
  fields.append(note(tr("使用 Pi 配置的本机路由。加载可能占用大量内存或挤出其他模型，卸载会影响其他客户端。",
    "Uses the local router configured in Pi. Loading can use substantial memory or evict other models. Unloading affects other clients.")),
    refresh, message, body);
  async function update(operation: string, revision?: unknown, model?: string) {
    if (fields.disabled) return;
    fields.disabled = true;
    panel.dataset.editing = "1";
    notice(message, tr("正在联系路由…", "Contacting router…"));
    try {
      const input = operation === "list" ? { operation } : { operation, confirmed: true, revision, model };
      const result = await actions.request({ action: "llama", input });
      if (!panel.isConnected) return;
      body.replaceChildren();
      if (result.status !== "ready") {
        notice(message, issues.get(str(result.status)) ?? tr("无法读取模型，请检查 llama.cpp 路由。", "Unable to read models. Check the llama.cpp router."));
        return;
      }
      refresh.textContent = tr("刷新状态", "Refresh state");
      notice(message, [str(result.origin), result.synced ? tr("已同步 Pi 模型列表", "Synced Pi model list") :
        result.submitted ? tr("请求已提交，请刷新确认最终状态。", "Submitted. Refresh to check final state.") : ""].filter(Boolean).join(" · "));
      const run = (op: string, label: string, id: string) => {
        const warning = op === "download" ? tr("将通过此路由从 Hugging Face 下载，可能占用大量流量和磁盘。", "The router will download from Hugging Face. Network and disk usage can be substantial.")
          : tr("这会影响共享此路由的其他客户端。", "This affects other clients sharing the router.");
        if (confirm([label + " " + id, result.origin, warning].join("\n"))) void update(op, result.revision, id);
      };
      const sync = button(tr("同步到 Pi 模型列表", "Sync Pi model list"), () => {
        if (confirm(tr("刷新 Pi 中的 llama.cpp 模型缓存？", "Refresh the llama.cpp model cache in Pi?"))) void update("sync", result.revision);
      });
      const models = list(result.models).map(object);
      const rows = el("div", "provider-list stack stack--tight");
      for (const row of models) {
        const id = str(row.id), status = str(row.state);
        const group = el("div", "stack stack--tight");
        group.append(el("strong", "break", id), note([states.get(status), row.failed && tr("上次失败", "Last attempt failed"),
          row.context && String(row.context) + " tokens", row.bytes && ((num(row.bytes) ?? 0) / 1048576).toFixed(1) + " MiB"].filter(Boolean).join(" · ")));
        const op = status === "unloaded" ? "load" : "unload";
        const label = status === "downloading" ? tr("暂停下载", "Pause download") : status === "loading" ? tr("取消加载", "Cancel load")
          : op === "load" ? tr("加载", "Load") : tr("卸载", "Unload");
        if (status !== "unloading" && status !== "incomplete") group.append(button(label, () => run(op, label, id)));
        rows.append(group);
      }
      const download = el("form", "stack stack--tight");
      const target = el("input");
      target.placeholder = "owner/repository:Q4_K_M";
      target.maxLength = 200;
      target.required = true;
      target.autocomplete = "off";
      const submit = el("button", "button", tr("下载模型", "Download model"));
      download.append(field(tr("Hugging Face 仓库与可选量化格式", "Hugging Face repository and optional quantization"), target), submit);
      download.onsubmit = event => { event.preventDefault(); run("download", submit.textContent!, target.value.trim()); };
      body.append(sync, models.length ? rows : note(tr("路由未返回模型。", "The router listed no models.")), download);
    } catch (error) {
      body.replaceChildren();
      notice(message, operation === "list" ? errorText(error) : issues.get("unconfirmed"));
    } finally { fields.disabled = false; }
  }
  return panel;
}
