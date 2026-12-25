// The cloud region the API Worker runs beside: that of the store's own database. A page reads the
// database in several dependent waves, each a full round trip from a far data center.
//
// D1 names only the Cloudflare data center it is served from, so this table names the cloud region
// in or next to that city. A database anywhere else, and a PostgreSQL host that names no region, leave
// the choice to Cloudflare: the committed config's `"placement": { "mode": "smart" }`.
const REGION_OF_COLO = {
  SJC: "aws:us-west-1", LAX: "gcp:us-west2", PDX: "aws:us-west-2", SEA: "aws:us-west-2",
  IAD: "aws:us-east-1", EWR: "aws:us-east-1", ORD: "aws:us-east-2", DFW: "gcp:us-south1",
  LHR: "aws:eu-west-2", DUB: "aws:eu-west-1", CDG: "aws:eu-west-3", AMS: "gcp:europe-west4",
  FRA: "aws:eu-central-1", ZRH: "aws:eu-central-2", MAD: "aws:eu-south-2", MXP: "aws:eu-south-1",
  ARN: "aws:eu-north-1", WAW: "gcp:europe-central2",
  HKG: "aws:ap-east-1", SIN: "aws:ap-southeast-1", NRT: "aws:ap-northeast-1", KIX: "aws:ap-northeast-3",
  ICN: "aws:ap-northeast-2", TPE: "gcp:asia-east1", BOM: "aws:ap-south-1", DEL: "gcp:asia-south2",
  SYD: "aws:ap-southeast-2", MEL: "aws:ap-southeast-4",
};

/** The data center that answered `wrangler d1 execute --json` for the primary database. Throws when the answer does not say. */
export function d1Colo(output) {
  const meta = JSON.parse(output)?.[0]?.meta;
  if (!/^[A-Z]{3}$/.test(meta?.served_by_colo ?? "") || meta.served_by_primary === false) throw new Error("D1 did not say which data center serves the database.");
  return meta.served_by_colo;
}

/**
 * `{ region, from }`: what the deploy places the API with, or `region: null` to leave the config's own placement.
 * `flag` is the operator's --api-region; `readD1` returns the output of a one-row D1 query.
 */
export function apiRegion({ flag = null, provider, targetHost = null, readD1 }) {
  if (flag !== null) {
    if (!/^(?:aws|gcp|azure):[a-z0-9-]+$/.test(flag)) throw new Error(`--api-region takes a cloud region such as aws:eu-central-1, got ${JSON.stringify(flag)}.`);
    return { region: flag, from: "--api-region" };
  }
  if (provider === "d1") {
    const colo = d1Colo(readD1());
    return { region: REGION_OF_COLO[colo] ?? null, from: `the D1 database is served from ${colo}` };
  }
  // A Turso and a Neon host name their region: <database>-<organisation>.aws-eu-west-1.turso.io, <endpoint>.eu-west-2.aws.neon.tech.
  const named = { turso: /\.aws-([a-z0-9-]+)\.turso\.io$/i, postgres: /\.([a-z0-9-]+)\.aws\.neon\.tech$/i }[provider];
  const aws = named?.exec(targetHost ?? "")?.[1];
  return { region: aws ? `aws:${aws.toLowerCase()}` : null, from: `the ${provider} database's host` };
}

/** What a committed config must leave to the deploy: a region in it would be every new store's. Returns problems. */
export function committedPlacementProblems(configPath, config) {
  const { placement } = config ?? {};
  if (placement === undefined || JSON.stringify(placement) === '{"mode":"smart"}') return [];
  return [`${configPath} names a placement of its own. A deploy sets the region of the store's database (scripts/api-region.mjs, --api-region); commit { "mode": "smart" }.`];
}
