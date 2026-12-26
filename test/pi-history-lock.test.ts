import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimPiJournal } from "../native/web-pi-history.mjs";

async function fixture() {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "pi-history-")));
  const sessions = join(profile, "sessions");
  const bucket = join(sessions, "--profile-test--");
  const path = join(bucket, "state.jsonl");
  const locks = join(sessions, ".another-pi-web-locks");
  await mkdir(sessions, { mode: 0o755 });
  await mkdir(bucket, { mode: 0o755 });
  await writeFile(path, "untouched\n", { mode: 0o644 });
  return { profile, bucket, path, locks, release: () => rm(profile, { recursive: true, force: true }) };
}

test("Pi history locks are file-specific, respect an inherited fd, and close without changing the journal", async () => {
  const f = await fixture();
  try {
    const claim = claimPiJournal(f.path, f.profile);
    if (claim.status !== "ok") throw new Error("Unable to acquire test lease: " + claim.status);
    try {
      expect(claim.valid()).toBe(true);
      expect(claimPiJournal(f.path, f.profile).status).toBe("in_use");
      const other = claimPiJournal(join(f.bucket, "unrelated.jsonl"), f.profile);
      if (other.status !== "ok") throw new Error(other.status);
      other.release();
      if (claim.fd !== undefined) {
        // Exercise the same fourth inherited descriptor as the actual RPC child.
        const child = spawn(process.execPath, ["--no-env-file", "-e", "process.stdin.resume(); process.stdout.write('ready')"], {
          stdio: ["pipe", "pipe", "pipe", claim.fd], env: { HOME: f.profile }, cwd: f.profile,
        });
        const exit = once(child, "exit");
        try {
          await once(child.stdout!, "data", { signal: AbortSignal.timeout(3_000) });
          claim.release();
          expect(claimPiJournal(f.path, f.profile).status).toBe("in_use");
        } finally {
          child.kill("SIGKILL");
          await exit;
        }
      }
    } finally { claim.release(); }
    const again = claimPiJournal(f.path, f.profile);
    if (again.status !== "ok") throw new Error(again.status);
    again.release();
    expect(await readFile(f.path, "utf8")).toBe("untouched\n");
    expect(await readdir(f.bucket)).toEqual(["state.jsonl"]);
    expect(claimPiJournal(join(f.profile, "scratch", "source.jsonl"), f.profile).status).toBe("outside");
  } finally { await f.release(); }
});

test.skipIf(process.platform === "win32")("Pi history rejects a redirected lease directory and never reclaims another file", async () => {
  const f = await fixture();
  try {
    const other = join(f.profile, "other");
    await mkdir(other, { mode: 0o700 });
    await symlink(other, f.locks);
    expect(claimPiJournal(f.path, f.profile).status).toBe("unsafe");
    expect(await readdir(other)).toEqual([]);
    await rm(f.locks);
    const claim = claimPiJournal(f.path, f.profile);
    if (claim.status !== "ok") throw new Error(claim.status);
    const lease = join(f.locks, (await readdir(f.locks))[0]);
    try {
      await rename(lease, lease + ".old");
      await writeFile(lease, "another holder", { mode: 0o600 });
      expect(claim.valid()).toBe(false);
    } finally { claim.release(); }
    expect(claimPiJournal(f.path, f.profile).status).toBe("in_use");
    expect(await readFile(lease, "utf8")).toBe("another holder");
    expect(await readFile(f.path, "utf8")).toBe("untouched\n");
  } finally { await f.release(); }
});
