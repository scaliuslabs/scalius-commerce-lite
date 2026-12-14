// The rule every contract seal follows (contract/seals.ts), on plain text: the
// seal tests load it through `seal.testing.ts` and the judge
// (`scripts/contract-lock.mjs judge`) loads it with plain Node. Import-free on purpose.
//
// The contract is provisional until 2.0.0: it may break between release
// candidates, and every break is written down. A break ledger
// (`abi.breaks.json` and the others) holds entries
// `{ snapshot, from, change, reason, type }`: one acknowledged change line of
// one sealed snapshot. The baseline is the last release: the snapshot and the
// ledger as the newest `v*` tag reachable from HEAD holds them. Every change
// line from the released snapshot to the current one needs an entry written
// since that release (past the entries the ledger had there), with a reason
// and a type:
//
//   break        a change that can break an app or a theme (provisional until 2.0.0).
//   security     a tightening that closes a hole; names its advisory, a file
//                `packages/plugin-sdk/advisories/<id>.md` whose front matter lists
//                the same date and the exact change.
//   wording      a reworded error meaning (`WORDING_LINES`): the code, status and details hold.
//
// The entries a release already holds are history: they are never edited,
// retyped or removed. Older entries carry `growth` or `pre-lock` (the types the
// rc.1 freeze gave them); neither accepts a new line. Growth makes no line at
// all: every rule lets it pass. With no release tag here (a clone without
// tags), a seal compares with its committed snapshot and any reasoned entry
// from it accepts a line, as the seals always did.

export const LEDGER_ENTRY_TYPES = ["growth", "pre-lock", "break", "security", "wording"] as const;
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number];

/** Where a security entry's advisory lives (kept in the public export). */
export const CONTRACT_ADVISORIES_DIR = "packages/plugin-sdk/advisories";

export interface LedgerAdvisory {
  /** The advisory's id, as the release notes and SECURITY.md name it. */
  id: string;
  /** Its date, `YYYY-MM-DD`. */
  date: string;
}

/** One acknowledged change line of one sealed snapshot. */
export interface LedgerEntry {
  snapshot: string;
  from: string;
  change: string;
  reason: string;
  type?: LedgerEntryType;
  advisory?: LedgerAdvisory;
}

/** A change line no entry accepts (a template to fill in), or an entry the rule refuses (`refused` says why). */
export type OpenBreak = LedgerEntry & { refused?: string };

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return hex(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}

/** The ledger fingerprint of a snapshot's text (the first 8 bytes of its SHA-256), as `from` names it. */
export async function ledgerFingerprint(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 16);
}

/**
 * Lines that change only words a reader is told (an error code's meaning): a
 * `wording` entry accepts them, since the code, its status and details hold.
 */
export const WORDING_LINES: readonly RegExp[] = [/^errors\.[a-z0-9_]+: the meaning changed\.$/];

/** A change line that is a contract version change. */
const VERSION_CHANGE = /: a new contract version\.$/;

/** Why an advisory file does not stand behind a security entry, or null. Its front matter: `id`, `date`, `changes: [{ "snapshot", "change" }]` (JSON). */
export function advisoryProblem(entry: LedgerEntry, text: string | null, today: string): string | null {
  const advisory = entry.advisory;
  if (!advisory || !/^SC-\d{4}-\d{3}$/.test(advisory.id ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(advisory.date ?? "")) {
    return 'A security entry names its advisory: "advisory": { "id": "SC-YYYY-NNN", "date": "YYYY-MM-DD" }.';
  }
  const file = `${CONTRACT_ADVISORIES_DIR}/${advisory.id}.md`;
  if (text === null) return `${file} does not exist (start from ${CONTRACT_ADVISORIES_DIR}/TEMPLATE.md).`;
  const front = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  const field = (name: string) => front.match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1]?.trim();
  if (field("id") !== advisory.id) return `${file} names another id.`;
  if (field("date") !== advisory.date) return `${file} is dated ${field("date") ?? "nowhere"}, the entry ${advisory.date}.`;
  if (advisory.date > today) return `${file} is dated in the future (${advisory.date}).`;
  let changes: unknown = null;
  try {
    changes = JSON.parse(field("changes") ?? "null");
  } catch {
    changes = null;
  }
  const listed = Array.isArray(changes) && changes.some((item) => item && typeof item === "object"
    && (item as Record<string, unknown>).snapshot === entry.snapshot && (item as Record<string, unknown>).change === entry.change);
  return listed ? null : `${file} does not list this change: its "changes" names the snapshot ${entry.snapshot} and the exact line.`;
}

/** What else an entry is judged with: its advisory file and today. */
export interface EntryContext {
  advisory?: (id: string) => string | null;
  today?: string;
}

/** Why an entry written since the last release cannot accept a change, or null. */
export function entryProblem(entry: LedgerEntry, context: EntryContext = {}): string | null {
  if (!entry.reason?.trim()) return "An entry needs a reason.";
  if (entry.type === undefined) return 'An entry has a type: "break", "security" (with its advisory) or "wording" (a reworded error meaning).';
  if (!(LEDGER_ENTRY_TYPES as readonly string[]).includes(entry.type)) return `Unknown entry type ${JSON.stringify(entry.type)}.`;
  if (entry.type === "growth") return "Every line a compat rule writes is a break: growth makes no line. Type it break.";
  if (entry.type === "pre-lock") return "pre-lock is the type of entries written before rc.1: type a new one break.";
  if (VERSION_CHANGE.test(entry.change)) return "A new contract version needs per-version snapshots and the host adapter that keeps the old version's shapes first (promise.md, Versions).";
  if (entry.type === "break") return null;
  if (entry.type === "wording") return WORDING_LINES.some((line) => line.test(entry.change)) ? null : "A wording entry is for a reworded error meaning only (WORDING_LINES).";
  return advisoryProblem(entry, context.advisory?.(entry.advisory?.id ?? "") ?? null, context.today ?? new Date().toISOString().slice(0, 10));
}

/** A snapshot and its ledger as the last release tag holds them. */
export interface ReleasedSeal {
  /** The release tag (`v2.0.0-rc.2`). */
  tag: string;
  /** The snapshot's text at the tag, or null when the seal is new since. */
  text: string | null;
  /** The ledger's entries at the tag. */
  ledger: readonly LedgerEntry[];
}

export interface SealCheck {
  /** The ledger's name for the snapshot (`./abi.protocol.snapshot.json`). */
  snapshot: string;
  /** The committed snapshot's text, or null before the first one (the baseline with no release here). */
  committed: string | null;
  current: string;
  /** The seal's own rule: the breaking change lines from one snapshot text to another. */
  breakingChanges: (before: string, after: string) => readonly string[];
  ledger: readonly LedgerEntry[];
  /** The last release's snapshot and ledger, or null in a clone without release tags. */
  released: ReleasedSeal | null;
  /** An advisory file's text by its id (null when it does not exist). */
  advisory?: (id: string) => string | null;
  /** Today, `YYYY-MM-DD` (an advisory is never dated after it). */
  today?: string;
}

/** What a seal refuses: change lines since the baseline no entry accepts, and entries the rule refuses. Empty when the change may be sealed. */
export async function contractOpenBreaks(check: SealCheck): Promise<OpenBreak[]> {
  const { snapshot, current, released } = check;
  if (!released) {
    const { committed } = check;
    if (committed === null || committed === current) return [];
    const from = await ledgerFingerprint(committed);
    const accepted = new Set(check.ledger.filter((entry) => entry.snapshot === snapshot && entry.from === from && entry.reason?.trim()).map((entry) => entry.change));
    return check.breakingChanges(committed, current).filter((change) => !accepted.has(change)).map((change) => ({ snapshot, from, change, reason: "" }));
  }
  const open: OpenBreak[] = [];
  const history = released.ledger.length;
  if (JSON.stringify(check.ledger.slice(0, history)) !== JSON.stringify(released.ledger)) {
    open.push({ snapshot, from: "", change: `the ${history} ledger entries ${released.tag} holds changed.`, reason: "",
      refused: "Entries a release holds are history: append new entries, never edit, retype or remove one." });
  }
  const accepted = new Set<string>();
  for (const entry of check.ledger.slice(history)) {
    if (entry.snapshot !== snapshot) continue;
    const problem = entryProblem(entry, check);
    if (problem) open.push({ ...entry, refused: problem });
    else accepted.add(entry.change);
  }
  if (released.text === null || released.text === current) return open;
  const from = await ledgerFingerprint(released.text);
  for (const change of new Set(check.breakingChanges(released.text, current))) {
    if (!accepted.has(change)) open.push({ snapshot, from, change, reason: "", type: "break" });
  }
  return open;
}
