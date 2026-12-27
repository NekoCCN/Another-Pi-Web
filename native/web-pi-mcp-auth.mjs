// The official pi mcp login/logout implementation owns discovery, PKCE,
// callback, token exchange and removal. The workbench limits its transport,
// lends it only one in-memory entry and publishes after explicit approval.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { edit, mcpSettings } from "./web-pi-mcp.mjs";

const invalid = () => { throw new Error("Unverified Pi MCP authorization"); };
const unsupported = { type: "unsupported" };
const conflict = { type: "conflict" };
const authEndpoint = /^\/(?:(?:oauth|oauth2|oauth\/v2)\/)?authorize$/u;
const tokenEndpoint = /^\/(?:(?:oauth|oauth2|oauth\/v2)\/)?(?:token|register)$/u;
const discovery = /^\/\.well-known\/(?:oauth-protected-resource|oauth-authorization-server|openid-configuration)(?:\/(?:mcp|oauth|oauth2))?$/u;
const allowedOrigin = url => (url.protocol === "https:" ||
  (url.protocol === "http:" && url.hostname === "127.0.0.1" && Number(url.port) > 1023)) &&
  !url.username && !url.password && !url.hash;

// Check the actual URL handed to the browser, independently of previous
// discovery requests. The CLI installs its own fresh loopback callback.
export function mcpChallenge(origin, address) {
  try {
    if (typeof address !== "string" || address.length > 4096) return false;
    const url = new URL(address);
    if (url.href !== address || !allowedOrigin(url) || origin !== url.origin || !authEndpoint.test(url.pathname)) return false;
    const query = url.searchParams;
    const allowed = new Set(["response_type", "client_id", "code_challenge", "code_challenge_method",
      "redirect_uri", "state", "scope", "prompt", "resource"]);
    for (const key of query.keys()) if (!allowed.delete(key)) return false;
    const redirect = new URL(query.get("redirect_uri"));
    const client = query.get("client_id") ?? "";
    return redirect.origin === "http://127.0.0.1:" + redirect.port && Number(redirect.port) > 1023 &&
      !redirect.username && !redirect.password && !redirect.hash && !redirect.search &&
      /^\/callback(?:\/[\w-]{12})?$/u.test(redirect.pathname) &&
      query.get("redirect_uri") === redirect.href && query.get("response_type") === "code" &&
      query.get("code_challenge_method") === "S256" && /^[\w-]{43}$/u.test(query.get("code_challenge") ?? "") &&
      /^[a-f0-9]{64}$/u.test(query.get("state") ?? "") &&
      /^(?:[a-z0-9_.:-]{1,192}|https:\/\/pi\.dev\/oauth\/(?:[\w-]{12}\/)?client\.json)$/iu.test(client) &&
      (!query.has("scope") || /^[\w:./ -]{1,512}$/u.test(query.get("scope"))) &&
      (!query.has("prompt") || query.get("prompt") === "consent") &&
      (!query.has("resource") || query.get("resource") === origin + "/mcp");
  } catch { return false; }
}

function restrictTraffic(origin, signal, login) {
  const fetch = globalThis.fetch;
  globalThis.fetch = async (address, options = {}) => {
    signal.throwIfAborted();
    const url = new URL(address);
    const method = options.method ?? "GET";
    if (!login || !allowedOrigin(url) || url.origin !== origin || url.search ||
        !(url.pathname === "/mcp" && ["GET", "POST", "DELETE"].includes(method) ||
          discovery.test(url.pathname) && method === "GET" || tokenEndpoint.test(url.pathname) && method === "POST")) invalid();
    return fetch(url, { ...options, redirect: "error", signal: options.signal
      ? AbortSignal.any([signal, options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  };
}

export async function operateMcpAuth(input, sdk, { signal, send, save, settingsOperation }) {
  const { name, action } = input;
  const login = action === "mcpLogin";
  const review = action === "mcpAuthRead";
  if (!/^[\w][\w-]{0,127}$/u.test(name) || (!review && input.confirmed !== true)) invalid();
  let selected;
  const inspect = async (publish, next) => settingsOperation(input, sdk, async (config, raw, revision, current) => {
    if (input.revision !== revision) return { view: conflict };
    const { servers, skipped } = mcpSettings({ action: "mcpRead" }, config, raw, sdk.validateMcpServerConfig).view;
    if (skipped || !servers.some(row => row.name === name && row.transport === "http")) return { view: unsupported };
    const server = config.mcpServers[name];
    if (server.headers || server.auth || server.oauth || server.command) return { view: unsupported };
    if (edit(raw, "mcpServers", groups => edit(groups, name, fields => edit(fields, "url", value => value))) !== raw) invalid();
    const url = new URL(server.url);
    if (!allowedOrigin(url) || url.origin + "/mcp" !== server.url) return { view: unsupported };
    const key = sdk.mcpNamespace(name) + "|" + url.href;
    const auth = await settingsOperation(input, { lockSync: sdk.lockSync, mcpCredentials: true },
      (states, source, authRevision) => {
        if (source.startsWith("\uFEFF") || edit(source, "", undefined) !== source ||
            Object.hasOwn(states, url.href) || Object.hasOwn(states, "__proto__")) return { view: unsupported };
        const present = Object.hasOwn(states, key);
        const state = states[key];
        if (present && (state?.serverUrl !== url.href || !state?.tokens?.access_token)) return { view: unsupported };
        if (!review && (input.origin !== url.origin || input.authRevision !== authRevision ||
            (login ? present || server.enabled === false : !present))) return { view: conflict };
        if (!publish) {
          selected = { url: url.href, key, state };
          return { view: { type: "review", origin: url.origin, authRevision, present, enabled: server.enabled !== false } };
        }
        signal.throwIfAborted();
        if (current() !== revision || key !== selected.key ||
            (login ? next?.serverUrl !== url.href || !next?.tokens?.access_token : next !== undefined)) return { view: conflict };
        const output = edit(source, key, next);
        const after = JSON.parse(output);
        if (login) states[key] = next;
        else delete states[key];
        if (JSON.stringify(after) !== JSON.stringify(states)) invalid();
        return { view: { type: "complete" }, output };
      });
    // The outer transaction holds the config lock. Only the inner transaction
    // ever publishes, and only to the private MCP credential file.
    const { revision: _, ...view } = auth;
    return { view };
  });
  const snapshot = await inspect(false);
  if (review || snapshot.type !== "review") return snapshot;
  if (!login && action !== "mcpLogout") invalid();
  const { key, url, state } = selected;
  let memory = JSON.stringify(state ? { [key]: state } : {});
  const credentials = new sdk.McpOAuthCredentialStore({
    withLock(update) {
      signal.throwIfAborted();
      const { result, next } = update(memory);
      if (next !== undefined) {
        if (Buffer.byteLength(next) > 256 * 1024 || Object.keys(JSON.parse(next)).some(id => id !== key)) invalid();
        memory = next;
      }
      return result;
    },
  });
  restrictTraffic(snapshot.origin, signal, login);
  const temp = mkdtempSync(join(tmpdir(), "another-pi-mcp-"));
  const cleanup = () => rmSync(temp, { recursive: true, force: true });
  signal.addEventListener("abort", cleanup, { once: true });
  let opened = false;
  try {
    writeFileSync(join(temp, "mcp.json"), JSON.stringify({ mcpServers: { [name]: { url } } }), { flag: "wx", mode: 0o600 });
    const status = await sdk.runMcpCommand(login ? ["login", name, "--timeout", "180"] : ["logout", name], {
      agentDir: temp, cwd: temp, credentials, providerToken: invalid, log() {}, error() {},
      openUrl(address) {
        if (opened || !login || !mcpChallenge(snapshot.origin, address)) invalid();
        opened = true;
        send({ type: "challenge", url: address });
      },
    });
    if (status !== 0 || opened !== login) return unsupported;
  } finally { signal.removeEventListener("abort", cleanup); cleanup(); }
  if (login) await save();
  signal.throwIfAborted();
  return inspect(true, JSON.parse(memory)[key]);
}
