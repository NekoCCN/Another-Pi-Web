export type PeerPalette = { accent: string; wash: string; base: string };
export const requiredThemeRoles: readonly string[];
export function peerPalette(data: unknown): PeerPalette | undefined;
