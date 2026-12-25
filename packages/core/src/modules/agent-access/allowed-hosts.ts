// The hosts outside the shop an AI connection may name without asking: each
// one an owner allowed by approving a change that named it. One settings
// document, so a shop whose assistants never name one stores nothing.
import { z } from "zod";
import type { Database } from "@scalius/database/client";
import { ConflictError } from "@scalius/core/errors";
import { defineSettingsDocument, SettingsRevisionConflictError } from "../../settings-store";

export interface AllowedAgentHost {
  host: string;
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
      allowedAt: z.number().int().min(0),
      allowedBy: z.string().min(1).max(200),
    })).max(AGENT_HOSTS_MAX),
  }),
  defaults: { hosts: [] },
});

/** The allowed hosts, newest first. An unreadable list allows none. */
export async function listAgentHosts(db: Database): Promise<AllowedAgentHost[]> {
  const { hosts } = await agentHostsDocument.read(db, {});
  return [...hosts].sort((left, right) => right.allowedAt - left.allowedAt || left.host.localeCompare(right.host));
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

/** Allows these hosts from now on. The oldest give way past the limit, and ask again. */
export async function allowAgentHosts(db: Database, hosts: readonly string[], allowedBy: string): Promise<void> {
  const wanted = [...new Set(hosts)];
  if (wanted.length === 0) return;
  const allowedAt = Math.floor(Date.now() / 1000);
  await changeHosts(db, (known) => {
    const added = wanted.filter((host) => !known.some((entry) => entry.host === host));
    return added.length === 0 ? null : [...known, ...added.map((host) => ({ host, allowedAt, allowedBy }))].slice(-AGENT_HOSTS_MAX);
  });
}

/** Takes a host back: the next change that names it asks. Whether it was allowed. */
export async function forgetAgentHost(db: Database, host: string): Promise<boolean> {
  return changeHosts(db, (known) => known.some((entry) => entry.host === host) ? known.filter((entry) => entry.host !== host) : null);
}
