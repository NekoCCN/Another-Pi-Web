import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { nativeCommand } from "../src/native-launch-command.ts";

test("an explicitly selected CLI JavaScript launcher runs without an executable bit or shell", () => {
  const launcher = resolve("fixture directory", "pi-launch.mjs");
  expect(nativeCommand({ ANOTHER_PI_WEB_BIN: launcher }, "linux", process.execPath))
    .toEqual(["node", launcher]);
  expect(nativeCommand({ ANOTHER_PI_WEB_BIN: join("bin", "pi-custom") }, "linux", process.execPath))
    .toEqual([resolve("bin", "pi-custom")]);
  expect(nativeCommand({}, "linux", process.execPath)).toEqual(["pi"]);
});

test("only Windows consumes an npm shim's resolved script", () => {
  const script = resolve("fixture directory", "pi.js");
  const env = { ANOTHER_PI_WEB_BIN: "pi", ANOTHER_PI_WEB_NATIVE_SCRIPT: script };
  expect(nativeCommand(env, "win32", process.execPath)).toEqual(["node", script]);
  expect(nativeCommand(env, "linux", process.execPath)).toEqual(["pi"]);
});

test("standalone bundle resolves npm Windows shims from global and local prefixes without a shell", async () => {
  const root = await mkdtemp(join(tmpdir(), "another-pi-web-bin "));
  try {
    const modules = join(root, "node_modules");
    const script = join(modules, "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    await mkdir(dirname(script), { recursive: true });
    await mkdir(join(modules, ".bin"));
    await writeFile(script, "");
    const env = { Path: `;${join(root, "missing")};"${root}"` };
    for (const source of [env, { ANOTHER_PI_WEB_BIN: "pi.cmd", ...env },
      { ANOTHER_PI_WEB_BIN: join(modules, ".bin", "pi.cmd") },
      { ANOTHER_PI_WEB_BIN: join(root, "pi.cmd") }]) {
      expect(nativeCommand(source, "win32", process.execPath)).toEqual(["node", script]);
    }
    const explicit = join(root, "my script.cjs");
    const stale = { ANOTHER_PI_WEB_NATIVE_SCRIPT: script };
    expect(nativeCommand({ ...stale, ANOTHER_PI_WEB_BIN: explicit }, "win32", process.execPath)).toEqual(["node", explicit]);
    expect(nativeCommand({ ...stale, ANOTHER_PI_WEB_BIN: "custom.exe" }, "win32", process.execPath)).toEqual(["custom.exe"]);
    await writeFile(join(root, "pi.exe"), "");
    expect(nativeCommand(env, "win32", process.execPath)).toEqual(["pi"]);
    expect(nativeCommand(env, "linux", process.execPath)).toEqual(["pi"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
