type Handoff = { readonly cwd: string; readonly sessionFile: string; readonly profile?: string };

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const powershellQuote = (value: string): string => `'${value.replace(/['‘’‚‛]/gu, quote => quote + quote)}'`;

export function handoffCommand({ cwd, sessionFile, profile }: Handoff, platform = process.platform): string {
  if (platform === "win32") {
    const scoped = profile === undefined ? "" : `$env:PI_CODING_AGENT_DIR = ${powershellQuote(profile)}; `;
    return `& { Set-Location -LiteralPath ${powershellQuote(cwd)} -ErrorAction Stop; ` +
      `${scoped}& pi --session ${powershellQuote(sessionFile)} }`;
  }
  const scoped = profile === undefined ? "" : `PI_CODING_AGENT_DIR=${shellQuote(profile)} `;
  return `cd ${shellQuote(cwd)} && ${scoped}pi --session ${shellQuote(sessionFile)}`;
}
