// Cooperating Pi writers include the RPC provider and the opt-in TUI extension.
// Stock Pi appends JSONL records without consulting a Web or desktop move lock.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const windows = process.platform === "win32";
const uid = process.getuid?.();
const canonical = path => windows ? path.toLowerCase() : path;
const held = { status: "in_use" };
const unsafe = { status: "unsafe" };
const unverified = { status: "unverified" };
const marker = Buffer.from("Pi Web flock 1\n");
const flock = process.platform === "linux" && ["/usr/bin/flock", "/bin/flock"].find(program => {
  try {
    const info = lstatSync(program);
    return info.isFile() && info.uid === 0 && !(info.mode & 0o022) && (info.mode & 0o001);
  } catch { return false; }
});

function safeDirectory(path, privateOnly) {
  const info = lstatSync(path);
  return info.isDirectory() && canonical(realpathSync(path)) === canonical(path) &&
    (windows || (info.uid === uid && !(info.mode & (privateOnly ? 0o077 : 0o022))));
}

function sameEntry(path, expected) {
  try {
    const info = lstatSync(path, { bigint: true });
    return info.isFile() && info.nlink === 1n && info.dev === expected.dev &&
      info.ino === expected.ino && info.birthtimeNs === expected.birthtimeNs;
  } catch { return false; }
}

const fallbackClaims = new Set();
function releaseClaims() {
  for (const release of fallbackClaims) release();
}

/** Take a nonblocking exclusive lease for exactly one profile journal.
 * No adjacent lock files appear in a project or scratch directory. */
export function claimPiJournal(file, profile) {
  const base = join(resolve(profile), "sessions");
  if (!file || canonical(dirname(dirname(file))) !== canonical(base)) return { status: "outside" };
  if (resolve(file) !== file || !file.endsWith(".jsonl")) return unsafe;
  const directory = join(base, ".another-pi-web-locks");
  const key = canonical(join(basename(dirname(file)), basename(file)));
  const path = join(directory, createHash("sha256").update(key).digest("hex") + ".lock");
  let fd, identity;
  let created = false;
  let taken = false;
  try {
    // Pi assigns a future filename to a new TUI session but defers creating
    // the bucket and journal until the first turn. Only reserve the lock.
    if (!safeDirectory(dirname(base), false)) return unsafe;
    if (!lstatSync(base, { throwIfNoEntry: false })) {
      try { mkdirSync(base, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    if (!safeDirectory(base, false)) return unsafe;
    if (lstatSync(dirname(file), { throwIfNoEntry: false }) && !safeDirectory(dirname(file), false)) return unsafe;
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (!safeDirectory(directory, true)) return unsafe;
    const flags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    try {
      fd = openSync(path, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
      created = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!flock) return held;
      const existing = lstatSync(path);
      if (!existing.isFile() || existing.nlink !== 1 || existing.uid !== uid || existing.mode & 0o077) return unsafe;
      if (existing.size !== marker.length) return held;
      fd = openSync(path, flags);
    }
    identity = fstatSync(fd, { bigint: true });
    if (identity.ino === 0n || !identity.isFile() || identity.nlink !== 1n ||
        (!windows && (identity.uid !== BigInt(uid) || identity.mode & 0o077n))) return unsafe;
    if (flock) {
      // flock(1) locks the inherited open file description. The Web process
      // passes a duplicate to Pi, so a killed Web parent does not release it.
      const result = spawnSync(flock, ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd],
        env: { LANG: "C", PATH: "/usr/bin:/bin" }, timeout: 2000 });
      if (result.status === 1) return held;
      if (result.status !== 0) return unverified;
      if (created) {
        if (writeSync(fd, marker) !== marker.length) return unverified;
      } else {
        const data = Buffer.alloc(marker.length);
        if (readSync(fd, data, 0, data.length, 0) !== data.length || !data.equals(marker)) return held;
      }
    }
    const valid = () => sameEntry(path, identity) && safeDirectory(directory, true);
    if (!valid()) return unsafe;
    const release = () => {
      if (fd === undefined) return;
      fallbackClaims.delete(release);
      closeSync(fd);
      fd = undefined;
      // Kernel locks keep a stable inode. Removing it can let a new writer
      // enter while another process still holds a duplicate descriptor.
      if (!flock && sameEntry(path, identity)) {
        try { unlinkSync(path); } catch { /* An unverifiable lease stays busy. */ }
      }
    };
    if (!flock) {
      if (!fallbackClaims.size) {
        process.off("exit", releaseClaims);
        process.once("exit", releaseClaims);
      }
      fallbackClaims.add(release);
    }
    taken = true;
    return { status: "ok", fd: flock ? fd : undefined, valid, release };
  } catch (error) {
    return ["ELOOP", "ENOTDIR", "EPERM", "EACCES"].includes(error.code) ? unsafe : unverified;
  } finally {
    if (!taken && fd !== undefined) {
      closeSync(fd);
      if (created && identity && sameEntry(path, identity)) {
        try { unlinkSync(path); } catch { /* Fail closed on unexpected files. */ }
      }
    }
  }
}
