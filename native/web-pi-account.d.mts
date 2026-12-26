export const accountProviders: Readonly<Record<string, string>>;
export function supportsLogin(id: string): boolean;
export function challenge(provider: string, url: unknown, userCode: unknown):
  { verificationUrl: string; userCode?: string } | undefined;
