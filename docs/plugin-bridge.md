# 在 Another Pi Web 中使用 Codex 插件

打开会话，在「详情 → 扩展」中点「使用 Codex 插件」，或输入 `/codex-plugins`。两个工作台都支持 `/plugin-bridge`。这项功能要求在本机直接打开前台启动的独立工作台，代理、共享连接和后台服务不提供跨平台加载。

## 两种用法

1. **只用一次**。搜索技能或模板，点「预览」。模板可以填入参数，例如 `"登录表单" 回归测试`。核对展开后的正文，再点「追加到草稿」。草稿可修改，工作台不会自动发送。
2. **在一次新会话里反复用**。勾选不超过 24 项，点「核对选择」，检查工作目录、调用名、说明文件和 MCP 地址。确认后会在同一目录创建新会话。原会话、个人配置和插件安装目录不变。关闭后再打开历史时，需要重新选择这些资源。

例如，名为 `visitor` 的技能可以用 `$codex-visitor` 调用，名为 `inspect.md` 的模板可以用 `/codex-inspect "登录表单" 回归测试` 调用。请以页面列出的名字为准。遇到同名资源时，只选一个版本，或使用草稿。Pi 会在启动、重载和发送消息前核对所选技能与模板的来源。出现冲突时暂停发送，移走重名文件并再次执行 `/reload` 后可以继续。

## 支持范围

| 类型 | 处理方式 |
| --- | --- |
| 技能 | 通过 Pi 的 `--skill` 载入独立副本。支持正文里直接引用的 `references/` 或 `docs/` 下的 Markdown 和纯文本。预览时可点文件名核对。 |
| 提示模板 | 通过 Pi 的 `--prompt-template` 加载。使用 Pi 参数语法，带命名参数的模板建议先在预览里填写并检查。预览时工作台不会执行模板里的 shell 指令。 |
| MCP | 仅转接无需凭据、无额外连接或工具策略且使用常规路径的 HTTPS 或回环 HTTP 地址。确认新建会话后，Pi 通过扩展 API 注册服务。 |
| 已有同名 MCP | 显示本机个人配置中的匹配情况，点「本机 MCP」查看实际连接。地址或启动命令相同也可能使用不同身份。不会在平台间传递令牌、请求头、环境变量或启动命令。 |
| Codex 钩子和应用 | 仅显示来源和不可加载的原因。Codex 的应用授权、运行钩子和专用 API 需要 Codex 运行环境。 |

## 仅手动调用

[Pi 的 `disable-model-invocation: true`](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/skills.md) 和 [Codex 的 `policy.allow_implicit_invocation: false`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/skills/src/assets/samples/skill-creator/references/openai_yaml.md) 会保留到目标会话。列表和确认页显示「仅手动调用」。从技能菜单选择或输入 `$技能名` 后才会向模型提供这个技能。手动追加到草稿的正文仍会随消息发送。

## 从哪里读取

按 `CODEX_WEB_CLI_AGENT_DIR`、`CODEX_HOME`、`~/.codex` 的顺序选取一个目录。读取用户 `skills/`、`prompts/`、`config.toml`，以及 `plugins/cache/<市场>/<插件>/<版本>/` 下的本地插件清单。按 [Codex 0.180 的清单优先级](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/utils/plugins/src/plugin_namespace.rs) 识别 [Agent Plugins v1](https://developers.openai.com/plugins/build/plugins) 根目录 `plugin.json`、直接子目录 `skills/<技能>/SKILL.md` 和 `mcp.json`。兼容 `.codex-plugin`、`.claude-plugin`、`.cursor-plugin` 下的旧版 `plugin.json`。缓存可包含多个版本，请核对来源。尊重个人配置中的 `features.plugins`、`plugins._default.enabled` 和单个插件开关。单独配置过工具权限的插件 MCP 需在原平台使用。

仅检查所选的个人目录。使用自定义路径时，请在启动这个工作台的环境中设置对应变量。不会在当前项目中自动搜寻或安装对方的插件。

- 每次扫描最多读取 16 MiB，最多列出 1,024 项。每份技能或模板正文上限 96 KiB，每个技能最多附带 12 个说明文件，每份上限 48 KiB，合计上限 256 KiB。依赖脚本、图片、动态变量或其他目录的技能可能只能部分工作。
- 预览、确认时会重新核对资源。来源变化后需刷新并重新选择。新会话读取单独的临时副本。避免向技能或提示模板写入密钥，文本也可能引导模型调用工具。
- 预览不会启动对方的程序。新会话中的 MCP 可访问网络，工具调用可能向服务发送数据。请仅使用已检查且可信的资源。

参考 [Pi 包与资源](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/packages.md)、[Pi MCP](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md) 和 [Codex 0.180.0 插件加载实现](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core-plugins/src/loader.rs)。
