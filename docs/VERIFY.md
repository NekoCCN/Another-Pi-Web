# 本地验证

在本仓库根目录运行以下命令。Linux 测试使用 Bun 1.4.5、Pi CLI 1.8.0 和 Node.js 22.19.0 以上及 Google Chrome。测试会启动短时本机服务，建议使用临时用户目录。保留包含 Bun、Node、浏览器及 CLI 的 PATH。

```sh
bun install --frozen-lockfile
bun run check
bun run verify:native
bun run test
bun run npm:pack
(cd dist && sha256sum -c *.sha256)
(cd dist/npm && sha256sum -c *.sha256)
```

- 浏览器路径可用 `BUN_CHROME_PATH` 和 `OMO_HANDOFF_CHROMIUM` 指定。浏览器、真实 CLI 或系统能力缺失时，相关用例会显示为跳过。
- 额外的 TLS 用例需在具备非回环 IPv4 地址的隔离测试环境中运行。设置 `ANOTHER_PI_WEB_TEST_TLS=1` 并执行 `bun test --timeout 45000 test/web-access.test.ts test/npm-tui.test.ts`。安装包测试还需将 `ANOTHER_PI_WEB_TUI_INSTALLED_CLI` 设为离线安装目录内的启动器 JS 绝对路径。
- 真实 CLI 集成测试使用临时项目和回环模型。登录用例以测试凭据和模拟授权响应运行，不证明真实提供商已授权。Windows 专用权限、文件占用和计划任务应在 Windows 上单独验证。

## 手动检查

1. 冷启动并打开侧栏账号入口。检查未登录、关闭授权、当前登录状态，以及没有可用配置时的说明。
2. 新建会话，切换语言、主题和屏幕宽度。检查输入法、斜杠补全、`@` 引用、提示词库和草稿恢复。确认切换项目时不会混入上一项目的内容。
3. 测试模型轮换、投递、审批、HTML 导出和历史管理。在临时目录移除和恢复测试记录，核对原文。
4. 从本机另一终端按[终端说明](pi-terminal.md)接入测试项目，检查附加和断开。确认断开网页不会终止终端自己的任务。
5. 在临时 Pi 配置里用 `/scoped-models` 对比本会话的实际范围与全局规则。导入浏览器、调整顺序、确认保存。核对旧会话保持原范围，新会话使用新规则，其他配置未变。
6. 用 `/queue` 核对转向和排队输入。停止后切换会话，确认退回的消息只在原会话出现。追加到草稿后检查原文和现有草稿均保留。
7. 用 `/mcp` 查看已注册和停用的测试服务。在 Standard 模式关闭一个 MCP 工具并保存，确认其他工具保留原设置，浏览器没有收到启动参数或环境变量。
8. 用 `/skills` 和 `/templates` 向已有草稿插入调用命令。检查窄屏下的按钮和焦点。启动本机子任务后尝试更改工具权限，确认受到拦截。
