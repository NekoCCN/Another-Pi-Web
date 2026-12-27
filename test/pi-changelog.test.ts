import { test, expect } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { piChangelog } from "../src/pi-changelog.ts";

test("the changelog comes from the configured installation and supports older entries without running Pi", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-log-")));
  try {
    const cli = join(root, "dist", "bundle", "cli.js");
    const cmd = ["node", cli, "--mode", "rpc"];
    await mkdir(join(root, "dist", "bundle"), { recursive: true });
    await writeFile(cli, "throw Error('must not run')");
    await writeFile(join(root, "CHANGELOG.md"), "# Notes\n\n## [2.1.0] - 2026-06-05\n\nLatest\n\n## [2.0.0]\n\nEarlier\n");
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "2.1.0" }));
    const get = (query = "") => piChangelog(cmd, {}, new URLSearchParams(query));
    expect(await get()).toMatchObject({ version: "2.1.0", installed: "2.1.0", body: "## [2.1.0] - 2026-06-05\n\nLatest" });
    expect((await get("version=2.0.0")).body).toBe("## [2.0.0]\n\nEarlier");
    for (const query of ["file=../../../etc/passwd", "version=2.1.0&version=2.0.0", "version=no", "version=3.0.0"]) {
      await expect(get(query)).rejects.toThrow();
    }
    if (process.platform !== "win32") {
      await rm(join(root, "CHANGELOG.md"));
      await symlink(cli, join(root, "CHANGELOG.md"));
      await expect(get()).rejects.toThrow();
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
