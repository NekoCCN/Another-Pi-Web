import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { record } from "../../src/protocol.ts";
import { branchText } from "../../src/provider/jsonl.ts";
import { localGist } from "./gist-fixture.ts";
import { http } from "./http.ts";
import { loopback } from "./loopback.ts";

test("share preview omits original, removed and non-chat content, including tool calls and images", () => {
  const msg = (id: string, role: string, content: unknown) => ({ type: "message", id, message: { role, content } });
  const { markdown } = branchText([msg("a", "system", "SECRET"), msg("b", "user", "OLD"), msg("c", "toolResult", "SECRET"),
    msg("d", "assistant", [{ type: "text", text: "answer" }, { type: "thinking", text: "SECRET" },
      { type: "image", data: "SECRET" }, { type: "toolCall", name: "SECRET" }]),
    msg("e", "user", "REMOVED"), { type: "custom_message", content: "SECRET" },
    { type: "context_edit", targetId: "b", replacement: { content: "edited" } },
    { type: "context_edit", targetId: "e", replacement: null }]);
  expect(markdown).toBe("## User\n\nedited\n\n## Pi\n\nanswer\n\n");
  expect(() => branchText([msg("a", "toolResult", "secret")])).toThrow();
});

test.skipIf(!Bun.which("pi") || process.platform === "win32")("Gist publication is local-only, secret, bound to the reviewed account and content, single-use", async () => {
  const f = await loopback();
  try {
    const gh = await localGist(f);
    Object.assign(f.env, { GH_TOKEN: "DO_NOT_USE", GITHUB_TOKEN: "DO_NOT_USE" });
    const app = await http(f);
    try {
      const id = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const route = "sessions/" + id + "/provider-actions";
      const markdown = "## Pi\n\nReviewed Markdown";
      const preview = { action: "gistReview", markdown };
      const headers = { Origin: app.url.origin, "X-OmO-Token": String(app.bootstrap.token),
        "Content-Type": "application/json", "X-Forwarded-For": "127.0.0.1" };
      expect((await fetch(new URL("/api/" + route, app.url), { method: "POST", headers, body: JSON.stringify(preview) })).status).toBe(403);
      for (const invalid of [{ markdown: " " }, { public: true }, { url: "https://example.org" }, { markdown: "字".repeat(40_000) }]) {
        await app.api(route, { ...preview, ...invalid }, 400);
      }
      const publish = { action: "gistPublish", markdown, consent: "GIST" };
      const first = await app.api(route, preview);
      expect(first.login).toBe("test-account");
      await app.api(route, { ...publish, review: first.review, consent: "" }, 400);
      await app.api(route, { ...publish, review: first.review, markdown: "new" }, 409);
      await app.api(route, { ...publish, review: first.review }, 409);
      const second = await app.api(route, preview);
      await writeFile(gh.login, "different");
      await app.api(route, { ...publish, review: second.review }, 409);
      await writeFile(gh.login, "test-account");
      expect(await gh.sent().exists()).toBe(false);
      const final = { ...publish, review: (await app.api(route, preview)).review };
      expect((await app.api(route, final)).href).toBe(gh.url);
      await app.api(route, final, 409);
      expect(await gh.sent().json()).toEqual({ public: false, files: { "pi-session.md": { content: markdown } } });
      await writeFile(gh.response, JSON.stringify(["test-account", true, "https://evil.example/leaked"]));
      const reply = await app.api(route, { ...publish, review: (await app.api(route, preview)).review }, 502);
      expect(reply.code).toBe("gist_unconfirmed");
      expect(JSON.stringify(reply)).not.toContain("evil.example");
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);
