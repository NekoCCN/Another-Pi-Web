# Pi 扩展包与个人设置

在已打开的会话中输入 `/packages`、`/plugins` 或 `/config`，或在原生工具页展开「Pi 扩展包与资源」。个人配置和项目的信任决定彼此独立。请通过 [`/trust`](pi-trust.md) 核对当前会话的信任状态，审查项目代码后再保存决定。

## 查看和调整

- 按来源、包版本或资源路径搜索，也可以按扩展、技能、提示模板和主题筛选。列表展示已安装包的来源、版本、过滤状态和个人设置下的启用状态。项目设置、命令行开关、重名冲突及加载失败都可能改变实际会话中的可用资源。当前会话的已加载项目可在扩展清单和工具页核对。
- 选择某一项，核对来源与路径后确认。工作台只修改指定 Pi 目录的个人 settings.json。其他过滤规则和未选中配置保持不变。配置或文件已发生变化时，刷新清单重新核对。
- 保存后不会自动重载当前会话。下一次打开会话或手动重载时，Pi 可能执行启用的扩展代码，并根据自身配置安装缺少的依赖。启用前应先确认资源可信。

## 将 Pi 主题用于网页

在已打开的会话输入 `/theme`，点击「浏览 Pi 主题」，或在 `/packages` 中筛选「主题」。个人目录与已注册包中，已启用且可安全核验的静态 JSON 主题会显示「预览配色」。先比较浅色和深色预览，再点「应用到此浏览器」。如果主题或设置已经变化，请刷新包清单重新预览。

网页仅在本站点的 `localStorage` 中保存三个规范化的十六进制颜色值。同源标签页共享配色。「外观与语言」里的「已用 Pi 配色 · 恢复内置」或选择内置配色都能清除它。预览和应用配色不会改动 Pi 设置、加载扩展或请求模型。资源行的「启用」「停用」按钮仍会在确认后修改个人配置。

主题读取沿用原生包清单的来源与权限检查。浏览器按清单中的资源标识请求预览，不能指定文件路径。服务端按 [Pi 1.8.0 主题格式](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/themes.md) 检查不超过 96 KiB 的 JSON，支持十六进制、ANSI 色号、OKLCH、OKHSL、变量引用和终端默认值。Web 根据明暗模式调整底色、选区和强调色，OKHSL 为近似转换。依赖终端查询的动态 `system` 主题不能转换。

## 注册本地包

把已检查的完整 Pi 包放在个人 Pi 目录的 `packages/` 下，每个包独占一个直接子目录。例如 `~/.pi/agent/packages/review-kit/package.json`。目录名可用文字、数字、点、横线和下划线，首字符需是文字或数字。

1. 执行 `/packages`，刷新包清单，按目录名搜索。预览资源类型和相对路径。
2. 点「注册本地包」并确认。工作台只在个人设置中添加相对路径，扩展、技能、模板和主题初始全部关闭。逐个启用所需资源，再手动重载或新开会话。注册和预览不会安装依赖或执行扩展代码。
3. 点「移除注册」并确认，可清除此包的个人登记和过滤规则。包目录与其他条目会保留。若有无法核对的额外字段，请在 Pi 中管理。

一次最多检查 64 个本地候选包。请勿使用链接。注册前后会重新核对包文件和个人设置，文件已经变化或改动会影响其他资源时，需要刷新重试。npm、Git 安装和升级仍由 [Pi 包命令](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/cli.md#package-commands)处理。

## 边界

管理仅对前台启动、本机直连、已指定 Pi 个人目录的工作台开放。需要与本机账号管理相同的官方 npm 版 Pi 1.8.0 和兼容的 Node.js。工作台使用经核验的原生包解析器，在临时目录中根据安全的文件名、包清单字段和忽略规则进行离线解析。不加载包代码，不下载依赖，不执行安装、卸载、更新、npm 全局路径探测或项目配置。

支持个人目录内的本地包、Pi 管理的 npm 和 Git 包、自动发现的个人资源以及内置扩展。外部路径、符号链接、权限不安全的目录、旧版全局安装、单文件包和无法核验的清单可能被跳过，界面会标明原因。不会把包脚本、私有仓库认证信息或完整设置返回浏览器。一次最多核对 128 个包、1,024 个资源和 8,192 个目录项。大型目录请在本地 Pi 中管理。

工作台使用 Pi 的文件锁、已确认的设置版本及当前资源标识。保存前会重新解析改动后的资源列表，如果其他条目的开关也会改变，则拒绝本次操作。空数组表示该类别全部停用。只启用其中一项时会建立明确的允许列表，避免同时启用其他资源。

## 版本依据

核对了 [Pi 1.8.0 packages](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/packages.md)、[settings](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/settings.md)、[package-manager.ts](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/package-manager.ts) 和 [config-selector.ts](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/modes/interactive/components/config-selector.ts)。
