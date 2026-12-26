import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record } from "../src/protocol.ts";
import { http } from "./provider/http.ts";
import { loopback } from "./provider/loopback.ts";

const live = test.skipIf(process.platform !== "linux" || !Bun.which("pi") || !Bun.which("node"));
const logout = { action: "logout", provider: "openai-codex", confirmed: true };
const token = "SYNTHETIC-CREDENTIAL-DO-NOT-DISCLOSE";
const accounts = {
  "openai-codex": { type: "oauth", access: token, refresh: token, expires: Date.now() + 60_000 },
  "github-copilot": { type: "api_key", key: token },
};

async function withAccount(service: boolean,
  check: (app: Awaited<ReturnType<typeof http>>, auth: string) => Promise<void>) {
  const f = await loopback();
  try {
    const auth = join(f.profile, "auth.json");
    await writeFile(auth, JSON.stringify(accounts), { mode: 0o600 });
    const app = await http(f, service ? { ANOTHER_PI_WEB_MANAGED_SERVICE: "1" } : {});
    try {
      expect(JSON.stringify(app.bootstrap)).not.toContain(token);
      await check(app, auth);
      expect(f.requests).toHaveLength(0);
      expect(f.bridgeRequests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}

live("HTTP local account uses no-store, validates CSRF and exact command shapes before touching synthetic native credentials", async () => {
  await withAccount(false, async ({ api, url, bootstrap }, auth) => {
    const path = new URL("/api/account", url);
    const response = await fetch(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const raw = await response.text();
    expect(raw).not.toContain(token);
    expect(raw).not.toContain("auth.json");
    expect(raw).not.toContain("api_key");
    const status = JSON.parse(raw);
    expect(status).toMatchObject({ available: true, busy: false });
    expect(status.providers).toContainEqual({
      id: "openai-codex", name: "OpenAI Codex", loggedIn: true, canLogin: false, canLogout: true,
    });
    const malformed = [
      { action: "read" }, { action: "logout", provider: "openai-codex" }, { ...logout, confirmed: false },
      { ...logout, directLocal: true }, { ...logout, provider: "unknown" }, { ...logout, apiKey: token },
      { ...logout, callback: "https://invalid.example" }, { action: "cancel", flowId: "../" }, { action: "save" },
    ];
    for (const body of malformed) {
      const failure = await api("account", body, 400);
      expect(JSON.stringify(failure)).not.toContain(token);
    }
    for (const query of ["?provider=openai-codex", "?token=" + token]) {
      const failure = await api("account" + query, undefined, 400);
      expect(JSON.stringify(failure)).not.toContain(token);
    }
    for (const overrides of [{ "X-OmO-Token": "wrong" }, { Origin: "https://invalid.example" }, { Origin: "" }]) {
      const attempted = await fetch(path, { method: "POST", body: JSON.stringify(logout), headers: {
        "Content-Type": "application/json", "X-OmO-Token": String(bootstrap.token), Origin: url.origin, ...overrides,
      } });
      expect(attempted.status).toBe(403);
      expect(await attempted.text()).not.toContain(token);
    }
    await api("account", { ...logout, provider: "github-copilot" }, 409);
    await api("account", { action: "poll", flowId: crypto.randomUUID() }, 404);
    expect(JSON.parse(await readFile(auth, "utf8"))).toEqual(accounts);
    const after = await api("account", logout);
    expect(JSON.stringify(after)).not.toContain(token);
    expect(after).toMatchObject({ available: true, busy: false });
    expect(JSON.parse(await readFile(auth, "utf8"))).toEqual({ "github-copilot": accounts["github-copilot"] });
    await api("account", logout, 409);
  });
}, 20_000);

live("forwarded, non-listener and managed account requests cannot see metadata or mutate the local profile", async () => {
  for (const service of [false, true]) await withAccount(service, async ({ api, url, bootstrap, internal }, auth) => {
    const path = new URL("/api/account", url);
    const posted = { method: "POST", body: JSON.stringify(logout), headers: {
      "Content-Type": "application/json", "X-OmO-Token": String(bootstrap.token), Origin: url.origin,
    } };
    if (service) {
      expect(await api("account")).toEqual({ available: false, reason: "service", busy: false, providers: [] });
      await api("account", logout, 403);
    } else {
      expect((await internal(new Request(path, posted))).status).toBe(403);
      for (const name of ["Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Real-IP", "Via", "CF-Connecting-IP", "True-Client-IP", "X-Original-Host"]) {
        const headers = { [name]: "127.0.0.1" };
        const response = await fetch(path, { headers });
        const result = record(await response.json());
        if (response.status === 200) expect(result).toEqual({ available: false, reason: "local_only", busy: false, providers: [] });
        else expect(response.status).toBe(403);
        const mutation = await fetch(path, { ...posted, headers: { ...posted.headers, ...headers } });
        expect(mutation.status).toBe(403);
        expect(await mutation.text()).not.toContain(token);
      }
    }
    expect(JSON.parse(await readFile(auth, "utf8"))).toEqual(accounts);
  });
}, 20_000);
