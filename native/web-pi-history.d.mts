export type PiJournalLease = {
  readonly status: "ok";
  readonly fd?: number;
  valid(): boolean;
  release(): void;
};

export function claimPiJournal(file: string | undefined, profile: string):
  PiJournalLease | { readonly status: "outside" | "in_use" | "unsafe" | "unverified" };
