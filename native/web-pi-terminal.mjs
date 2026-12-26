// Opt-in only. Launch interactive Pi with -e /path/to/web-pi-terminal.mjs.
// This endpoint intentionally has no raw RPC, shell, dialog or shutdown command.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { claimPiJournal } from "./web-pi-history.mjs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const commands = ["get_protocol_info", "list_sessions", "get_state", "get_messages", "get_entries", "set_client_info",
  "attach_session", "release_attachment", "prompt", "steer", "follow_up", "interrupt"];
const digest = value => createHash("sha256").update(value).digest("hex");
const refused = code => { throw new Error(code); };
const uid = process.getuid?.();
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxFrame = 400_000; // 64k UTF-16 code units even with JSON escaping.

// Match the reader in src/terminal-registry.ts. Never chmod an existing directory,
// trust a symlink, or write through a group- or world-writable ancestor.
function checkDirectory(path, privateEnd = false) {
  const chain = [];
  for (let current = path; ; current = dirname(current)) {
    chain.unshift(current);
    if (current === dirname(current)) break;
  }
  let sticky = false;
  for (const component of chain) {
    const info = lstatSync(component);
    if (!info.isDirectory() || (uid !== info.uid && (sticky || info.uid !== 0))) refused("unsafe_directory");
    sticky = (info.mode & 0o022) !== 0;
    if (sticky && (info.uid !== 0 || !(info.mode & 0o1000))) refused("unsafe_directory");
    if (component === path && (info.uid !== uid || sticky || (privateEnd && (info.mode & 0o7777) !== 0o700))) {
      refused("unsafe_directory");
    }
  }
  return path;
}

function privateDirectory(path) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  return checkDirectory(path, true);
}

function socketPath(profile, instance) {
  const filename = "t-" + digest(instance).slice(0, 16) + ".sock";
  let root = join(profile, "rpc");
  if (Buffer.byteLength(join(root, "tui", filename)) > 103) {
    const name = "senpi-rpc-" + digest(profile).slice(0, 8);
    root = join(tmpdir(), name);
    if (Buffer.byteLength(join(root, "tui", filename)) > 103) root = join("/tmp", name);
    // Check the parent before creating a new private directory in it. A root-
    // owned sticky directory can itself be the parent (typically /tmp).
    const base = dirname(root);
    const info = lstatSync(base);
    if (!(info.isDirectory() && info.uid === 0 && (info.mode & 0o1000) && realpathSync(base) === base)) checkDirectory(base);
  }
  return join(privateDirectory(join(privateDirectory(root), "tui")), filename);
}

const secureFile = (path, data) => writeFileSync(path, Buffer.isBuffer(data) ? data : JSON.stringify(data),
  { flag: "wx", mode: 0o600 });
const cleanup = operation => { try { operation(); } catch { /* Do not remove unexpected registry contents. */ } };

async function publish(instance, connect) {
  const profile = checkDirectory(resolve(getAgentDir()));
  const registry = privateDirectory(join(profile, "rpc-host-daemon"));
  const socket = socketPath(profile, instance);
  const endpoint = join(registry, digest(socket).slice(0, 16));
  const secret = randomBytes(32);
  const server = createServer(peer => connect(peer, secret));
  const writer = { pid: process.pid, startTime: new Date(Date.now() - process.uptime() * 1000).toISOString() };
  const generation = "generations/" + instance;
  let directory;
  let secretWritten = false;
  function close() {
    process.off("exit", close);
    if (directory) {
      // No recursive deletion. Remove only files created by this instance.
      const current = directory;
      directory = undefined;
      cleanup(() => {
        checkDirectory(current, true);
        cleanup(() => unlinkSync(join(current, "endpoint.json")));
        cleanup(() => unlinkSync(join(current, "host.pid")));
        cleanup(() => {
          checkDirectory(join(current, generation), true);
          unlinkSync(join(current, generation, "host.pid"));
        });
        cleanup(() => rmdirSync(join(current, generation)));
        cleanup(() => rmdirSync(join(current, "generations")));
        cleanup(() => rmdirSync(current));
      });
    }
    if (server.listening) server.close();
    if (secretWritten) {
      secretWritten = false;
      cleanup(() => { checkDirectory(dirname(socket), true); unlinkSync(socket + ".secret"); });
    }
  }
  try {
    secureFile(socket + ".secret", secret);
    secretWritten = true;
    await new Promise((ready, fail) => {
      server.once("error", fail);
      server.listen(socket, () => {
        server.off("error", fail);
        server.on("error", close);
        ready();
      });
    });
    server.unref();
    chmodSync(socket, 0o600);
    directory = mkdtempSync(join(registry, ".pi-"));
    privateDirectory(join(directory, "generations"));
    privateDirectory(join(directory, generation));
    secureFile(join(directory, generation, "host.pid"), {
      instance_id: instance, generation: 0, launchProfileId: "tui", socket, writer,
      pid: writer.pid, processStartTime: writer.startTime,
    });
    secureFile(join(directory, "host.pid"), { layout: 2, instance_id: instance, generation_dir: generation, writer });
    secureFile(join(directory, "endpoint.json"), {
      layout: 2, registry_version: 1, endpoint_kind: "tui", socket, created_at: new Date().toISOString(),
    });
    renameSync(directory, endpoint);
    directory = endpoint;
    process.once("exit", close);
    return close;
  } catch (error) {
    close();
    throw error;
  }
}

function plainText(message) {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.filter(block => block.type === "text" && typeof block.text === "string")
    .map(block => block.text).join("\n");
}

function visible(message, limit = 16_000) {
  if (message?.role !== "user" && message?.role !== "assistant") return;
  const text = plainText(message);
  if (!text.trim()) return;
  const content = text.slice(0, limit).replace(/[\ud800-\udbff]$/u, "");
  return { role: message.role, content, timestamp: message.timestamp, clipped: content.length < text.length };
}

function transcript(manager, partial) {
  const branch = manager.getBranch();
  const messages = [];
  let remaining = 128_000;
  let historyTruncated = false;
  for (let index = branch.length; index >= 0; index--) {
    const entry = branch[index];
    const message = index === branch.length ? partial : entry.type === "message" ? entry.message : undefined;
    const row = visible(message, Math.min(16_000, remaining));
    if (!row) continue;
    if (remaining === 0 || messages.length === 100) { historyTruncated = true; break; }
    const { clipped, ...value } = row;
    historyTruncated ||= clipped;
    remaining -= value.content.length;
    messages.push(value);
  }
  return { messages: messages.reverse(), ...(historyTruncated && { historyTruncated }) };
}

// The web peer uses exactly one outstanding request. Authenticate the first 32
// raw bytes before any JSON parsing; an unauthenticated socket never sees events.
function accept(peer, secret, clients, handle) {
  peer.on("error", () => peer.destroy());
  if (clients.size >= 24) return peer.destroy();
  let authenticated = false;
  let busy = false;
  let used = 0;
  const buffer = Buffer.allocUnsafe(maxFrame);
  const client = {
    attached: false, identified: false,
    close: () => peer.destroy(),
    write(frame) {
      if (!authenticated || peer.destroyed) return;
      if (peer.writableLength > 1_048_576) return peer.destroy();
      peer.write(JSON.stringify(frame) + "\n");
    },
  };
  clients.add(client);
  peer.unref();
  const authDeadline = setTimeout(client.close, 2_000);
  peer.once("close", () => { clearTimeout(authDeadline); clients.delete(client); });
  peer.setTimeout(5_000, client.close);
  async function request(value) {
    const { id, type: command } = value;
    if (typeof id !== "string" || !/^web-\d{1,16}$/u.test(id) || !commands.includes(command)) return peer.destroy();
    const envelope = { id, type: "response", command };
    try {
      const data = await handle(client, value);
      client.write({ ...envelope, success: true, data });
    } catch (error) {
      // Never replay after an uncertain outcome, or forward extension errors
      // (which may contain file paths or user data) over the wire.
      const code = error?.message;
      if (!["session_busy", "held_draft", "turn_conflict", "client_message_id_conflict", "session_not_attached",
        "session_identity_mismatch", "invalid_input"].includes(code)) return peer.destroy();
      client.write({ ...envelope, success: false, errorCode: code });
    } finally {
      busy = false;
      peer.setTimeout(client.attached ? 0 : 5_000);
    }
  }
  peer.on("data", chunk => {
    if (busy || used + chunk.length > buffer.length) return peer.destroy();
    const offset = authenticated ? used : 0;
    used += chunk.copy(buffer, used);
    if (!authenticated) {
      if (used < secret.length) return;
      if (!timingSafeEqual(buffer.subarray(0, secret.length), secret)) return peer.destroy();
      clearTimeout(authDeadline);
      authenticated = true;
      buffer.copy(buffer, 0, secret.length, used);
      used -= secret.length;
    }
    if (!used) return;
    const line = buffer.subarray(0, used).indexOf(10, offset);
    if (line === -1) return;
    if (line !== used - 1) return peer.destroy();
    try {
      const value = JSON.parse(decoder.decode(buffer.subarray(0, line)));
      if (value === null || typeof value !== "object") return peer.destroy();
      used = 0;
      busy = true;
      void request(value).catch(client.close);
    } catch { peer.destroy(); }
  });
}

async function openTerminal(pi, ctx) {
  const manager = ctx.sessionManager;
  const sessionId = manager.getSessionId();
  const cwd = ctx.cwd;
  const instance = randomUUID();
  const clients = new Set();
  const receipts = new Map();
  const origin = lstatSync(".", { bigint: true });
  const sameDirectory = () => {
    const info = lstatSync(cwd, { bigint: true });
    return info.isDirectory() && info.dev === origin.dev && info.ino === origin.ino;
  };
  if (!sessionId || sessionId.length > 256 || realpathSync(cwd) !== cwd || cwd !== process.cwd() ||
    !sameDirectory() || manager.getCwd() !== cwd ||
    (manager.getHeader() && manager.getHeader().cwd !== cwd)) refused("workspace_changed");
  let epoch = 0, version = 0;
  let compacting = false, closed = false;
  let partial, pending, update;
  const running = () => !ctx.isIdle() && !compacting;
  const identity = () => !closed && manager.getSessionId() === sessionId && ctx.cwd === cwd &&
    manager.getCwd() === cwd && process.cwd() === cwd && sameDirectory();
  function broadcast(type, message) {
    version++;
    for (const client of clients) {
      if (client.attached) client.write({ type, sessionId, ...(message && { message }) });
    }
  }
  function observe(event) {
    if (closed) return;
    let { type } = event;
    if (type === "session_before_compact") { compacting = true; type = "compaction_start"; }
    if (type === "session_compact" || type === "session_compact_failed") { compacting = false; type = "compaction_end"; }
    if (type === "turn_start") epoch++;
    if (type === "session_info_changed" || type === "session_tree") type = "session_lifecycle";
    if (type === "message_start" && event.message.role === "user" && pending && plainText(event.message) === pending.message) {
      pending.resolve("started");
    }
    if (type === "message_update" && event.message.role === "assistant") {
      // Pi sends cumulative snapshots here. Coalesce before serializing.
      partial = event.message;
      update ??= setTimeout(() => {
        update = undefined;
        broadcast(type, visible(partial));
      }, 35);
      return;
    }
    if (type === "agent_end" || type === "turn_end" || (type === "message_end" && event.message.role === "assistant")) {
      clearTimeout(update);
      update = undefined;
      partial = undefined;
    }
    broadcast(type, event.message?.role === "assistant" ? { role: "assistant" } : undefined);
  }

  async function input(req) {
    const { type, message, clientMessageId, expected_turn_id: turn } = req;
    if (typeof message !== "string" || message.length > 64_000 || !message.trim() ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(message) ||
        /^(?:\/[\w:-]+(?:\s|$)|[$!])/u.test(message.trimStart()) ||
        typeof clientMessageId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(clientMessageId)) refused("invalid_input");
    const fingerprint = digest(JSON.stringify([type, message, turn]));
    const previous = receipts.get(clientMessageId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) refused("client_message_id_conflict");
      if (!previous.outcome) refused("unconfirmed");
      return { ...previous.outcome, duplicate: true };
    }
    if (epoch !== turn) refused("turn_conflict");
    if (pending || ctx.hasPendingMessages()) refused("held_draft");
    if (compacting || receipts.size >= 4096 || (type === "prompt" && running())) refused("session_busy");
    if (type === "steer" && !running()) refused("turn_conflict");

    // sendUserMessage has no receipt in the extension API. Wait for a matching
    // user message or an empty-to-pending queue transition instead of assuming
    // that an input hook, missing key or failed model actually accepted it.
    const receipt = { fingerprint };
    receipts.set(clientMessageId, receipt);
    const queued = running();
    const delivered = Promise.withResolvers();
    pending = { message, resolve: delivered.resolve, reject: delivered.reject };
    const deadline = setTimeout(() => delivered.reject(new Error("unconfirmed")), 1_150);
    const watch = queued && setInterval(() => {
      if (closed) return;
      if (ctx.hasPendingMessages()) delivered.resolve("queued");
    }, 10);
    try {
      pi.sendUserMessage(message, { expandPromptTemplates: false,
        ...(queued && { deliverAs: type === "steer" ? "steer" : "followUp" }) });
      const disposition = await delivered.promise;
      receipt.outcome = { disposition, duplicate: false, clientMessageId,
        admission: { disposition, clientMessageId, durableSessionId: sessionId } };
      return receipt.outcome;
    } finally {
      clearTimeout(deadline);
      if (watch) clearInterval(watch);
      pending = undefined;
    }
  }

  function handle(client, req) {
    if (!identity()) refused("session_identity_mismatch");
    if (compacting && ctx.isIdle()) compacting = false;
    if (req.observe === true) {
      switch (req.type) {
        case "get_protocol_info": return { protocolVersion: 1, mode: "tui", endpoint_kind: "tui", instanceId: instance,
          generation: 0, capabilities: ["tui_control", "tui_observer", "observe_reads", "session_status", "entries_tail"], commands };
        case "list_sessions": return { sessions: [{ sessionId, durableSessionId: sessionId, sessionPath: manager.getSessionFile(),
          name: pi.getSessionName(), cwd, kind: "interactive", surface: "tui", attachments: 1 }] };
        case "get_state": return { sessionId, cwd, isStreaming: running(), compacting, turn_epoch: epoch, state_version: version };
        case "get_messages": return transcript(manager, client.attached ? undefined : partial);
        case "get_entries": {
          if (req.tail !== 1 || req.maxBytes !== 2_097_152) refused("invalid_input");
          const leafId = manager.getSessionFile() ? manager.getLeafId() : null;
          return { entries: leafId ? [{ id: leafId }] : [], leafId };
        }
        default: refused("invalid_input");
      }
    }
    if (req.type === "set_client_info" && !client.attached && Array.isArray(req.capabilities) &&
      !req.capabilities.length && req.width === 120) {
      client.identified = true;
      return {};
    }
    if (req.type === "attach_session" && client.identified) {
      if (req.sessionId !== sessionId || req.durableSessionId !== sessionId ||
        req.expectedHostInstance !== instance) refused("session_identity_mismatch");
      client.attached = true;
      if (partial) client.write({ type: "message_update", sessionId, message: visible(partial) });
      return { attached: true, sessionId };
    }
    if (!client.attached) refused("session_not_attached");
    switch (req.type) {
      case "release_attachment":
        if (req.sessionId !== sessionId) refused("session_identity_mismatch");
        client.attached = false;
        return { released: true };
      case "interrupt":
        if (!running() || req.turnId !== String(epoch)) refused("turn_conflict");
        ctx.abort();
        return { interrupted: true, turnId: req.turnId };
      case "prompt":
      case "steer":
      case "follow_up": return input(req);
      default: refused("invalid_input");
    }
  }

  const file = manager.getSessionFile();
  const claim = claimPiJournal(file, getAgentDir());
  if (claim.status === "in_use") {
    ctx.ui.notify("该会话正在另一工作台或终端中使用，请先交接后再打开。", "error");
    ctx.shutdown();
    refused("session_held");
  }
  if (claim.status !== "ok" && claim.status !== "outside") refused("unsafe_directory");
  let unpublish;
  try {
    if (claim.status === "ok" && manager.getEntries().some(entry => entry.type === "message") && !lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      ctx.shutdown();
      refused("session_changed");
    }
    unpublish = await publish(instance, (peer, secret) => accept(peer, secret, clients, handle));
  } catch (error) {
    claim.release?.();
    throw error;
  }
  return {
    observe,
    close() {
      closed = true;
      pending?.reject(new Error("session_closed"));
      clearTimeout(update);
      for (const client of clients) client.close();
      try { unpublish(); } finally { claim.release?.(); }
    },
  };
}

export default function terminal(pi) {
  let endpoint;
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    endpoint?.close();
    endpoint = undefined;
    try {
      if (uid === undefined || process.platform === "win32") refused("unsupported");
      endpoint = await openTerminal(pi, ctx);
      ctx.ui.setStatus("another-pi-web", "Another Pi Web · 已共享");
    } catch {
      endpoint?.close();
      endpoint = undefined;
      ctx.ui.notify("无法共享 Pi 终端，请检查系统、工作目录和 Pi 目录权限。", "warning");
    }
  });
  pi.on("session_shutdown", () => { endpoint?.close(); endpoint = undefined; });
  for (const type of ["session_before_compact", "session_compact", "session_compact_failed", "session_tree", "session_info_changed",
    "agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_update", "message_end"]) {
    pi.on(type, event => endpoint?.observe(event));
  }
}
