import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { loopback } from "./loopback.ts";

export async function localGist(f: Awaited<ReturnType<typeof loopback>>) {
  const dir = join(f.root, "fake-host");
  const gh = join(dir, "gh");
  await mkdir(dir);
  await writeFile(gh, '#!/bin/sh\n' +
    'test "$1 $2 $3" = "api --hostname github.com" || exit 1\n' +
    'test -z "$GH_TOKEN$GITHUB_TOKEN" || exit 1\n' +
    'if test "$4" = "user"; then /bin/cat "$HOME/user"; exit; fi\n' +
    'test "$4 $5 $6 $7 $8" = "gists --method POST --input -" || exit 1\n' +
    '/bin/cat >> "$HOME/sent.json"\n/bin/cat "$HOME/response"\n');
  await chmod(gh, 0o700);
  const login = join(f.root, "user"), response = join(f.root, "response");
  const url = "https://gist.github.com/test-account/1234567890abcdef";
  await writeFile(login, "test-account");
  await writeFile(response, JSON.stringify(["test-account", false, url]));
  f.env.PATH = dir + delimiter + f.env.PATH;
  if (Bun.which("gh", { PATH: f.env.PATH }) !== gh) throw new Error("Missing fake gh");
  return { login, response, url, sent: () => Bun.file(join(f.root, "sent.json")) };
}
