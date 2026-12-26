import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { challenge } from "../native/web-pi-account.mjs";
import { accountControl, PiAccount, type AccountView } from "../src/provider/account.ts";
import { Provider } from "../src/provider/index.ts";

const node = Bun.which("node");
const pi = Bun.which("pi");
const synthetic = "SECRET-MUST-NEVER-LEAVE-HELPER";
const route = { directLocal: true };
const login = { action: "login", provider: "openai-codex", confirmed: true, ...route };
const read = { action: "read", ...route };
const temporary = async () => realpath(await mkdtemp(join(tmpdir(), "pi-account-")));
const live = test.skipIf(!node || !pi || process.platform !== "linux");
const child = test.skipIf(!node);

async function fixture(scenario: string, check: (subject: PiAccount, root: string) => Promise<void>, idle = 45_000) {
  const root = await temporary();
  const account = new PiAccount([], {}, root, () => ({
    binary: "fixture",
    child: spawn(node!, [resolve(import.meta.dir, "pi-account-fixture.mjs"), scenario], {
      cwd: root, env: { HOME: root, SystemRoot: process.env.SystemRoot, NODE_DISABLE_COMPILE_CACHE: "1" },
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    }),
  }), idle);
  try { await check(account, root); }
  finally { await account.stop(); await rm(root, { recursive: true, force: true }); }
}

async function pollUntil(account: PiAccount, flowId: string, done: (result: NonNullable<AccountView["login"]>) => boolean) {
  const until = Date.now() + 5_000;
  do {
    const reply = await account.request({ action: "poll", flowId, ...route });
    if (/SECRET-MUST-NEVER|attacker.invalid|fixture|password/iu.test(JSON.stringify(reply)) ||
        reply.login?.flowId !== flowId) throw new Error("Unexpected data in account response");
    if (done(reply.login)) return reply;
    await Bun.sleep(25);
  } while (Date.now() < until);
  throw new Error("Login did not reach expected state");
}

test("Pi account commands reject raw credentials, spoofed origins, non-builtins and missing confirmations", () => {
  for (const value of [
    login, { action: "login", provider: "openai-codex" }, { action: "logout", provider: "github-copilot", confirmed: false },
    { action: "login", provider: "constructor", confirmed: true }, { action: "read", apiKey: synthetic },
    { action: "login", provider: "custom", confirmed: true }, { action: "login", provider: "openai", confirmed: true, url: "https://example.org" },
    { action: "poll", flowId: "attacker" }, { action: "cancel", flowId: crypto.randomUUID(), signal: "abort" },
    { action: "paste", code: synthetic }, { action: "save" },
  ]) expect(accountControl.safeParse(value).success).toBe(false);
  for (const action of ["login", "logout"]) {
    expect(accountControl.safeParse({ action, provider: "github-copilot", confirmed: true }).success).toBe(true);
  }
});

test("device challenges accept exact Pi 1.8 endpoints and drop user codes from URLs", () => {
  for (const [provider, base, suffix] of [
    ["openai-codex", "https://auth.openai.com/codex/device", ""],
    ["github-copilot", "https://github.com/login/device", ""],
    ["kimi-coding", "https://www.kimi.com/code", "?user_code=ABCD-1234"],
    ["meta", "https://auth.meta.com/oauth/device/", "?code=ABCD-1234"],
    ["xai", "https://accounts.x.ai/oauth2/device", "?user_code=ABCD-1234"],
  ]) {
    expect(challenge(provider, base + suffix, "ABCD-1234")).toEqual({ verificationUrl: base, userCode: "ABCD-1234" });
    for (const invalid of [base + "#token", base.replace("https:", "http:"), base + "?user_code=DIFFERENT",
      base.replace("https://", "https://victim:secret@"), base + "/../device", base + "?return=https://evil.invalid", "javascript:alert(0)"]) {
      expect(challenge(provider, invalid, "ABCD-1234")).toBeUndefined();
    }
    for (const code of ["secret", "TOKEN846", "ZZZZ-1234\n", "AAAAbbbbCCCC", "A".repeat(100), synthetic]) {
      expect(challenge(provider, base, code)).toBeUndefined();
    }
  }
  expect(challenge("custom", "https://github.com/login/device", "ABCD-1234")).toBeUndefined();
});

test("OpenRouter only admits the native local callback path, fresh UUID form and S256 challenge", () => {
  const callback = "http://127.0.0.1:50001/oauth/callback/" + crypto.randomUUID();
  const url = (callback_url: string) => "https://openrouter.ai/auth?" + new URLSearchParams({
    callback_url, code_challenge: "F".repeat(43), code_challenge_method: "S256" });
  expect(challenge("openrouter", url(callback), undefined)).toEqual({ verificationUrl: url(callback) });
  for (const invalid of [url(callback + "?secret=1"), url(callback.replace("127.0.0.1", "localhost")),
    url(callback.replace("50001", "65536")), url(callback.replace("127.0.0.1", "127.0.0.1@evil.invalid")),
    url(callback).replace("S256", "plain"), url(callback) + "&state=secret", url(callback) + "&callback_url=more"]) {
    expect(challenge("openrouter", invalid, undefined)).toBeUndefined();
  }
});

test("remote, forwarded, managed and unconfirmed requests never spawn a helper", async () => {
  let count = 0;
  for (const env of [{}, { ANOTHER_PI_WEB_MANAGED_SERVICE: "1" }, { ANOTHER_PI_WEB_SERVICE_STDIN: "1" }]) {
    const service = Object.keys(env).length > 0;
    const account = new PiAccount([], env, "ignored", () => { count++; return undefined; });
    expect(await account.request({ ...read, directLocal: service })).toEqual({
      available: false, busy: false, providers: [], reason: service ? "service" : "local_only" });
    await expect(account.request({ ...login, directLocal: service })).rejects.toMatchObject({ status: 403 });
    await expect(account.request({ ...login, confirmed: false })).rejects.toMatchObject({ status: 400 });
    await expect(account.request({ ...login, provider: "anthropic" })).rejects.toMatchObject({ status: service ? 403 : 409 });
    await account.stop();
  }
  expect(count).toBe(0);
});

child("only the initiating window can see or act on a challenge, the next poll authorizes a local write", async () => {
  await fixture("success", async (account, root) => {
    const opened = await account.request(login);
    const flowId = opened.login!.flowId;
    const status = await pollUntil(account, flowId, entry => !!entry.userCode);
    expect(status.login).toMatchObject({ userCode: "ABCD-1234", verificationUrl: "https://auth.openai.com/codex/device" });
    expect(status.providers.map(item => item.id)).not.toContain("custom");
    expect(await readdir(root)).toEqual([]);
    const other = await account.request(read);
    expect(other).toMatchObject({ available: true, busy: true });
    expect(other.login).toBeUndefined();
    expect(JSON.stringify(other)).not.toContain(flowId);
    await expect(account.request(login)).rejects.toMatchObject({ status: 409 });
    for (const action of ["poll", "cancel"]) {
      await expect(account.request({ action, flowId: crypto.randomUUID(), ...route })).rejects.toMatchObject({ status: 404 });
      await expect(account.request({ action, flowId, directLocal: false })).rejects.toMatchObject({ status: 403 });
    }
    expect(await readdir(root)).toEqual([]);
    const result = await pollUntil(account, flowId, entry => entry.status !== "pending");
    expect(result.login).toMatchObject({ status: "success" });
    expect(result.login).not.toHaveProperty("userCode");
    expect(result.login).not.toHaveProperty("verificationUrl");
    expect(result.providers.find(row => row.id === login.provider)).toMatchObject({ loggedIn: true, canLogin: false, canLogout: true });
    expect((await readFile(join(root, "auth.json"), "utf8"))).toContain(synthetic);
    await expect(account.request(login)).rejects.toMatchObject({ status: 409 });
    const loggedOut = await account.request({ ...login, action: "logout" });
    expect(loggedOut.providers.find(row => row.id === login.provider)).toMatchObject({ loggedIn: false, canLogin: true, canLogout: false });
    expect(JSON.parse(await readFile(join(root, "auth.json"), "utf8"))).toEqual({});
    await expect(account.request({ action: "poll", flowId, ...route })).rejects.toMatchObject({ status: 404 });
  });
});

child("Copilot uses github.com and OpenRouter accepts the local callback without any manual secret prompt", async () => {
  for (const provider of ["github-copilot", "openrouter"]) await fixture("success", async account => {
    const opened = await account.request({ ...login, provider });
    const flowId = opened.login!.flowId;
    const ready = await pollUntil(account, flowId, item => !!item.verificationUrl);
    expect(ready.login?.verificationUrl).toStartWith(provider === "openrouter" ? "https://openrouter.ai/auth?" : "https://github.com/login/device");
    const result = await pollUntil(account, flowId, item => item.status !== "pending");
    expect(result.login?.status).toBe("success");
  });
});

child("cancel, dropped window, child termination and a vanished HTTP client leave no credentials", async () => {
  for (const reason of ["cancel", "idle", "stop"]) await fixture("wait", async (account, root) => {
    const { flowId } = (await account.request(login)).login!;
    await pollUntil(account, flowId, entry => !!entry.userCode);
    if (reason === "stop") await account.stop();
    else {
      if (reason === "idle") await Bun.sleep(250);
      const reply = await account.request({ action: reason === "cancel" ? "cancel" : "poll", flowId, ...route });
      expect(reply.login?.status).toBe(reason === "cancel" ? "canceled" : "expired");
      expect(reply.login).not.toHaveProperty("userCode");
      await account.stop();
    }
    expect(await readdir(root)).toEqual(["aborted"]);
    await expect(account.request(read)).rejects.toMatchObject({ status: 503 });
  }, 140);
  await fixture("opening", async (account, root) => {
    const controller = new AbortController();
    const pending = account.request({ ...login, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 503 });
    await account.stop();
    expect(await readdir(root)).not.toContain("auth.json");
  });
  await fixture("opening", async account => {
    expect(await account.request(read, 80)).toMatchObject({ available: false, reason: "unavailable" });
  });
});

child("SDK errors, unsupported secret prompts, spoofed wire data, expired and duplicate challenges all fail closed", async () => {
  for (const scenario of ["throw", "secret", "malicious", "bad_code", "expired", "duplicate", "expired_token", "api_key", "wire"]) {
    await fixture(scenario, async (account, root) => {
      const { flowId } = (await account.request(login)).login!;
      const result = await pollUntil(account, flowId, item => item.status !== "pending");
      expect(result.login, scenario).toMatchObject({ status: "failed" });
      expect(result.login).not.toHaveProperty("userCode");
      expect(result.login).not.toHaveProperty("verificationUrl");
      expect(await readdir(root)).not.toContain("auth.json");
    });
  }
  await fixture("noise", async account => {
    expect(await account.request(read)).toEqual({ available: false, reason: "unavailable", busy: false, providers: [] });
  });
}, 12_000);

child("a device code expires at the SDK deadline even under continuous polling", async () => {
  await fixture("soon", async (account, root) => {
    const { flowId } = (await account.request(login)).login!;
    await pollUntil(account, flowId, item => !!item.userCode);
    await Bun.sleep(1050);
    const result = await account.request({ action: "poll", flowId, ...route });
    expect(result.login?.status).toBe("expired");
    expect(result.login).not.toHaveProperty("userCode");
    expect(await readdir(root)).not.toContain("auth.json");
  });
});

child("a credential expiring while the original window is absent is never committed", async () => {
  await fixture("short_token", async (account, root) => {
    const { flowId } = (await account.request(login)).login!;
    await pollUntil(account, flowId, item => !!item.userCode);
    await Bun.sleep(220);
    const result = await pollUntil(account, flowId, item => item.status !== "pending");
    expect(result.login?.status).toBe("failed");
    expect(await readdir(root)).toEqual([]);
  });
});

child("a racing CLI key is preserved by both the login and logout mutation inside the Pi lock", async () => {
  await fixture("replaced", async (account, root) => {
    const path = join(root, "auth.json");
    const { flowId } = (await account.request(login)).login!;
    const result = await pollUntil(account, flowId, item => item.status !== "pending");
    expect(result.login?.status).toBe("failed");
    expect(JSON.parse(await readFile(path, "utf8"))[login.provider].type).toBe("api_key");
    await writeFile(path, JSON.stringify({ [login.provider]: { type: "oauth", access: synthetic, refresh: synthetic, expires: 1 } }));
    await expect(account.request({ ...login, action: "logout" })).rejects.toMatchObject({ status: 409 });
    expect(JSON.parse(await readFile(path, "utf8"))[login.provider].type).toBe("api_key");
  });
});

child("a newly re-authenticated OAuth record cannot be deleted using the previous logout operation", async () => {
  await fixture("reauthenticated", async (account, root) => {
    const path = join(root, "auth.json");
    await writeFile(path, JSON.stringify({ [login.provider]: { type: "oauth", access: synthetic, refresh: synthetic, expires: 1 } }),
      { mode: 0o600 });
    await expect(account.request({ ...login, action: "logout" })).rejects.toMatchObject({ status: 409 });
    expect(JSON.parse(await readFile(path, "utf8"))[login.provider].access).toBe("replacement");
  });
});

child("unknown Pi packages and scripts are never imported as an SDK", async () => {
  const root = await temporary();
  try {
    const pkg = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
    const binary = join(pkg, "dist", "bundle", "cli.js");
    const payload = "import {writeFileSync} from 'node:fs';writeFileSync(" + JSON.stringify(join(root, "unsafe")) + ", 'loaded');";
    await mkdir(join(pkg, "dist", "bundle"), { recursive: true });
    await writeFile(binary, payload);
    await writeFile(join(pkg, "dist", "index.js"), payload);
    await writeFile(join(pkg, "package.json"), JSON.stringify({ type: "module", name: "@earendil-works/pi-coding-agent", version: "1.8.0" }));
    for (const cmd of [[binary], ["node", binary], [join(root, "wrapper")]]) {
      const account = new PiAccount([...cmd, "--mode", "rpc"], { PATH: process.env.PATH, NODE_OPTIONS: "--import=" + binary }, root);
      expect(await account.request(read)).toMatchObject({ available: false, reason: "unsupported" });
      await expect(account.request(login)).rejects.toMatchObject({ status: 503 });
      await account.stop();
    }
    if (process.platform !== "win32") {
      const shim = join(root, "node");
      await writeFile(shim, "#!/bin/sh\ntouch '" + join(root, "unsafe") + "'\n", { mode: 0o700 });
      const account = new PiAccount([binary, "--mode", "rpc"], { PATH: root }, root);
      expect(await account.request(read)).toMatchObject({ available: false, reason: "unsupported" });
      await account.stop();
    }
    expect(await readdir(root)).not.toContain("unsafe");
  } finally { await rm(root, { recursive: true, force: true }); }
});

live("installed Pi SDK enumerates native OAuth and logs out a synthetic entry in isolation without resolving API key commands", async () => {
  const root = await temporary();
  const profile = join(root, "profile");
  const auth = join(profile, "auth.json");
  const marker = join(root, "unexpected");
  const script = join(root, "bad.mjs");
  const events: unknown[] = [];
  const native = new Provider([pi!, "--mode", "rpc"], root, frame => events.push(frame), () => {}, {
    HOME: root, PI_CODING_AGENT_DIR: profile, PATH: process.env.PATH, NODE_OPTIONS: "--import=" + script,
    OMO_WEB_LINK_SECRET: synthetic, GITHUB_TOKEN: synthetic, OPENAI_API_KEY: synthetic, PI_OFFLINE: "1",
  });
  const call = (args: object) => native.request("pi_account", { ...args });
  try {
    await writeFile(script, "import {writeFileSync} from 'node:fs';writeFileSync(" + JSON.stringify(marker) + ", 'loaded');");
    const first = await call(read);
    expect(first).toMatchObject({ available: true, busy: false });
    expect((first.providers as unknown[])).toHaveLength(9);
    expect((first.providers as AccountView["providers"]).filter(row => row.canLogin)).toHaveLength(6);
    expect(await readdir(root)).toEqual(["bad.mjs"]);
    await mkdir(profile);
    const key = { type: "api_key", key: "!touch " + marker };
    const sample = { type: "oauth", access: synthetic, refresh: synthetic, expires: Date.now() + 3_600_000 };
    const stored = { [login.provider]: sample, "github-copilot": key, unknown: sample };
    await writeFile(auth, JSON.stringify(stored), { mode: 0o600 });
    const current = await call(read);
    const statuses = current.providers as AccountView["providers"];
    expect(statuses.find(row => row.id === login.provider)).toMatchObject({ loggedIn: true, canLogin: false, canLogout: true });
    expect(statuses.find(row => row.id === "github-copilot")).toMatchObject({ loggedIn: false, canLogin: false, canLogout: false });
    expect(JSON.stringify(current)).not.toMatch(/SECRET|unknown|touch|api_key|oauth|access|refresh|auth\.json/iu);
    await expect(call({ ...login, action: "logout", provider: "github-copilot" })).rejects.toMatchObject({ status: 409 });
    const result = await call({ ...login, action: "logout" });
    expect(result).toMatchObject({ available: true, busy: false });
    expect(JSON.parse(await readFile(auth, "utf8"))).toEqual({ "github-copilot": key, unknown: sample });
    expect((await lstat(auth)).mode & 0o777).toBe(0o600);
    expect(await readdir(root)).not.toContain("unexpected");
    expect(events).toEqual([]);
    await chmod(auth, 0o644);
    expect(await call(read)).toMatchObject({ available: false, reason: "unavailable" });
    await chmod(auth, 0o600);
    await copyFile(auth, join(root, "outside"));
    await rm(auth);
    await symlink(join(root, "outside"), auth);
    expect(await call(read)).toMatchObject({ available: false, reason: "unavailable" });
  } finally {
    await native.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

live("all six GUI flows reach a real built-in Pi challenge using only synthetic SDK fetch responses", async () => {
  await Promise.all(["openai-codex", "github-copilot", "kimi-coding", "meta", "xai", "openrouter"].map(async provider => {
    const root = await temporary();
    const account = new PiAccount([], {}, root, () => ({
      binary: pi!,
      child: spawn(node!, [resolve(import.meta.dir, "pi-account-sdk-fixture.mjs")], {
        cwd: root, env: { HOME: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1", NODE_DISABLE_COMPILE_CACHE: "1" },
        stdio: ["pipe", "pipe", "ignore"],
      }),
    }));
    try {
      const opened = await account.request({ ...login, provider });
      const flowId = opened.login!.flowId;
      const ready = await pollUntil(account, flowId, state => !!state.verificationUrl || state.status !== "pending");
      expect(ready.login?.status, provider).toBe("pending");
      if (provider === "openrouter") {
        const target = new URL(ready.login!.verificationUrl!);
        expect(target.origin).toBe("https://openrouter.ai");
        const callback = new URL(target.searchParams.get("callback_url")!);
        expect(callback.protocol).toBe("http:");
        expect(callback.hostname).toBe("127.0.0.1");
        callback.searchParams.set("code", "simulated-local-approval");
        const reply = await fetch(callback, { redirect: "error", signal: AbortSignal.timeout(2000) });
        expect(reply.status).toBe(200);
        expect(await reply.text()).not.toContain(synthetic);
      } else {
        expect(ready.login?.userCode, provider).toBe("ABCD-1234");
        expect(ready.login?.verificationUrl).not.toContain("?");
      }
      if (provider === "openai-codex") {
        const canceled = await account.request({ action: "cancel", flowId, ...route });
        expect(canceled.login?.status).toBe("canceled");
        expect(await readdir(root)).toEqual([]);
      } else {
        const complete = await pollUntil(account, flowId, state => state.status !== "pending");
        expect(complete.login?.status, provider).toBe("success");
        expect(complete.providers.find(row => row.id === provider)?.loggedIn).toBe(true);
        expect(await readdir(root)).toEqual(["auth.json"]);
        const saved = JSON.parse(await readFile(join(root, "auth.json"), "utf8"));
        expect(saved[provider]).toMatchObject({ type: "oauth", access: synthetic });
        expect((await lstat(join(root, "auth.json"))).mode & 0o777).toBe(0o600);
        const local = new PiAccount([pi!, "--mode", "rpc"], { HOME: root, PATH: process.env.PATH }, root);
        try {
          const signedOut = await local.request({ ...login, provider, action: "logout" });
          expect(signedOut.providers.find(row => row.id === provider)?.loggedIn).toBe(false);
          expect(JSON.parse(await readFile(join(root, "auth.json"), "utf8"))).toEqual({});
        } finally { await local.stop(); }
      }
    } finally {
      await account.stop();
      await rm(root, { recursive: true, force: true });
    }
  }));
}, 15_000);
