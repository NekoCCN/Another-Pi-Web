<h1 align="center">Another Pi Web</h1>

<p align="center"><strong>A self-hosted workspace for Pi CLI</strong><br>Resume a terminal session, compare branches, and review tool calls from a browser.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/another-pi-web"><img alt="npm" src="https://img.shields.io/npm/v/another-pi-web?style=flat-square&amp;logo=npm&amp;color=cb3837"></a>
  <a href="#installation"><img alt="Bun 1.3 or later" src="https://img.shields.io/badge/Bun-1.3%2B-f2ceab?style=flat-square&amp;logo=bun"></a>
  <a href="https://github.com/earendil-works/pi/tree/v1.8.0/packages/coding-agent"><img alt="Tested with Pi 1.8.0" src="https://img.shields.io/badge/Pi-1.8.0-3468b5?style=flat-square"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-137c70?style=flat-square"></a>
</p>

<p align="center"><a href="#installation"><strong>Quick start</strong></a> · <a href="#features">Features</a> · <a href="#contents">Contents</a> · <a href="#development">Development</a> · <a href="README.zh-CN.md">简体中文</a></p>

<table align="center" width="100%">
<tr>
<td width="33%" align="center"><a href="#working-across-sessions"><strong>Session tree</strong></a><br>Bookmark a turn and try another branch</td>
<td width="34%" align="center"><a href="#model-selection-and-project-instructions"><strong>Model rotation</strong></a><br>Compare browser favorites with Pi defaults</td>
<td width="33%" align="center"><a href="#using-codex-plugins"><strong>Codex plugins</strong></a><br>Bring selected resources into one Pi session</td>
</tr>
</table>

![Pi session list, coding conversation and tool settings](docs/screenshots/workbench.png)

## Features

Another Pi Web connects to the installed [Pi CLI over RPC](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/rpc-commands.md). It uses the layout and interaction patterns of [OmO Web](https://github.com/NekoCCN/OmO-Web) and runs independently of OmO.

- [Session history](#working-across-sessions). Preview Pi journals by project, recover a draft, switch branches or export a complete tree.
- [Terminal access](#workspace-selection-and-terminal-access). Follow a shared terminal in read-only mode or attach to steer a running turn.
- [Parallel execution](#parallel-execution). Dispatch local Pi tasks or external ACP agents, inspect their output and stop individual workers.
- [Accounts and models](#accounts-and-local-models). Sign in to supported providers, choose a model and manage a local llama.cpp router.
- [Packages and tools](#packages-and-mcp). Review project trust, enable individual resources and control which MCP tools the model can see.
- [Results](#files-and-interactive-results). Download artifacts, interact with forms and open a development server on a phone through a protected workspace.

## Contents

| Area | Sections |
| --- | --- |
| Getting started | [Installation](#installation) · [Local packages](#local-packages) |
| Sessions | [History](#working-across-sessions) · [Terminal sharing](#workspace-selection-and-terminal-access) · [Commands](#messages-and-commands) · [Import and export](#journal-checks-and-recovery) |
| Execution | [Subagents](#parallel-execution) · [ACP](#external-agents) · [Context and prompts](#model-selection-and-project-instructions) · [Accounts](#accounts-and-local-models) |
| Extensions | [Packages and MCP](#packages-and-mcp) · [Codex plugins](#using-codex-plugins) |
| Review | [Previews](#development-server-previews) · [Files and GenUI](#files-and-interactive-results) · [Sharing](#sharing-a-conversation) · [Mobile](#mobile-layout-and-appearance) |
| Operations | [HTTPS](#direct-https) · [Reverse proxy](#reverse-proxy) · [Services](#service-lifecycle) · [Configuration](#configuration-reference) |
| Contributors | [Source map](#source-map) · [HTTP and events](#http-and-events) · [Checks](#checks-and-packaging) · [Troubleshooting](#troubleshooting) |

## Installation

Install [Bun](https://bun.com/docs/installation) 1.3 or later and [Pi CLI](https://github.com/earendil-works/pi/tree/v1.8.0/packages/coding-agent). The tested Linux setup uses Bun 1.4.5 and the official Pi 1.8.0 npm package, which requires Node.js 22.19.0 or later. Install the launcher and run it from your project directory.

```sh
npm install -g another-pi-web
another-pi-web
```

### From source

```sh
pi --version
git clone https://github.com/NekoCCN/Another-Pi-Web.git
cd Another-Pi-Web
bun install --frozen-lockfile
bun run start
```

Open [127.0.0.1:4319](http://127.0.0.1:4319), check **Pi accounts** at the bottom of the sidebar, select a workspace and start a session. Try asking Pi to identify the project's test command without changing files. Expand the tool calls to see how Pi found the answer.

The default workspace is the launch directory. To work on an existing project, stop the server and reuse the browser build with

```sh
ANOTHER_PI_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun run serve
```

### Local packages

Run `bun run npm:pack` in the checkout to build both archives. The following Linux commands verify and install the launcher package from disk. Bun and Pi must still be available on the host.

```sh
cd dist/npm
sha256sum -c another-pi-web-0.1.2.tgz.sha256 &&
npm install --global --offline --ignore-scripts ./another-pi-web-0.1.2.tgz
another-pi-web --version
```

From a project directory, run `another-pi-web tui` to choose the workspace and access settings. Use `another-pi-web serve` for foreground startup from environment variables. See the [launcher guide](packaging/npm/README.md) for service settings and removal.

Alternatively, run the bundled server directly. From the repository root, substitute an existing workspace path in the following commands.

```sh
cd dist
sha256sum -c another-pi-web-0.1.2.tar.gz.sha256 &&
tar xzf another-pi-web-0.1.2.tar.gz &&
ANOTHER_PI_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun --no-env-file another-pi-web-0.1.2/dist/server.js
```

## Working across sessions

The sidebar groups Pi history by working directory. Open a preview before resuming a session. The session header offers branching, copying, renaming, archiving and, where available, a handoff to the CLI.

To compare two approaches to a change, open **Overview → Session tree** and bookmark the turn before the first implementation. Return to that bookmark when Pi is idle. Selecting an earlier user message can replace your draft with the original text. Edit it before sending the alternative request. An optional summary of the branch you leave calls the model and may incur charges. [Session tree and bookmarks](docs/pi-tree-models.md) describes how Pi records labels and handles concurrent changes.

### Workspace selection and terminal access

Web sessions start their own `pi --mode rpc` process. To share an interactive terminal on Linux, run this command in a second shell from the **exact directory** authorized in the workspace list. Replace the extension path with the absolute path to this checkout.

```sh
pi -e /absolute/path/to/Another-Pi-Web/native/web-pi-terminal.mjs
```

Both processes need the same OS user and Pi profile. Keep the extension beside `web-pi-history.mjs`. Open the live terminal list in the sidebar.

- **Follow** shows recent user and assistant text. Tool output, thinking and dialogs stay in the terminal.
- **Connect** lets you send text, steer, queue a follow-up or stop a turn. Answer native dialogs in the terminal.
- **Disconnect** leaves the terminal and its current task running. To continue independently, wait for an idle turn and copy the session.

An ordinary Pi terminal without the [sharing extension](docs/pi-terminal.md) does not participate in the workbench's journal locking. Close it before reopening or moving the same journal elsewhere.

### Messages and commands

Type `/` to search commands, `@` to reference a workspace file or use the paperclip to attach input. Pick a model, thinking level and mode beside the composer. While Pi works, inspect streamed output, respond to approvals, steer the current turn or queue the next request.

| Command | Action |
| --- | --- |
| `/help` · `/keybindings` | Browse Web commands and keyboard shortcuts |
| `/tools` · `/mode` | Review allowed tools, approvals and session mode |
| `/queue` · `/retry` | Inspect pending input and adjust delivery and retry settings |
| `/skills` · `/templates` | Insert an invocation at the start of a draft for review |
| `/extensions` · `/reload` | Inspect loaded resources or request a reload |
| `/tasks` · `/todo` | Inspect reported work, status and history |
| `/quit` · `/exit` | Confirm closing an idle session while keeping its history and the server running |

When stopping a Web turn, the workbench asks Pi to [return queued messages](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/rpc-commands.md#clear_queue). Append any returned text to the draft before refreshing the page. Reattach images manually.

### Journal checks and recovery

- `/history-check` compares the idle session's Pi v3 JSONL journal with the RPC entries. It reports inconsistencies without rewriting the file.
- `/export` saves HTML or downloads JSONL for the current branch or the entire tree. Raw journals may include abandoned branches, prompts, secrets and tool results.
- `/import` checks a trusted journal against the exact working directory and creates a copy with a new ID after confirmation. Refresh CLI history to open it.
- Removing a CLI record moves the idle journal to a local quarantine directory. It still takes disk space. Recovery from the session overview keeps the backup.

JSONL downloads require a direct local connection. Import and browser recovery require compatible Linux x64, glibc and filesystem support. Review [journal limits and manual recovery](docs/pi-history.md) before moving records.

## Parallel execution

Open `/tasks` to inspect this session’s workers, including tasks started by the model. Expand a task for its model, output and conversation. You can message or cancel a live worker. In `/agents`, choose **Run a subagent** and pick the local worker or an ACP backend directly. Roles and categories are optional.

For parallel tasks, open **Floating reader** and switch workers from the menu at the top. Each conversation has its own tool calls and results. The visible reader checks active tasks about every 750 ms and previews output when the backend streams it.

In standard mode, the [Pi extension](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) registers `subagent`. If another extension already owns that name, the Web tool uses `omo_subagent`. If both are taken, both existing tools stay in place. The **Pi plugin calls** section links supported `pi-subagents` calls in this conversation back to their messages. A background launch receipt does not establish that the child finished.

Expand several children at once under **Pi plugin calls**. On Linux with the native Pi session directory, the workbench verifies foreground `pi-subagents` runs launched as `tasks[]` in the current process. Each open card refreshes about every 800 ms while active and shows up to 32 recent entries of 2,048 characters each. Older sessions, background runs and unverified children show only the progress and summaries the plugin supplies.

To try it, ask the model to list available backends and delegate a small read-only task. Confirm the destination and prompt in the workbench. The Web tool accepts a `prompt` alone for local work or a `backend` for ACP. It also accepts `subagent_type` or `category`. Choose only one target. Set `run_in_background` to keep working while the child runs. The tool can list recent delegated tasks, query a backend's models, or use `task_id` to read output or cancel a run.

Local workers inherit the session mode, tools and approval settings. Finish local tasks before changing permissions. Each worker can consume model quota.

### External agents

Local tasks work without configuration. To add a trusted ACP program, set `ANOTHER_PI_WEB_ACP_MANIFEST` to the absolute path of a private JSON file. Replace the example executable and arguments with the actual ACP command.

```json
{ "version": 1, "roles": { "external-demo": { "command": "/absolute/path/to/agent", "args": ["--acp"] } } }
```

Select the backend, role and model for the task. Check temporary overrides before dispatch. External agents run local programs with their own permission and approval policies.

If you already use Extra, select `~/.omo/acp-manifest.json` under **Pi runtime → Choose ACP manifest** in the launcher. For `serve`, pass the path explicitly.

```sh
ANOTHER_PI_WEB_ACP_MANIFEST="$HOME/.omo/acp-manifest.json" another-pi-web serve
```

Open **Extensions → ACP backends** with `/extensions` to check models and sign-in status. Use `/agents` to edit **Roles and categories** or **Run a subagent**. This workbench saves overrides separately and leaves the Extra manifest untouched. Each backend uses its own login. Verification and dispatch may consume quota.

For each role or category, choose **Follow backend default** to read the current model on each run, or select a fixed model from the live list. You can save a Thinking level separately. If a future model rejects it, the task stops before sending the prompt. A one-time model selection leaves the saved binding unchanged.

## Model selection and project instructions

Use `/models` to filter available models and pin a rotation order for this browser. Open `/scoped-models` to compare it with the models Pi resolved for this session. Copy that list into the browser or explicitly save global rules for **new** sessions. Existing sessions keep their scope. Review [wildcard and thinking-level behavior](docs/pi-tree-models.md) before replacing a rule.

Open the **Prompt library** with `/prompts` to save project instructions. Insert them manually, apply them on the first turn and after compaction, or attach them to each ordinary input. Use `/context` to review compaction thresholds and `/status` to inspect reported usage and cache statistics. Availability depends on the model and CLI.

### Accounts and local models

Use **Pi accounts** or `/login` from a direct, local foreground instance with a verified official npm installation of Pi 1.8.0. Start or cancel authorization for GitHub Copilot, Kimi Code, Meta, OpenAI Codex, OpenRouter or xAI. Manage other providers and custom credentials in Pi. Signing out with `/logout` affects sessions sharing that profile. See [provider support](docs/pi-account.md).

Open `/llama` to query Pi's configured loopback llama.cpp router. Load or unload a model, download a repository, pause a download or sync the model list. Changes affect other clients using that router. See [local model controls](docs/pi-local.md) for supported operations.

## Packages and MCP

1. Review the project code and use `/trust` to check or save the [trust decision](docs/pi-trust.md) for the current directory.
2. Open `/packages`, `/plugins` or `/config` to filter extensions, skills, templates and themes by source. To register a [local Pi package](docs/pi-packages.md), place it under the Pi profile's `packages/` directory. Registration initially disables all its resources.
3. Enable the resources you need, then use `/reload` or start another session. Loading enabled extensions can execute code and install dependencies. Pi tool selection does not provide an OS sandbox.

Use `/mcp` to inspect connections and tool counts, reconnect eligible servers or change a server's personal defaults. Check individual overrides before relying on a visibility change. Supported same-origin HTTP setups offer OAuth sign-in and local sign-out. Use the Pi terminal for cross-origin authorization, custom credentials or new servers. See [MCP settings](docs/pi-mcp.md).

### Using Codex plugins

Open **Extensions → Browse Codex plugins** or enter `/codex-plugins` or `/plugin-bridge` on a direct local foreground instance. The [plugin bridge](docs/plugin-bridge.md) reads the selected Codex profile and cached plugins.

- For one request, preview a skill or fill in template arguments and append the expanded text to your draft. Nothing is sent automatically.
- For repeated use, select up to 24 resources, review their origins and invocation names and confirm a new session in the same directory. Reopening history requires selecting the resources again.
- Manual-only skills remain manual. Only compatible credential-free HTTPS or loopback HTTP MCP endpoints can transfer. Tokens, headers, launch commands, Codex hooks and apps stay with Codex.

## Development server previews

On a password-protected instance, ask Pi to use `send_link` with a URL reachable from the host, such as `http://127.0.0.1:5173/settings`. Open the resulting preview from the conversation on a second device. The development server can keep listening on loopback.

### Origin grants and expiration

A preview grants access to the target origin, including other paths on that origin. Only share trusted servers. To limit destinations, set `ANOTHER_PI_WEB_LINK_ORIGINS` to a comma-separated list of canonical HTTP origins on IPv4 loopback or private addresses, without paths or trailing slashes.

Links expire after 30 minutes of inactivity or eight hours total. Up to five previews can be active per session and 20 per server.

## Files and interactive results

Ask Pi to use `send_file` for a downloadable snapshot of a workspace file. PNG, JPEG, GIF and WebP also preview inline. For interactive results, the `render_genui` tool can present [forms](docs/genui-examples.json), [relationship diagrams](docs/genui-relations.json), [practice exercises](docs/genui-practice.json) and [other diagrams](docs/genui-diagrams.json).

### Sharing a conversation

Use `/share` to prepare editable Markdown from the current branch's user and assistant text. Remove sensitive content before copying, downloading or using the system share sheet. A local foreground instance can also verify the signed-in GitHub account through `gh` and publish the reviewed text after you type `GIST` and confirm. **Anyone with a secret Gist link can read it.** See [sharing and diagnostics](docs/pi-local.md).

## Mobile layout and appearance

Open `/theme` to choose English or Simplified Chinese, adjust light and dark appearance or select **Browse Pi themes**. Preview a supported static JSON theme in both modes before applying its palette to this browser. Select a built-in palette to reset it. Applying colors leaves the terminal configuration unchanged.

<p align="center">
  <img src="docs/screenshots/mobile.png" width="320" alt="Pi model providers on a phone in dark mode">
  <img src="docs/screenshots/model-scope.png" width="320" alt="Current model scope and global rotation rules on a phone">
</p>

Screenshots use an isolated profile, the real Pi CLI and model responses from a local test server.

## Deployment

Anyone with workspace access can read sessions and invoke local tools. Keep the default loopback listener for personal use. Before connecting remotely, set a password and configure HTTPS. The browser password is independent of Pi provider credentials.

### Direct HTTPS

The [launcher](packaging/npm/README.md) can create a self-signed certificate with OpenSSL 1.1.1 or later. For an existing PEM certificate, use the following example with your own interface address, hostname and file paths. The certificate must cover the hostname and the origin must match the fixed port.

```sh
another-pi-web password-file "$HOME/.another-pi-web-password"
ANOTHER_PI_WEB_PASSWORD_FILE="$HOME/.another-pi-web-password" \
ANOTHER_PI_WEB_HOST=192.168.1.20 \
ANOTHER_PI_WEB_ORIGIN=https://pi.example.com:4319 \
ANOTHER_PI_WEB_TLS_CERT=/path/to/cert.pem \
ANOTHER_PI_WEB_TLS_KEY=/path/to/key.pem \
another-pi-web serve
```

### Reverse proxy

For TLS termination at a reverse proxy, keep the upstream on loopback, set `ANOTHER_PI_WEB_PASSWORD_FILE` and set `ANOTHER_PI_WEB_PROXY_ORIGIN` to the public HTTPS origin, such as `https://pi.example.com`. Preserve the browser's Host header and disable buffering for the event stream. Keep account management and direct shell access on the local foreground instance.

### Service lifecycle

Stop the foreground server before registering a service on the same port. Linux uses a systemd user unit and Windows uses a scheduled task for the current user. Services read saved launcher settings when they start.

```sh
another-pi-web service register
another-pi-web service status
```

Use `start`, `stop` and `restart` as needed. Run `another-pi-web service unregister` before uninstalling the launcher.

### Configuration reference

| Variable | Purpose |
| --- | --- |
| `ANOTHER_PI_WEB_BIN` | Pi executable or JavaScript entry point. Defaults to `pi` on PATH |
| `ANOTHER_PI_WEB_CLI_AGENT_DIR` | Pi profile. Falls back to `PI_CODING_AGENT_DIR`, then `~/.pi/agent` |
| `ANOTHER_PI_WEB_DATA` | Workbench data. Defaults to `~/.another-pi-web` |
| `ANOTHER_PI_WEB_WORKSPACES` | Project paths separated by `:` on Linux and macOS or `;` on Windows |
| `ANOTHER_PI_WEB_HOST` · `ANOTHER_PI_WEB_PORT` | Defaults to `127.0.0.1:4319`. HTTP accepts port `0` for automatic assignment |
| `ANOTHER_PI_WEB_LANG` | Launcher and server language, `en` or `zh-CN` |
| `ANOTHER_PI_WEB_ALLOW_SHELL` | Direct shell access is off by default. Set to `1` only for a trusted, direct local foreground instance |
| `ANOTHER_PI_WEB_ATTACHMENT_QUOTA_BYTES` | Positive integer limiting attachment storage |
| `ANOTHER_PI_WEB_ACP_MANIFEST` | Private JSON file describing trusted external agents |

## Development

### Source map

| Path | Responsibility |
| --- | --- |
| [src/main.ts](src/main.ts) · [src/server.ts](src/server.ts) | Startup, workspaces, HTTP routes and events |
| [src/provider/](src/provider/) · [native/](native/) | Pi RPC, journal handling and companion extensions |
| [src/orchestration/](src/orchestration/) | Agent execution and ACP integration |
| [src/web/](src/web/) · [public/](public/) | Browser controls, layout and assets |
| [packaging/npm/](packaging/npm/) | Launcher, access settings and service management |

### HTTP and events

The browser initializes via `/api/bootstrap`, lists sessions through `/api/sessions` and receives server-sent events from `/api/events`. See [protocol definitions](src/protocol.ts) and [command ownership](src/command-ownership.ts) when adding a Web control. Review [DESIGN.md](DESIGN.md) for interaction conventions.

### Checks and packaging

```sh
bun run check
bun run verify:native
bun run test
bun run npm:pack
```

Rebuild changed browser assets with `bun run build` before using `bun run serve`. The native checks cover Pi, HTTP and browser integration. The full test command builds first. See the [verification guide](docs/VERIFY.md) for real CLI, Chrome, TLS and platform-specific prerequisites. Packaging writes archives and SHA-256 files under `dist/` and `dist/npm/` without publishing them.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Pi is missing or the wrong version starts | Run `pi --version` in the server's environment and check `ANOTHER_PI_WEB_BIN`. Use `/changelog` for the installed official package's release notes |
| History or a shared terminal is missing | Match the exact project path and Pi profile. Confirm the terminal loaded the sharing extension |
| A journal is busy | Finish the active turn and close other writers. Do not remove locks while Pi is running |
| Account changes or plugin loading are unavailable | Use a direct local connection to a manually started instance and check the installation requirements |
| A preview is unavailable | Check password protection, the origin list, link expiration and reachability from the host |
| A turn failed | Use `/bug` or `/debug` to download a local ZIP. Optional raw logs may contain sensitive data. Inspect the archive before sharing |

Based on [OmO Web](https://github.com/NekoCCN/OmO-Web). Original notices are retained under the [MIT license](LICENSE).
