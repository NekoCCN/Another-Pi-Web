# Pi 项目信任

在已打开的会话中输入 `/trust`，或在原生工具页展开「项目信任」。面板列出工作目录、当前 Pi 进程的判断和已保存的记录。记录可能来自当前目录，也可能继承自最近的父目录。没有保存的决定时，Pi 还会考虑项目资源、启动参数、扩展和默认设置。

## 保存或撤销信任

1. 核对工作目录，检查 `.pi` 中的配置、MCP 服务、扩展、技能、模板和其他项目资源。还应检查项目和上级目录下的 `.agents/skills`。信任会授权 Pi 在启动时加载这些资源，可能安装依赖、执行项目代码或联网。
2. 决定信任时，勾选已审查代码和设置，点击「保存信任」，再核对确认框中的路径和影响。若要撤销信任，点击「保存不信任」并确认。取消确认、打开页面或刷新都不会改变信任决定。
3. 工作台只修改当前目录的记录。子目录可以继承此决定。拒绝会明确保存为 `false`，即使父目录已获信任，当前项目也不会重新继承父目录的许可。
4. 保存不会启动或重载项目，也不会停止正在执行的扩展。关闭原会话的 Pi 进程，再通过新进程核对实际状态。启动参数和用户扩展仍然可以覆盖保存的记录。

不信任项目并不限制本机工具的系统权限。Pi 仍可能读取会话目录设置和 `AGENTS.md` 等上下文文件。需要隔离运行权限时，另行设置系统权限或隔离环境。

## 适用条件与保护

只允许前台启动、指定 Pi 个人目录的工作台接受来自这台电脑的直连操作。需要可核验的官方 npm 版 Pi 1.8.0、兼容的 Node.js、已加载的 Web 扩展及已授权的工作目录。根目录、用户主目录、Pi 设置目录及可能覆盖这些位置的上级目录不开放网页修改。

工作台在隔离的辅助进程中用 Pi 原生 `ProjectTrustStore` 读取记录和生成保存结果，使用与 Pi 一致的信任文件锁。在核对其他路径的决定保持不变后，以原子替换的方式发布到个人 `trust.json`。Pi 会按原生格式重新排序和排版记录。此操作不执行项目扩展。浏览器不接收其他项目的路径和决定。

确认凭据仅适用于刚核对的会话、目录、设置版本和所选决定。凭据使用一次即失效，最长有效两分钟。目录或信任文件变化、目录被替换、链接文件、权限不安全、设置格式有歧义或文件被占用时，请先核对原因，再刷新重试。

## 版本依据

核对了 [Pi 1.8.0 Run Pi safely](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/security.md#project-trust)、[信任存储](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/trust-manager.ts)、[信任决策顺序](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/project-trust.ts)和[交互界面](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts)。
