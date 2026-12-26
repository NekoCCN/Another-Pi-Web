/** Only a deliberately selected Web control may perform a native operation. */
export const panelCommands = [
  ["login", "signin", "登录 Pi 账号", "Sign in to Pi"],
  ["logout", "signin", "退出 Pi 账号", "Sign out of Pi"],
  ["account", "profile", "模型提供商", "Model providers"],
  ["mention", "mention", "引用工作目录中的文件", "Mention a workspace file"],
  ["status", "overview", "会话用量", "Session usage"],
  ["extensions", "capabilities", "扩展清单", "Extensions"],
  ["agents", "subagents", "子代理", "Subagents"],
  ["queue", "queue", "输入队列", "Input queue"],
  ["prompts", "library", "提示词库", "Prompt library"],
  ["mode", "mode", "会话模式", "Session mode"],
  ["context", "context", "上下文与自动压缩", "Context and compaction"],
  ["skills", "skills", "技能", "Skills"],
  ["tools", "tools", "工具权限与审批", "Tools and approvals"],
  ["providers", "profile", "提供商状态", "Provider status"],
  ["models", "profile", "可用模型", "Available models"],
  ["export", "native", "导出 HTML", "Export HTML"],
  ["reload", "native", "重载资源", "Reload resources"],
  ["retry", "queue", "投递与重试", "Queue and retries"],
  ["templates", "prompts", "提示模板", "Prompt templates"],
] as const;
export type PanelCommand = typeof panelCommands[number][0];

export const terminalCommandGroups = {
  settings: ["scoped-models", "trust", "theme", "keybindings"],
  terminal: ["quit", "exit", "share", "changelog", "debug", "hotreload"],
} as const;
export const terminalOnlyCommands = Object.values(terminalCommandGroups).flat();

export const dedicatedCommands = [
  "tasks", "todo", "reasoning", "efforts", "compact", "settings", "setting", "rules", "help",
  ...panelCommands.map(([name]) => name),
] as const;
