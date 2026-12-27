/** Only a deliberately selected Web control may perform a native operation. */
export const panelCommands = [
  ["bug", "report", "生成本地反馈包", "Save a local feedback archive"],
  ["debug", "report", "诊断信息", "Local diagnostics"],
  ["quit", "closeTab", "关闭会话并保留历史", "Close session and keep history"],
  ["exit", "closeTab", "关闭会话并保留历史", "Close session and keep history"],
  ["theme", "appearance", "网页外观与语言", "Web appearance and language"],
  ["keybindings", "shortcuts", "网页快捷键", "Web keyboard shortcuts"],
  ["login", "signin", "登录 Pi 账号", "Sign in to Pi"],
  ["logout", "signin", "退出 Pi 账号", "Sign out of Pi"],
  ["account", "profile", "模型提供商", "Model providers"],
  ["mention", "mention", "引用工作目录中的文件", "Mention a workspace file"],
  ["status", "overview", "会话用量", "Session usage"],
  ["extensions", "capabilities", "扩展清单", "Extensions"],
  ["packages", "packages", "Pi 扩展包", "Pi packages"],
  ["plugins", "packages", "Pi 插件与资源", "Pi plugins and resources"],
  ["config", "packages", "Pi 资源配置", "Pi resource configuration"],
  ["trust", "trust", "管理项目信任", "Manage project trust"],
  ["agents", "subagents", "子代理", "Subagents"],
  ["queue", "pending", "输入队列", "Input queue"],
  ["prompts", "library", "提示词库", "Prompt library"],
  ["mode", "mode", "会话模式", "Session mode"],
  ["context", "context", "上下文与自动压缩", "Context and compaction"],
  ["skills", "skills", "技能", "Skills"],
  ["mcp", "mcp", "MCP 服务与工具", "MCP servers and tools"],
  ["tools", "tools", "工具权限与审批", "Tools and approvals"],
  ["providers", "profile", "提供商状态", "Provider status"],
  ["scoped-models", "scope", "Pi CLI 轮换范围", "Pi CLI model scope"],
  ["llama", "llama", "管理本机 llama.cpp 模型", "Manage local llama.cpp models"],
  ["models", "profile", "可用模型", "Available models"],
  ["import", "journal", "导入 Pi 会话", "Import Pi session"],
  ["history-check", "journal", "检查会话日志", "Check session journal"],
  ["share", "share", "预览和分享正文", "Review and share text"],
  ["export", "journal", "导出 HTML 或 JSONL", "Export HTML or JSONL"],
  ["changelog", "changelog", "Pi 更新日志", "Pi changelog"],
  ["codex-plugins", "peerPlugins", "使用 Codex 插件资源", "Use Codex plugin resources"],
  ["plugin-bridge", "peerPlugins", "跨平台插件", "Cross-platform plugins"],
  ["reload", "native", "重载资源", "Reload resources"],
  ["retry", "queue", "投递与重试", "Queue and retries"],
  ["templates", "prompts", "提示模板", "Prompt templates"],
] as const;
export type PanelCommand = typeof panelCommands[number][0];

export const terminalCommandGroups = {
  settings: [],
  terminal: ["hotreload"],
} as const;
export const terminalOnlyCommands = Object.values(terminalCommandGroups).flat();

export const dedicatedCommands = [
  "tasks", "todo", "reasoning", "efforts", "compact", "settings", "setting", "rules", "help",
  ...panelCommands.map(([name]) => name),
] as const;
