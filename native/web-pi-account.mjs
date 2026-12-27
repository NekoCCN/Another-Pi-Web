// This file also exports the challenge policy used by the workbench. Only the
// dedicated Node entry below may load the SDK or touch Pi's credential file.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const accountProviders = Object.freeze({
  "openai-codex": "OpenAI Codex",
  "github-copilot": "GitHub Copilot",
  "kimi-coding": "Kimi Code",
  meta: "Meta",
  xai: "xAI",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  openai: "OpenAI ChatGPT",
  radius: "Radius",
});

const devicePages = {
  "openai-codex": "https://auth.openai.com/codex/device",
  "github-copilot": "https://github.com/login/device",
  "kimi-coding": "https://www.kimi.com/code",
  meta: "https://auth.meta.com/oauth/device/",
  xai: "https://accounts.x.ai/oauth2/device",
};

// These are the endpoints the pinned built-ins contact, never URLs supplied
// by the browser or by an extension. Run this policy in the helper only.
function restrictProviderTraffic(provider) {
  const endpoints = {
    "openai-codex": ["https://auth.openai.com/api/accounts/deviceauth/usercode",
      "https://auth.openai.com/api/accounts/deviceauth/token", "https://auth.openai.com/oauth/token"],
    "github-copilot": ["https://github.com/login/device/code", "https://github.com/login/oauth/access_token",
      "https://api.github.com/copilot_internal/v2/token"],
    "kimi-coding": ["https://auth.kimi.com/api/oauth/device_authorization", "https://auth.kimi.com/api/oauth/token"],
    meta: ["https://auth.meta.com/oidc/device/authorization/", "https://auth.meta.com/oidc/device/token/",
      "https://api.meta.ai/muse-code/key"],
    xai: ["https://auth.x.ai/oauth2/device/code", "https://auth.x.ai/oauth2/token"],
    openrouter: ["https://openrouter.ai/api/v1/auth/keys"],
  };
  const request = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    // Permit listing existing models. Skip the optional policy-changing POST.
    const copilot = provider === "github-copilot" && (options?.method ?? "GET") === "GET" &&
      /^https:\/\/api(?:\.(?:individual|business|enterprise))?\.githubcopilot\.com\/models$/u.test(url);
    requireCondition(typeof url === "string" && (endpoints[provider].includes(url) || copilot));
    const result = await request(url, { ...options, redirect: "error" });
    if (provider === "openrouter" && !result.ok) {
      // Its built-in loopback page otherwise includes provider error details.
      await result.body?.cancel();
      return new Response(null, { status: result.status });
    }
    return result;
  };
}

export function supportsLogin(id) {
  return Object.hasOwn(devicePages, id) || id === "openrouter";
}

// Never pass arbitrary SDK instructions, links or query strings to the UI.
// A complete device URI is reduced to the allowlisted base + a separate code.
export function challenge(provider, url, userCode) {
  if (typeof url !== "string" || url.length > 1024) return;
  if (Object.hasOwn(devicePages, provider)) {
    if (typeof userCode !== "string" || !/^[A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8})?$/u.test(userCode) ||
        userCode.length < 6 || /^(?:TOKEN|SECRET|BEARER|SK-)/u.test(userCode)) return;
    const verificationUrl = devicePages[provider];
    const codeKey = provider === "meta" ? "code" : "user_code";
    if (url !== verificationUrl && url !== verificationUrl + "?" + codeKey + "=" + userCode) return;
    return { verificationUrl, userCode };
  }
  if (provider !== "openrouter" || userCode !== undefined) return;
  let target;
  try { target = new URL(url); } catch { return; }
  const callback = target.searchParams.get("callback_url");
  const proof = target.searchParams.get("code_challenge");
  if (!callback || !proof || !/^[A-Za-z0-9_-]{43}$/u.test(proof)) return;
  const match = /^http:\/\/127\.0\.0\.1:(\d{4,5})\/oauth\/callback\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.exec(callback);
  if (!match || +match[1] < 1024 || +match[1] > 65535) return;
  const query = new URLSearchParams({ callback_url: callback, code_challenge: proof, code_challenge_method: "S256" });
  const verificationUrl = "https://openrouter.ai/auth?" + query;
  if (verificationUrl === url) return { verificationUrl };
}

function requireCondition(value) {
  if (!value) throw new Error("Unavailable");
}

function checkOwned(path, directory, privateFile = false) {
  const info = lstatSync(path);
  requireCondition(directory ? info.isDirectory() : info.isFile());
  if (privateFile) requireCondition(info.nlink === 1 && info.size <= 4 * 1024 * 1024);
  if (process.platform !== "win32") {
    requireCondition(info.uid === process.getuid() || (!privateFile && info.uid === 0));
    requireCondition((info.mode & (privateFile ? 0o077 : 0o022)) === 0);
  }
}

// Hashes of package.json followed by all sorted dist/**/*.js and .json
// files in the official npm tarballs. Review the provider protocol and
// credential lock again before accepting a new distribution.
function verifyPackage(root, name, expected) {
  const files = [];
  let totalBytes = 0;
  function walk(prefix) {
    requireCondition(prefix.length < 280);
    const path = join(root, prefix);
    checkOwned(path, true);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      requireCondition(!entry.isSymbolicLink() && entry.name !== "node_modules");
      const file = prefix + "/" + entry.name;
      if (entry.isDirectory()) walk(file);
      else if (/\.(?:js|json)$/u.test(entry.name)) {
        requireCondition(files.length < 512);
        files.push(file);
      }
    }
  }
  checkOwned(root, true);
  walk("dist");
  const hash = createHash("sha256");
  for (const file of ["package.json", ...files.sort()]) {
    const path = join(root, file);
    checkOwned(path, false);
    totalBytes += lstatSync(path).size;
    requireCondition(totalBytes <= 16 * 1024 * 1024);
    hash.update(file).update("\0").update(readFileSync(path)).update("\0");
  }
  requireCondition(hash.digest("hex") === expected);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  requireCondition(pkg.name === "@earendil-works/" + name && pkg.version === "1.8.0");
}

async function loadSdk(binary, settingsOnly = false, packages = false, mcp = false, trust = false, mcpAuth = false) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  requireCondition(major > 22 || (major === 22 && minor >= 19));
  const cli = realpathSync(binary);
  const root = resolve(dirname(cli), "../..");
  const scope = dirname(root);
  requireCondition(cli === join(root, "dist", "bundle", "cli.js") &&
    basename(root) === "pi-coding-agent" && basename(scope) === "@earendil-works" &&
    basename(dirname(scope)) === "node_modules");
  checkOwned(scope, true);
  checkOwned(dirname(scope), true);
  verifyPackage(root, "pi-coding-agent", "77d4815fe172ad1e996ba6d774b1d93c1e4e9ca04c3dc3fa66523656f9a1ebd5");
  const file = name => pathToFileURL(join(root, "dist", "core", name + ".js")).href;
  const { createRequire, findPackageJSON } = await import("node:module");
  // Use the same lock as Pi's FileSettingsStorage, also for first creation.
  if (settingsOnly) {
    const { lockSync } = createRequire(file("settings-manager"))("proper-lockfile");
    if (trust) {
      const { ProjectTrustStore, getProjectTrustOptions } = await import(file("trust-manager"));
      return { lockSync, trust: { ProjectTrustStore, getProjectTrustOptions } };
    }
    if (mcp) {
      const dir = dirname(findPackageJSON("@earendil-works/pi-mcp", file("mcp-servers")));
      requireCondition(dir === join(scope, "pi-mcp") || dir === join(root, "node_modules", "@earendil-works", "pi-mcp"));
      requireCondition(realpathSync(dir) === dir);
      checkOwned(dirname(dir), true);
      checkOwned(dirname(dirname(dir)), true);
      verifyPackage(dir, "pi-mcp", "a258afc92f86c910d8effc318d73d52243087ea2926168332e2139fa96c26da6");
      const { validateMcpServerConfig } = await import(file("mcp-servers"));
      if (mcpAuth) {
        const runtime = file("../extensions/mcp/runtime");
        const ai = dirname(findPackageJSON("@earendil-works/pi-ai", runtime));
        requireCondition(ai === join(scope, "pi-ai") || ai === join(root, "node_modules", "@earendil-works", "pi-ai"));
        requireCondition(realpathSync(ai) === ai);
        checkOwned(dirname(ai), true);
        checkOwned(dirname(dirname(ai)), true);
        verifyPackage(ai, "pi-ai", "a3da06ef59cd1d982c5040796c8072b24fc31ba07ba976c2d360bb89d0482935");
        const { runMcpCommand } = await import(file("../extensions/mcp/cli"));
        const { McpOAuthCredentialStore } = await import(runtime);
        const { mcpNamespace } = await import(pathToFileURL(join(dir, "dist", "naming.js")).href);
        return { lockSync, validateMcpServerConfig, runMcpCommand, McpOAuthCredentialStore, mcpNamespace };
      }
      return { lockSync, validateMcpServerConfig };
    }
    return packages ? { lockSync, ...await import(file("package-manager")) } : { lockSync };
  }
  const dependency = findPackageJSON("@earendil-works/pi-ai", file("model-runtime"));
  const ai = dirname(dependency);
  // A prefix install can hoist pi-ai, a global npm install usually nests it.
  requireCondition(ai === join(scope, "pi-ai") || ai === join(root, "node_modules", "@earendil-works", "pi-ai"));
  requireCondition(realpathSync(ai) === ai);
  checkOwned(dirname(ai), true);
  checkOwned(dirname(dirname(ai)), true);
  verifyPackage(ai, "pi-ai", "a3da06ef59cd1d982c5040796c8072b24fc31ba07ba976c2d360bb89d0482935");
  const { ModelRuntime } = await import(file("model-runtime"));
  const { ReadOnlyAuthStorage, FileAuthStorageBackend } = await import(file("auth-storage"));
  return { ModelRuntime, ReadOnlyAuthStorage, FileAuthStorageBackend };
}

function checkProfile(profile) {
  requireCondition(isAbsolute(profile) && resolve(profile) === profile);
  // Validate the last existing ancestor even for a first login. Otherwise
  // the SDK could create a missing profile below a redirected directory.
  let ancestor = dirname(profile);
  while (true) {
    try {
      requireCondition(realpathSync(ancestor) === ancestor);
      break;
    } catch (error) {
      if (error?.code !== "ENOENT" || dirname(ancestor) === ancestor) throw error;
      ancestor = dirname(ancestor);
    }
  }
  const auth = join(profile, "auth.json");
  for (const [path, isDir] of [[profile, true], [auth, false]]) {
    try {
      checkOwned(path, isDir, !isDir);
      requireCondition(realpathSync(path) === path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return auth;
}

function revision(auth) {
  const file = lstatSync(auth, { bigint: true });
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("/");
}

// Replace just the top-level array, preserving other settings byte-for-byte
// (including numbers that would lose precision on a JSON round trip).
function editArray(source, config, key, patterns) {
  const encoded = JSON.stringify(patterns);
  if (!Object.hasOwn(config, key)) {
    const at = source.indexOf("{") + 1;
    return source.slice(0, at) + JSON.stringify(key) + ":" + encoded + (Object.keys(config).length ? "," : "") + source.slice(at);
  }
  let depth = 0, from = -1, to = -1;
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|[\[\]{}]/gu)) {
    const value = token[0];
    if (value === "{" || value === "[") depth++;
    else if (value === "}" || value === "]") {
      if (--depth === 1 && from >= 0 && to < 0) to = token.index + 1;
    } else if (depth === 1 && JSON.parse(value) === key &&
        /^\s*:/u.test(source.slice(token.index + value.length))) {
      requireCondition(from < 0);
      from = source.indexOf("[", token.index + value.length);
    }
  }
  requireCondition(from >= 0 && to > from);
  const updated = typeof patterns === "function" ? patterns(source.slice(from, to)) : encoded;
  return source.slice(0, from) + updated + source.slice(to);
}

function modelScope({ action, items, confirmed }, config, source) {
  const before = Object.hasOwn(config, "enabledModels") ? config.enabledModels : [];
  const valid = value => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(value);
  requireCondition(Array.isArray(before) && before.length <= 256 && before.every(valid));
  if (action === "scopeRead") return { view: { patterns: before } };
  requireCondition(action === "scopeSet" && confirmed === true && Array.isArray(items) && items.length <= 256);
  const patterns = items.map(item => Number.isInteger(item) ? before[item] : item.provider + "/" + item.modelId);
  requireCondition(patterns.every(valid));
  if (JSON.stringify(before) === JSON.stringify(patterns)) return { view: { patterns } };
  return { view: { patterns }, output: editArray(source, config, "enabledModels", patterns) };
}

async function settingsOperation(input, { lockSync, DefaultPackageManager, validateMcpServerConfig, trust, mcpCredentials }, inspect) {
  const { profile, action, revision: expected } = input;
  const path = join(profile, mcpCredentials ? "mcp-auth.json" : trust ? "trust.json" : validateMcpServerConfig ? "mcp.json" : "settings.json");
  const project = trust && await import("./web-pi-trust.mjs");
  const identity = () => {
    checkOwned(profile, true);
    requireCondition(isAbsolute(profile) && realpathSync(profile) === profile);
    const dir = lstatSync(profile, { bigint: true });
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file) {
      checkOwned(path, false, Boolean(mcpCredentials));
      requireCondition(file.nlink === 1 && file.size <= 1024 * 1024 && realpathSync(path) === path);
      if (process.platform !== "win32") requireCondition(file.uid === process.getuid() && (file.mode & 0o200));
    }
    const stamps = [dir.dev, dir.ino, file ? revision(path) : "missing"];
    if (project) stamps.push(project.trustIdentity(input, checkOwned));
    return createHash("sha256").update(stamps.join("/")).digest("hex");
  };
  identity();
  const release = trust ? lockSync(profile, { realpath: false, lockfilePath: path + ".lock" })
    : lockSync(path, { realpath: false });
  try {
    const current = identity();
    if ((action === "scopeSet" || action === "packageSet" || action === "mcpSet" || action === "trustSet") &&
        current !== expected) return { type: "conflict" };
    const exists = lstatSync(path, { throwIfNoEntry: false });
    let source = "{}";
    if (exists) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const file = fstatSync(fd);
        requireCondition(file.isFile() && file.ino === exists.ino && file.dev === exists.dev && file.size <= 1024 * 1024);
        source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
      } finally { closeSync(fd); }
    }
    requireCondition(identity() === current);
    const config = JSON.parse(source.replace(/^\uFEFF/u, ""));
    requireCondition(config && typeof config === "object" && !Array.isArray(config));
    const { view, output } = inspect
      ? await inspect(config, source, current, identity)
      : project
      ? project.trustSettings(input, config, source, trust)
      : DefaultPackageManager
      ? await (await import("./web-pi-packages.mjs")).packageSettings(input, config, source, DefaultPackageManager, editArray)
      : validateMcpServerConfig
      ? (await import("./web-pi-mcp.mjs")).mcpSettings(input, config, source, validateMcpServerConfig)
      : modelScope(input, config, source);
    if (identity() !== current) return { type: "conflict" };
    if (!output) return view.type ? view : { ...view, revision: current };
    requireCondition(Buffer.byteLength(output) <= 1024 * 1024);
    const staging = join(profile, ".scope-" + randomUUID());
    const fd = openSync(staging, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, output);
        if (exists && process.platform !== "win32" && exists.gid === fstatSync(fd).gid) fchmodSync(fd, exists.mode & 0o777);
        fsyncSync(fd);
      }
      finally { closeSync(fd); }
      if (identity() !== current) return { type: "conflict" };
      if (exists) renameSync(staging, path);
      else linkSync(staging, path);
    } finally {
      try { unlinkSync(staging); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    }
    return { ...view, revision: identity() };
  } finally { release(); }
}

async function operate({ profile, action, provider }, sdk, { send, signal, save }) {
  const auth = checkProfile(profile);
  const credentials = new sdk.ReadOnlyAuthStorage(auth);
  // Neither models.json nor project extensions may replace a built-in provider.
  const runtime = await sdk.ModelRuntime.create({ credentials, modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false, signal });
  const builtins = runtime.getProviders().filter(p => Object.hasOwn(accountProviders, p.id) &&
    typeof p.auth.oauth?.login === "function");
  const list = async () => {
    checkProfile(profile);
    const entries = await new sdk.ReadOnlyAuthStorage(auth).list({ signal });
    const kinds = new Map(entries.map(row => [row.providerId, row.type]));
    return builtins.map(({ id }) => ({ id, status: !kinds.has(id) ? "empty" :
      kinds.get(id) === "oauth" ? "oauth" : "blocked" }));
  };
  const previous = action === "logout" && lstatSync(auth, { throwIfNoEntry: false }) ? revision(auth) : undefined;
  const before = await list();
  signal.throwIfAborted();
  if (action === "read") return before;
  const selected = before.find(row => row.id === provider);
  requireCondition(selected);
  const login = action === "login";
  if (login ? selected.status !== "empty" || !supportsLogin(provider)
    : action !== "logout" || selected.status !== "oauth") return "conflict";

  let credential;
  let deadline = Date.now() + 900_000;
  if (login) {
    send({ type: "pending", providers: before });
    restrictProviderTraffic(provider);
    let sent = false;
    const interaction = {
      signal,
      async prompt(input) {
        signal.throwIfAborted();
        if (!sent && provider === "github-copilot" && input.type === "text" &&
            input.message === "GitHub Enterprise URL/domain (blank for github.com)") return "";
        if (!sent && provider === "openai-codex" && input.type === "select" &&
            input.options.some(option => option.id === "device_code")) return "device_code";
        // The SDK races this prompt with its local callback server. We never
        // accept pasted callbacks, passwords, enterprise domains or secrets.
        if (sent && provider === "openrouter" && input.type === "manual_code") {
          const pending = input.signal ? AbortSignal.any([input.signal, signal]) : signal;
          pending.throwIfAborted();
          return new Promise((_, reject) => pending.addEventListener("abort", () => reject(new Error()), { once: true }));
        }
        throw new Error("Unsupported prompt");
      },
      notify(event) {
        signal.throwIfAborted();
        if (event.type === "progress" || event.type === "info") return;
        requireCondition(!sent);
        let page;
        if (event.type === "device_code" && provider !== "openrouter") {
          page = challenge(provider, event.verificationUri, event.userCode);
          if (event.expiresInSeconds !== undefined) {
            requireCondition(Number.isSafeInteger(event.expiresInSeconds) && event.expiresInSeconds > 0);
            deadline = Math.min(deadline, Date.now() + event.expiresInSeconds * 1000);
          }
        } else if (event.type === "auth_url" && provider === "openrouter") {
          page = challenge(provider, event.url);
        }
        requireCondition(page);
        sent = true;
        send({ type: "challenge", ...page, expiresAt: deadline });
      },
    };
    credential = await builtins.find(p => p.id === provider).auth.oauth.login(interaction);
    signal.throwIfAborted();
    requireCondition(sent && Date.now() < deadline && credential?.type === "oauth" &&
      typeof credential.access === "string" && credential.access.length > 0 &&
      typeof credential.refresh === "string" && Number.isFinite(credential.expires) && credential.expires > Date.now());
    deadline = Math.min(deadline, credential.expires);
    // Commit only after the original browser has polled again. Closing it
    // while an OAuth provider was responding must not silently save a login.
    await save();
  }
  signal.throwIfAborted();
  requireCondition(Date.now() < deadline);
  checkProfile(profile);
  const storage = new sdk.FileAuthStorageBackend(auth);
  // Pi's standard serialized backend is used for both mutations. Check the
  // actual entry inside the same lock so a concurrent CLI cannot lose a key.
  const changed = await storage.withLockAsync(async content => {
    checkProfile(profile);
    signal.throwIfAborted();
    requireCondition(Date.now() < deadline && typeof content === "string");
    const accounts = JSON.parse(content.replace(/^\uFEFF/u, ""));
    requireCondition(accounts && typeof accounts === "object" && !Array.isArray(accounts));
    if (login ? Object.hasOwn(accounts, provider) :
        accounts[provider]?.type !== "oauth" || revision(auth) !== previous) return { result: false };
    if (login) accounts[provider] = credential;
    else delete accounts[provider];
    return { result: true, next: JSON.stringify(accounts, null, 2) };
  }, { signal });
  if (!changed) return "conflict";
  return await list();
}

// One operation and at most one commit receipt per process. No token, SDK
// exception, prompt text or internal diagnostic belongs on the wire.
export async function runAccountHelper(load = loadSdk) {
  const abort = new AbortController();
  const { signal } = abort;
  const cancel = () => abort.abort();
  const send = row => {
    signal.throwIfAborted();
    process.stdout.write(JSON.stringify(row) + "\n");
  };
  let pending = "";
  let begin, approve;
  const first = new Promise(resolve => { begin = resolve; });
  const save = () => new Promise(resolve => {
    approve = resolve;
    send({ type: "authorized" });
  });
  signal.addEventListener("abort", () => {
    begin?.();
    approve?.();
    setTimeout(() => process.exit(1), 500).unref();
  }, { once: true });
  process.once("SIGTERM", cancel);
  process.once("SIGINT", cancel);
  process.stdin.on("end", cancel);
  process.stdin.on("error", cancel);
  process.stdout.on("error", cancel);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", part => {
    pending += part;
    if (pending.length > 128 * 1024) return cancel();
    let index;
    while ((index = pending.indexOf("\n")) !== -1) {
      const row = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (begin) { begin(row); begin = undefined; }
      else if (approve && row === "save") { approve(); approve = undefined; }
      else return cancel();
    }
  });
  const timer = setTimeout(cancel, 910_000);
  try {
    const row = await first;
    const input = JSON.parse(row);
    requireCondition(input.action === "scopeSet" || row.length <= 16384);
    const packages = input.action === "packagesRead" || input.action === "packageSet";
    const mcpAuth = ["mcpAuthRead", "mcpLogin", "mcpLogout"].includes(input.action);
    const mcp = mcpAuth || input.action === "mcpRead" || input.action === "mcpSet";
    const trust = input.action === "trustRead" || input.action === "trustSet";
    const scope = packages || mcp || trust || input.action === "scopeRead" || input.action === "scopeSet";
    let sdk;
    try { sdk = await load(input.binary, scope, packages, mcp, trust, mcpAuth); }
    catch { send({ type: "unsupported" }); return; }
    signal.throwIfAborted();
    if (mcpAuth) {
      const { operateMcpAuth } = await import("./web-pi-mcp-auth.mjs");
      return send(await operateMcpAuth(input, sdk, { signal, send, save, settingsOperation }));
    }
    if (scope) return send(await settingsOperation(input, sdk));
    const providers = await operate(input, sdk, { send, signal, save });
    send(providers === "conflict" ? { type: "conflict" } : { type: "complete", providers });
  } catch {
    if (!signal.aborted) send({ type: "failed" });
  } finally {
    clearTimeout(timer);
    process.stdin.pause();
  }
}

if (process.argv[2] === "--pi-account" && basename(process.argv[1] ?? "") === "web-pi-account.mjs") {
  await runAccountHelper();
}
