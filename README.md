# Another Pi Web

在浏览器里使用本机 Pi CLI。工作台沿用 [OmO Web](https://github.com/NekoCCN/OmO-Web) 的会话栏、对话区和运行详情，通过 [Pi RPC](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/rpc-commands.md) 连接 Pi。可独立运行，无需安装 OmO。

[快速启动](#快速启动) · [功能入口](#功能入口) · [使用 Codex 插件](docs/plugin-bridge.md) · [安装包与访问设置](packaging/npm/README.md) · [终端共享](docs/pi-terminal.md) · [测试](#开发与验证)

![Another Pi Web 桌面版，展示会话列表、代码对话与工具设置](docs/screenshots/workbench.png)

## 快速启动

准备 [Bun](https://bun.com/docs/installation) 1.3 以上和 [Pi CLI](https://github.com/earendil-works/pi/tree/v1.8.0/packages/coding-agent)。本项目在 Linux、Bun 1.4.5 和 Pi CLI 1.8.0 下验证。官方 npm 版 Pi 1.8.0 需要 Node.js 22.19.0 或更高版本。在本仓库根目录运行以下命令。

```sh
pi --version
bun install --frozen-lockfile
bun run start
```

打开 [http://127.0.0.1:4319](http://127.0.0.1:4319)，点左下角的「Pi 账号」检查登录，再选目录、新建会话。首次启动会编译前端，之后可用 `bun run serve` 复用构建。修改前端代码后重新执行 `bun run build`。

默认工作目录是启动目录。要操作其他项目，可在启动时指定已有的绝对路径。Linux 和 macOS 的多个路径之间用 `:`，Windows 用 `;`。

```sh
ANOTHER_PI_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun run start
```

## 功能入口

| 位置 | 可执行的操作 |
| --- | --- |
| 侧栏底部的 **Pi 账号** | 查看内建 OAuth 状态、在本机授权、取消和退出。见[提供商支持列表](docs/pi-account.md) |
| 详情 → **模型** | 筛选和切换模型，按本浏览器固定的顺序前后轮换。`/scoped-models` 可读取[Pi CLI 的轮换范围](docs/pi-tree-models.md#管理-pi-cli-的轮换范围)，复制到浏览器，或确认后保存全局规则供新会话使用 |
| 详情 → **工具** | 选择允许的工具、处理审批、设置投递和重试、重载资源、导出 HTML。更改全局设置前会提示其影响 |
| 工具 → **MCP 服务与工具** | `/mcp` 查看连接、工具数和[个人配置](docs/pi-mcp.md)，可启停服务、调整可见性和重连。支持符合要求的同源 HTTP 服务登录和本机退出。跨域与自定义认证请使用 Pi 终端 |
| 工具 → **Pi 扩展包与资源** | `/packages`、`/plugins`、`/config` [注册本地包、筛选和启停包内资源](docs/pi-packages.md)。`/trust` 查看和保存[当前目录的信任决定](docs/pi-trust.md) |
| 工具 → **历史检查与导入导出** | `/history-check`、`/import` 和 `/export` 可检查日志、导入独立副本、[导出分支或整棵会话树](docs/pi-history.md) |
| 工具 → **llama.cpp** | `/llama` 使用 Pi 配置的[本机模型路由](docs/pi-local.md)，可加载、卸载、同步、下载和暂停 |
| 工具 → **分享对话正文** | `/share` 先生成可编辑的文字副本，选择复制、下载、系统分享或[发布非公开 Gist](docs/pi-local.md#分享前先检查正文)。`/bug` 和 `/debug` 生成本机诊断 ZIP |
| 详情 → **扩展** | `/codex-plugins` 或 `/plugin-bridge` [预览、插入草稿或在新会话使用 Codex 技能、模板与兼容 MCP](docs/plugin-bridge.md)。`/changelog` 查看已安装 Pi 的更新日志 |
| 工具 → **技能** 和 **提示模板** | 用 `/skills` 和 `/templates` 浏览 Pi 返回的条目。点选名称将调用命令插入草稿开头，发送前可编辑 |
| 详情 → **概览** | 浏览[会话树、书签和分支](docs/pi-tree-models.md)，选择节点恢复草稿或切换分支。可选的分支摘要会调用模型 |
| 输入框 → **队列** | 用 `/queue` 在概览中查看排队输入，`/retry` 打开投递与重试设置 |
| 侧栏 → **会话管理** | 按项目预览并管理原生历史。移除日志会保留本机副本，详见[记录恢复与占用检查](docs/pi-history.md) |
| 侧栏 → **实时 / 跟随** | 只读查看，或连接[明确共享的 Pi 终端](docs/pi-terminal.md)进行投递、停止、分支和断开 |
| 对话区和输入框 | 查看流式回复、工具结果和审批，选择模型、思考档位和模式，发送、转向、排队或停止。用 `@` 引用文件，回形针上传附件，`/` 查找命令 |
| 详情 → **子代理** | 创建子任务、查看输出、追加指令或中止。本机子任务沿用当前会话的模式、工具和审批设置。更改权限前请结束本机子任务 |
| 详情 → **待办** | 查看会话实际报告的任务、状态和历史 |
| 输入框 → **提示词库** | 编辑并启用项目说明，按需插入草稿，或在首轮、压缩后及每次普通输入时附加 |
| 输入框下方与 **概览** | 查看上下文、缓存和用量，预览或设置模型压缩阈值。统计内容取决于模型与 CLI 的回执 |
| 会话标题栏 | 新建分支、复制会话、重命名、归档，或在可用时交回本机 CLI |

<details>
<summary>手机深色界面与交互式内容示例</summary>

<img src="docs/screenshots/mobile.png" width="320" alt="手机端的 Pi 模型提供商界面">
<img src="docs/screenshots/model-scope.png" width="320" alt="手机端查看本会话轮换范围并编辑 Pi 全局规则">

截图使用隔离的测试配置、真实 Pi CLI 和本机模拟模型响应。工作台支持文件交付、[交互表单](docs/genui-examples.json)、[关系图](docs/genui-relations.json) 和[练习](docs/genui-practice.json)。受保护的实例还可打开本机开发服务预览。

</details>

## 配置与限制

- `/quit` 和 `/exit` 确认后关闭当前空闲会话，保留历史和工作台服务。
- 默认启动 `pi --mode rpc`。独立终端须显式加载 `native/web-pi-terminal.mjs` 才能被工作台发现。未加载的进程不参与互斥，请勿同时写入或移走同一日志。
- 仅本机直连、前台启动且官方 npm 版 Pi 1.8.0 通过校验时开放账号管理。9 个内建 OAuth 提供商中，GitHub Copilot、Kimi Code、Meta、OpenAI Codex、OpenRouter 和 xAI 可从网页开始授权。其余登录方式和自定义凭据请在 Pi 中管理。退出影响共用同一配置的所有会话。
- `/login`、`/models`、`/tools`、`/export` 和 `/reload` 有对应界面。`/theme` 设置网页外观与语言，`/keybindings` 查看网页快捷键。直接运行 Shell 默认关闭，需要时查阅[前台启动设置](packaging/npm/README.md)。
- 停止时工作台会先请求 Pi [清空队列并返回消息](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/rpc-commands.md#clear_queue)。点「退回的消息」可把文字追加到草稿。退回列表只保留在当前页面，刷新前请处理，图片需重新附加。
- Pi 的工具设置只约束直接提供给模型的工具。扩展可执行本机代码，请只加载可信扩展。Pi 不提供操作系统级的沙箱隔离。
- 工作台状态默认保存在 `~/.another-pi-web`，可通过 `ANOTHER_PI_WEB_DATA` 改写。CLI 的配置和历史优先取 `ANOTHER_PI_WEB_CLI_AGENT_DIR`，随后为 `PI_CODING_AGENT_DIR`，最后为 `~/.pi/agent`。工作台访问密码与模型账号分别管理。
- 默认只监听本机。获准访问的人可以操作工作目录并调用本机工具。远程访问前请配置[密码和 HTTPS](packaging/npm/README.md#访问保护)。不要把未受保护的服务直接暴露到网络。

### 可选的外部代理

未配置 ACP 时可使用本机子任务。只在信任相应程序时，将 `ANOTHER_PI_WEB_ACP_MANIFEST` 设为私有 JSON 文件的绝对路径，使用实际程序路径及其 ACP 启动参数。

```json
{ "version": 1, "roles": { "external-demo": { "command": "/absolute/path/to/agent", "args": ["--acp"] } } }
```

清单指定可在本机执行的程序。在工作台里选择已配置的后端、角色、模型和临时覆盖项。外部 ACP 程序有自己的权限和审批规则，请在启动前核对。子任务会独立消耗模型额度。

## 开发与验证

```sh
bun run check
bun run verify:native
bun run test
bun run npm:pack
```

- `check` 运行 TypeScript 检查。`verify:native` 检查 CLI、HTTP 和浏览器集成。`test` 先构建前端，再运行全套测试。真实 CLI、浏览器和特定操作系统的用例需要相应环境。见[验证说明](docs/VERIFY.md)。
- `npm:pack` 在 `dist/` 和 `dist/npm/` 输出可独立运行的归档、离线安装包和 SHA-256 校验文件。命令不会发布到 npm。安装后可运行 `another-pi-web tui`。

设计和交互约定见 [DESIGN.md](DESIGN.md)。本项目基于 OmO Web 的 MIT 许可代码，保留原作者声明，见 [LICENSE](LICENSE)。
