// scalius_search: what an agent can run for a goal, best match first. One
// index holds every operation and every reviewed workflow by its own words
// (id, summary, "use when" line, tags, description); the agent reads the hits
// and chooses. Nothing here interprets the sentence: a word the index does
// not hold adds nothing, and `area` (areas.ts) lists what words miss.
import { AGENT_OPERATIONS, AGENT_OPERATIONS_BY_ID, AGENT_WORKFLOW_CATALOG } from "../../generated/agent-operations.gen";
import type { AgentOperationManifestEntry } from "../../openapi/agent-operation-manifest";
import { loadAgentAccessBackend } from "../backend";
import type { AgentPrincipal, AgentResource } from "../types";
import type { AgentWorkflowIntentRoute } from "../workflows/types";
import { isConfirmGated } from "./confirm";
import { describeOperationBrief } from "./describe";
import { isMcpOperationExposure } from "./operations";
import { jsonBytes } from "./shape";

const SEARCH_MAX_LIMIT = 10;
const SEARCH_DEFAULT_LIMIT = 8;
/** Hits after a workflow that leads with its steps' inputs: only for when it is not the one meant. */
const HITS_AFTER_PLAN = 5;
/** Reviewed workflows among the hits: they name many operations, and must not crowd out the plain ones. */
const MAX_WORKFLOWS = 3;
/** A workflow leads when it holds every word of the goal the index knows and scores near the best. */
const WORKFLOW_LEADS_FROM = 0.9;
const PLAN_MAX_BYTES = 4 * 1024;
/** The first hits say when to use them; the rest say what they do. */
const HITS_WITH_USE = 3;
const SEARCH_MAX_BYTES = 6 * 1024;

export interface SearchHit {
  id: string;
  kind: "workflow" | "operation";
  title: string;
  summary?: string;
  /** It changes something: scalius_write runs it, and only a hit without this mark scalius_read. */
  write?: true;
  confirm?: true;
  /** A workflow's steps, in order. */
  operationIds?: string[];
  /** Of the first hit, when it is a workflow: its rules, and each step's inputs as scalius_describe gives them. */
  rules?: string[];
  inputs?: Record<string, unknown>;
}

/** Words that name nothing an operation does. */
const FILLER = new Set((
  "a an the this that these those it its is are be was were has have had will would should do does did can could " +
  "i im me my we us our you your he him his she her they them their who what which when where why how there here " +
  "to of for and or not no if in on at by as from with into out up so but just only then please show get want need like " +
  "all every any some one someone anyone everyone somebody everybody anybody people something anything thing " +
  "make makes making made let give gives gave put use"
).split(" "));

/**
 * What merchants and buyers say, and the words the operations use for it. It
 * joins vocabularies, one word to a few; it never decides an operation.
 */
const SAID_AS: Readonly<Record<string, readonly string[]>> = {
  back: ["restore"], bangla: ["language", "translation"], banner: ["theme", "section"], basket: ["cart"],
  best: ["report", "sales"], block: ["fraud"], bought: ["order", "customer"], broken: ["return", "support"],
  buy: ["cart", "checkout"], buyer: ["customer"], cash: ["cod"], client: ["customer"], cod: ["payment", "cash"],
  code: ["discount"], colour: ["option", "color"], connect: ["create"], coupon: ["discount"], courier: ["shipment", "delivery"],
  csv: ["export"], del: ["delete", "trash"], delete: ["remove", "trash"], deleted: ["trash"], deliver: ["delivery", "fulfillment", "shipping"], delivery: ["shipping"],
  dlt: ["delete", "trash"], earn: ["report"], empty: ["clear"], excel: ["export"], exchange: ["amendment", "return"],
  fake: ["fraud"], file: ["export"], find: ["list"], goods: ["purchase", "product"], header: ["placement"], headline: ["hero"],
  hide: ["status", "unpublish", "deactivate"], home: ["homepage"], image: ["media"], inventory: ["stock"], invite: ["invitation", "team"],
  limit: ["quantity"], live: ["publish", "status"], login: ["user", "session", "team"], logo: ["theme", "brand"], member: ["staff"],
  menu: ["navigation"], money: ["payment", "refund"], number: ["phone"], off: ["discount"], page: ["content"], paid: ["payment"],
  parcel: ["shipment"], pay: ["payment"], phone: ["customer"], photo: ["media", "image"], price: ["pricing"], profit: ["report"],
  refund: ["support"], remove: ["delete", "trash"], rider: ["cod", "delivery"], sale: ["discount", "promotion"], save: ["connect", "update"], sell: ["sales"],
  send: ["fulfillment", "shipment"], ship: ["fulfillment", "shipment"], shipping: ["delivery"], shop: ["location", "store"],
  size: ["option"], sold: ["report", "sales"], staff: ["team"], stock: ["inventory"], supplier: ["purchase"], swap: ["amendment"],
  tax: ["vat"], top: ["report", "sales"], track: ["order", "receipt", "shipment"], undo: ["restore", "discard"], unpaid: ["payment"],
  vat: ["tax"], warehouse: ["location"], website: ["theme", "storefront"],
};

/** One form for a word's plural, -ing, -ed and -er: enough for `refunded` to find `refund`. */
function stem(word: string): string {
  let root = word;
  if (root.length > 4 && root.endsWith("ies")) return `${root.slice(0, -3)}y`;
  if (root.length > 4 && /(?:s|x|z|ch|sh)es$/.test(root)) return root.slice(0, -2);
  if (root.length > 3 && root.endsWith("s") && !/(?:ss|us|is)$/.test(root)) root = root.slice(0, -1);
  if (root.length > 5 && root.endsWith("ing")) root = root.slice(0, -3);
  else if (root.length > 4 && root.endsWith("ed")) root = root.slice(0, -2);
  else if (root.length > 5 && root.endsWith("er")) root = root.slice(0, -2);
  if (root.length > 3 && /([^ls])\1$/.test(root)) root = root.slice(0, -1);
  return root.length > 4 && root.endsWith("e") ? root.slice(0, -1) : root;
}

const wordsOf = (text: string) => text.toLowerCase().replace(/['’]s\b/g, "").split(/[^a-z0-9]+/).filter(Boolean);

/** A number names a record or an amount, never an operation. */
const termsOf = (text: string) => wordsOf(text).filter((word) => word.length > 1 && !FILLER.has(word) && !/^\d+$/.test(word)).map(stem);

/** The parts of an entry and how much a word in each says. */
const PART_WEIGHTS = { id: 3, summary: 3, when: 2, workflows: 2, tags: 1, description: 0.3 } as const;
type Part = keyof typeof PART_WEIGHTS;

interface Entry {
  id: string;
  /** What it is called, without filler: "create product" for "Create a product". */
  title: string;
  operation?: AgentOperationManifestEntry;
  workflow?: AgentWorkflowIntentRoute;
  parts: Record<Part, string>;
}

/**
 * An operation of the app contract whose own "use when" line says it is for an app: the dashboard
 * has the one a merchant's assistant means. It is found by its own name, and listed in its area.
 */
const FOR_APPS = /\b(?:apps?|ERP|PIM|importer|webhook representation)\b/;
const isForApps = ({ operationId, when }: AgentOperationManifestEntry) => operationId.startsWith("dashboard.resources.") && FOR_APPS.test(when ?? "");

interface Index {
  entries: Entry[];
  /** For each word, the entries that hold it and how strongly. */
  postings: Map<string, Map<number, number>>;
}

const indexes = new Map<AgentResource, Index>();

/** Built from generated metadata only: safe at module scope. */
function indexOf(surface: AgentResource): Index {
  const known = indexes.get(surface);
  if (known) return known;
  const name = (id: string) => id.split(".").slice(1).join(" ").replace(/[_-]/g, " ");
  const routes = AGENT_WORKFLOW_CATALOG.routes.filter((route) => route.surface === surface);
  // What a reviewed workflow is asked for in is also said of its steps.
  const saidOf = new Map<string, string[]>();
  for (const route of routes) {
    for (const id of route.operationIds) saidOf.set(id, [...(saidOf.get(id) ?? []), route.title, route.summary, ...route.examples, ...route.tags]);
  }
  const entries: Entry[] = [
    ...AGENT_OPERATIONS.filter((operation) => operation.surface === surface && isMcpOperationExposure(operation)).map((operation) => ({
      id: operation.operationId,
      title: termsOf(operation.summary).join(" "),
      operation,
      parts: {
        id: name(operation.operationId), summary: operation.summary, when: operation.when ?? "", workflows: (saidOf.get(operation.operationId) ?? []).join(" "),
        tags: operation.tags.join(" "), description: operation.description ?? "",
      },
    })),
    ...routes.map((route) => ({
      id: route.id,
      title: termsOf(route.title).join(" "),
      workflow: route,
      parts: { id: name(route.id), summary: route.title, when: route.examples.join(" "), workflows: route.summary, tags: route.tags.join(" "), description: "" },
    })),
  ];
  const postings: Index["postings"] = new Map();
  for (const part of Object.keys(PART_WEIGHTS) as Part[]) {
    const terms = entries.map((entry) => termsOf(entry.parts[part]));
    const average = terms.reduce((sum, list) => sum + list.length, 0) / entries.length || 1;
    terms.forEach((list, entry) => {
      // A word counts for less in a longer text.
      const share = PART_WEIGHTS[part] / (0.5 + 0.5 * (list.length / average));
      for (const term of list) {
        const held = postings.get(term) ?? new Map<number, number>();
        held.set(entry, (held.get(entry) ?? 0) + share);
        postings.set(term, held);
      }
    });
  }
  const index = { entries, postings };
  indexes.set(surface, index);
  return index;
}

/** One letter added, left out, changed or swapped with the next. */
function isTypoOf(left: string, right: string): boolean {
  if (Math.abs(left.length - right.length) > 1) return false;
  let start = 0;
  while (start < left.length && left[start] === right[start]) start += 1;
  let a = left.length - 1;
  let b = right.length - 1;
  while (a >= start && b >= start && left[a] === right[b]) { a -= 1; b -= 1; }
  return (a <= start && b <= start) || (a === start + 1 && b === start + 1 && left[start] === right[b] && left[a] === right[start]);
}

/** Every entry sharing a word with the query, best first (BM25: a rare word says more, a repeated one little). */
function rankCatalogue(query: string, surface: AgentResource): Entry[] {
  const { entries, postings } = indexOf(surface);
  const words = wordsOf(query);
  // "check out" is "checkout" here, and not "check": a joined word stands for its two when more entries use it than its first.
  const uses = (word: string) => postings.get(stem(word))?.size ?? 0;
  const joinedAt = (at: number) => at > 0 && at < words.length ? words[at - 1]! + words[at]! : "";
  const replaces = (at: number) => uses(joinedAt(at)) > uses(words[at - 1] ?? "");
  const spoken = words.flatMap((word, at) => [
    ...(uses(joinedAt(at)) > 0 ? [joinedAt(at)] : []),
    ...(replaces(at) || replaces(at + 1) ? [] : [word]),
  ]);
  const asked = new Set(spoken.filter((each) => each.length > 1 && !FILLER.has(each) && !/^\d+$/.test(each)));
  let known = 0;
  const scores = new Map<number, number>();
  const matched = new Map<number, number>();
  for (const word of asked) {
    const term = stem(word);
    let held: Array<readonly [string, number]> = [[term, 1], ...(SAID_AS[word] ?? SAID_AS[term] ?? []).map((other) => [stem(other), 0.8] as const)];
    if (!held.some(([each]) => postings.has(each)) && term.length >= 4) {
      held = [...postings.keys()].filter((each) => each.length >= 4 && isTypoOf(each, term)).map((each) => [each, 0.7] as const);
    }
    const best = new Map<number, number>();
    for (const [each, trust] of held) {
      const found = postings.get(each);
      if (!found) continue;
      const rarity = Math.log(1 + (entries.length - found.size + 0.5) / (found.size + 0.5));
      for (const [entry, strength] of found) {
        best.set(entry, Math.max(best.get(entry) ?? 0, trust * rarity * strength * 2.2 / (strength + 2.4)));
      }
    }
    if (best.size > 0) known += 1;
    for (const [entry, score] of best) {
      scores.set(entry, (scores.get(entry) ?? 0) + score);
      matched.set(entry, (matched.get(entry) ?? 0) + 1);
    }
  }
  const name = termsOf(query).join(" ");
  const value = ([entry, score]: readonly [number, number]) => {
    const { id, title } = entries[entry]!;
    // Asked for by its own name.
    if (title === name) return Number.MAX_VALUE;
    // Two of the sentence's words beat one word said twice.
    return score * (0.5 + 0.5 * matched.get(entry)! / asked.size) * (id.startsWith("dashboard.resources.") ? 0.7 : 1);
  };
  const ranked = [...scores].map(([entry, score]) => ({ entry, value: value([entry, score]) }))
    .filter(({ entry, value: worth }) => worth === Number.MAX_VALUE || !entries[entry]!.operation || !isForApps(entries[entry]!.operation!))
    .sort((left, right) => right.value - left.value || left.entry - right.entry);
  const best = ranked[0];
  if (best && best.value < Number.MAX_VALUE) {
    // A workflow leads when it holds the whole goal; one that holds part of it never stands before every operation.
    const leader = ranked.findIndex(({ entry, value: worth }) =>
      entries[entry]!.workflow && matched.get(entry) === known && worth >= best.value * WORKFLOW_LEADS_FROM);
    const first = leader < 0 && entries[best.entry]!.workflow ? ranked.findIndex(({ entry }) => entries[entry]!.operation) : leader;
    if (first > 0) ranked.unshift(...ranked.splice(first, 1));
  }
  return ranked.map(({ entry }) => entries[entry]!);
}

function hitOf(entry: Entry, position: number): SearchHit {
  const { operation, workflow } = entry;
  // A check on the storefront is a buyer connection's step: scalius_describe names it apart.
  const steps = operation ? [operation] : workflow!.operationIds.map((id) => AGENT_OPERATIONS_BY_ID[id]!).filter(({ surface }) => surface === workflow!.surface);
  const operationIds = steps.map(({ operationId }) => operationId);
  return {
    id: entry.id,
    kind: operation ? "operation" : "workflow",
    title: operation?.summary ?? workflow!.title,
    ...(position < HITS_WITH_USE ? { summary: operation ? operation.when ?? operation.summary : workflow!.summary } : {}),
    ...(steps.some((step) => step.risk !== "read") ? { write: true as const } : {}),
    ...(steps.some((step) => isConfirmGated(step)) ? { confirm: true as const } : {}),
    ...(workflow ? { operationIds } : {}),
    ...(workflow && position === 0 ? { rules: workflow.rules, ...stepInputs(operationIds) } : {}),
  };
}

/** Each step's inputs, so a workflow that fits can be run without describing its steps; none when they are too long to read. */
function stepInputs(operationIds: readonly string[]): { inputs?: Record<string, unknown> } {
  const inputs = Object.fromEntries(operationIds.map((id) => [id, describeOperationBrief(AGENT_OPERATIONS_BY_ID[id]!, "compact").inputs]));
  return jsonBytes(inputs) <= PLAN_MAX_BYTES ? { inputs } : {};
}

/** Whether a hit only reads: what may answer a question. */
function answersQuestion(hit: SearchHit): boolean {
  return (hit.operationIds ?? [hit.id]).every((operationId) => AGENT_OPERATIONS_BY_ID[operationId]?.risk === "read");
}

/**
 * The reads that may answer a question, each ready for scalius_read: what it takes and an example
 * input, so the next call is the read itself. The later ones go without when they are too long together.
 */
export function readsReadyToRun(hits: readonly SearchHit[]) {
  let room = PLAN_MAX_BYTES;
  return hits.filter(answersQuestion).slice(0, 4).map((hit) => {
    if (hit.kind === "workflow") return hit;
    const { inputs, example } = describeOperationBrief(AGENT_OPERATIONS_BY_ID[hit.id]!, "compact");
    room -= jsonBytes({ inputs, example });
    return room < 0 ? hit : { ...hit, inputs, example };
  });
}

/** Up to `limit` hits this connection can run, best first, within 6 KiB. */
export async function searchCapabilities(input: {
  query: string;
  limit?: number;
  surface: AgentResource;
  principal: AgentPrincipal;
}): Promise<{ hits: SearchHit[]; notes?: string[] }> {
  const limit = Math.max(1, Math.min(input.limit ?? SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT));
  const backend = await loadAgentAccessBackend();
  const answers = new Map<string, Promise<boolean>>();
  const mayRun = (operationId: string): Promise<boolean> => {
    const operation = AGENT_OPERATIONS_BY_ID[operationId];
    if (!operation || !isMcpOperationExposure(operation)) return Promise.resolve(false);
    // A dashboard workflow may check its result on the storefront; that step runs on a buyer's connection.
    if (operation.surface !== input.surface) return Promise.resolve(input.surface === "dashboard" && operation.risk === "read");
    const known = answers.get(operationId);
    if (known) return known;
    const answer = Promise.resolve(backend.authorizeOperation(input.principal, {
      rbac: operation.rbac, risk: operation.risk, surface: operation.surface, exposure: operation.exposure,
      principals: operation.principals, grantScope: operation.grantScope ?? null,
    }));
    answers.set(operationId, answer);
    return answer;
  };
  const hits: SearchHit[] = [];
  let workflows = 0;
  for (const entry of rankCatalogue(input.query, input.surface)) {
    const plan = hits[0]?.inputs ? hits[0].operationIds! : null;
    if (hits.length >= limit || (plan && input.limit === undefined && hits.length > HITS_AFTER_PLAN)) break;
    // The plan holds it already.
    if (plan?.includes(entry.id)) continue;
    if (entry.workflow && workflows >= MAX_WORKFLOWS) continue;
    if (!(await Promise.all((entry.workflow?.operationIds ?? [entry.id]).map(mayRun))).every(Boolean)) continue;
    if (entry.workflow) workflows += 1;
    hits.push(hitOf(entry, hits.length));
  }
  // The operations are described in English: another language matches nothing, or by accident.
  const notes = /\p{L}/u.test(input.query.replace(/\p{Script=Latin}/gu, "")) ? ["Search reads English only: translate the goal and search again."] : [];
  while (hits.length > 1 && jsonBytes({ hits, notes }) > SEARCH_MAX_BYTES) hits.pop();
  return notes.length > 0 ? { hits, notes } : { hits };
}
