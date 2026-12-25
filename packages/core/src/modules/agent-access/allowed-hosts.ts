// The sites outside the shop an AI connection may name without asking: each
// one an owner allowed by approving a change that named it, as a whole host,
// or as one address on a site anyone can have a page on. One settings
// document, so a shop whose assistants never name one stores nothing.
import { z } from "zod";
import type { Database } from "@scalius/database/client";
import { ConflictError } from "@scalius/core/errors";
import { isSharedHost } from "@scalius/shared/outside-address";
import { defineSettingsDocument, SettingsRevisionConflictError } from "../../settings-store";

export interface AllowedAgentHost {
  host: string;
  /** Only this address, on a host anyone can have one on (`isSharedHost`); absent, the whole host. */
  address?: string;
  /** Unix seconds. */
  allowedAt: number;
  /** The staff member who approved it. */
  allowedBy: string;
}

export const AGENT_HOSTS_MAX = 500;

export const agentHostsDocument = defineSettingsDocument<{ hosts: AllowedAgentHost[] }>({
  key: "agent_hosts",
  schema: z.object({
    hosts: z.array(z.object({
      host: z.string().min(1).max(255),
      address: z.string().min(1).max(2_048).optional(),
      allowedAt: z.number().int().min(0),
      allowedBy: z.string().min(1).max(200),
    })).max(AGENT_HOSTS_MAX),
  }),
  defaults: { hosts: [] },
});

/** The allowed hosts, newest first. An unreadable list allows none. */
export async function listAgentHosts(db: Database): Promise<AllowedAgentHost[]> {
  const { hosts } = await agentHostsDocument.read(db, {});
  return [...hosts].sort((left, right) => right.allowedAt - left.allowedAt || allowedName(left).localeCompare(allowedName(right)));
}

/** Changes the list on the revision it read; two changes at once both land. */
async function changeHosts(db: Database, change: (hosts: AllowedAgentHost[]) => AllowedAgentHost[] | null): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { value, revision } = await agentHostsDocument.readDetailed(db, {}, { skipCache: true });
    const next = change(value.hosts);
    if (next === null) return false;
    try {
      await agentHostsDocument.write(db, { hosts: next }, {}, { expectedRevision: revision });
      return true;
    } catch (error) {
      if (!(error instanceof SettingsRevisionConflictError)) throw error;
    }
  }
  throw new ConflictError("The allowed addresses changed at the same moment. Try again.");
}

/** What an entry allows, as one name: its address, or its host. */
export const allowedName = ({ host, address }: Pick<AllowedAgentHost, "host" | "address">) => address ?? host;

/** Allows what these addresses name from now on. The oldest give way past the limit, and ask again. */
export async function allowAgentAddresses(db: Database, addresses: ReadonlyArray<{ host: string; address: string }>, allowedBy: string): Promise<void> {
  const allowedAt = Math.floor(Date.now() / 1000);
  // An address longer than the list keeps is approved for this once.
  const wanted = new Map(addresses.map(({ host, address }) => isSharedHost(host) ? { host, address } : { host })
    .filter((entry) => allowedName(entry).length <= 2_048).map((entry) => [allowedName(entry), entry]));
  if (wanted.size === 0) return;
  await changeHosts(db, (known) => {
    const added = [...wanted].filter(([name]) => !known.some((entry) => allowedName(entry) === name)).map(([, entry]) => ({ ...entry, allowedAt, allowedBy }));
    return added.length === 0 ? null : [...known, ...added].slice(-AGENT_HOSTS_MAX);
  });
}

/** Takes a site or an address back: the next change that names it asks. Whether it was allowed. */
export async function forgetAgentHost(db: Database, name: string): Promise<boolean> {
  return changeHosts(db, (known) => known.some((entry) => allowedName(entry) === name) ? known.filter((entry) => allowedName(entry) !== name) : null);
}
