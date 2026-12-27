import { expect, test } from "bun:test";
import { array, record } from "../../src/protocol.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

const native = test.skipIf(!Bun.which("pi"));
native("only explicit requests reach the Pi router, stale states and forged commands are rejected", async () => {
  const f = await loopback();
  const calls: string[] = [], writes: string[] = [];
  let state = "unloaded";
  let redirect = false;
  const mock = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push(path);
      if (redirect) return Response.redirect(new URL("/redirected", request.url), 302);
      if (request.headers.get("authorization") !== "Bearer TEST_PRIVATE_KEY") return new Response(null, { status: 401 });
      if (path === "/props") return Response.json({ models_autoload: true });
      if (request.method === "GET" && path === "/models") return Response.json({ data: [
        { id: "demo", status: { value: state, args: ["NO_BROWSER"] }, context_length: 4096, meta: { size: 256 } },
      ] });
      if (request.method === "POST") {
        const body = record(await request.json());
        writes.push(path + " " + body.model);
        if (path === "/models/load") state = "loaded";
        if (path === "/models/unload") state = "unloaded";
        return Response.json({ success: true });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    Object.assign(f.env, { LLAMA_BASE_URL: mock.url.origin + "/v1", LLAMA_API_KEY: "TEST_PRIVATE_KEY" });
    const app = await http(f);
    try {
      const id = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const route = "sessions/" + id + "/provider-actions";
      await app.api("sessions/" + id + "/provider");
      expect(calls).toEqual([]);
      const command = (operation: string, args = {}, code = 200) =>
        app.api(route, { action: "llama", input: { operation, ...args } }, code);
      const list = await command("list");
      expect(list).toMatchObject({ status: "ready", origin: mock.url.origin, models: [{ id: "demo", state: "unloaded", context: 4096, bytes: 256 }] });
      expect(JSON.stringify(list)).not.toMatch(/NO_BROWSER|TEST_PRIVATE_KEY/u);
      const fields = { confirmed: true, model: "demo", revision: list.revision };
      for (const unsafe of [{ confirmed: false }, { url: mock.url.href }, { headers: {} }, { revision: "bad" }]) {
        await command("load", { ...fields, ...unsafe }, 400);
      }
      await command("download", { ...fields, model: "../../outside" }, 400);
      expect((await command("load", { ...fields, model: "ghost" })).status).toBe("changed");
      expect(writes).toHaveLength(0);
      const loaded = await command("load", fields);
      expect(record(array(loaded.models)[0]).state).toBe("loaded");
      expect((await command("unload", fields)).status).toBe("changed");
      expect((await command("sync", { confirmed: true, revision: loaded.revision })).synced).toBe(true);
      const closed = await command("unload", { ...fields, revision: loaded.revision });
      expect(record(array(closed.models)[0]).state).toBe("unloaded");
      expect((await command("download", { ...fields, model: "example/demo:Q4_K_M", revision: closed.revision })).submitted).toBe(true);
      expect(writes).toEqual(["/models/load demo", "/models/unload demo", "/models example/demo:Q4_K_M"]);
      redirect = true;
      expect((await command("list")).status).toBe("unavailable");
      expect(calls).not.toContain("/redirected");
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { mock.stop(true); await f.close(); }
}, 30_000);

native("Pi router refuses non-loopback addresses and forwarded requests", async () => {
  const f = await loopback();
  try {
    Object.assign(f.env, { LLAMA_BASE_URL: "https://router.invalid" });
    const app = await http(f);
    try {
      const id = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const route = "sessions/" + id + "/provider-actions";
      const input = { action: "llama", input: { operation: "list" } };
      expect((await app.api(route, input)).status).toBe("local");
      const headers = { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": String(app.bootstrap.token),
        "X-Forwarded-For": "127.0.0.1" };
      expect((await fetch(new URL("/api/" + route, app.url), { method: "POST", headers, body: JSON.stringify(input) })).status).toBe(403);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);
