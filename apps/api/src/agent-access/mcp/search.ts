// scalius_search: ranked candidates for a merchant or buyer goal. The
// reviewed workflow resolver contributes curated plans, choices and safety
// controls; a lexical index over the authorized operations contributes the
// rest, so the model picks from evidence instead of trusting one route.

import { AGENT_OPERATIONS, AGENT_OPERATIONS_BY_ID } from "../../generated/agent-operations.gen";
import type { AgentOperationManifestEntry } from "../../openapi/agent-operation-manifest";
import { loadAgentAccessBackend } from "../backend";
import type { AgentPrincipal, AgentResource } from "../types";
import { isConfirmGated } from "./confirm";
import { describeOperationBrief } from "./describe";
import { isMcpOperationExposure } from "./operations";
import { jsonBytes } from "./shape";
import { resolveAuthorizedWorkflow, type AuthorizedWorkflowPlan } from "./workflows";
import { AGENT_WORKFLOW_CONTROL_GUARDS } from "../workflows/controls";
import { searchAgentWorkflows } from "../workflows/resolver";
import { requestedMutation } from "../workflows/resolver-core";

const SEARCH_DEFAULT_LIMIT = 6;
export const SEARCH_MAX_LIMIT = 10;
/** Hits beside an inlined plan. */
const HITS_WITH_PLAN = 4;
const SUMMARY_CHARS = 160;
const INLINE_PLAN_MIN_CONFIDENCE = 0.8;
const INLINE_PLAN_MAX_BYTES = 4 * 1024;
const SEARCH_MAX_BYTES = 6 * 1024;

export interface SearchHit {
  id: string;
  kind: "workflow" | "operation" | "control";
  title: string;
  summary: string;
  score: number;
  risk?: string;
  stability?: string;
  confirm?: true;
  operationIds?: string[];
  plan?: Record<string, unknown>;
  resource?: string;
  disposition?: string;
  code?: string;
  safePlan?: Record<string, unknown> | null;
  /** Control hits only: the router's advice. No server code reads the control. */
  guidance?: true;
  /** Control hits only: the rule the control states is also enforced by server code. */
  enforced?: true;
}

/** A hit as the agent reads it: the order says what the rankers' scores would, on one scale. */
export type ListedHit = Omit<SearchHit, "score" | "stability">;

const STOPWORDS = new Set([
  "a", "an", "the", "to", "of", "for", "and", "or", "my", "me", "i", "in", "on", "at", "with", "all", "every",
  "is", "are", "be", "it", "this", "that", "what", "which", "how", "please", "show", "can", "do", "does", "from",
  "by", "as", "our", "we", "you", "your", "get", "set", "want", "need", "would", "like", "into", "there", "any",
  "then", "them", "these", "those", "who", "will", "only", "one", "some", "each", "new", "store", "shop", "storefront", "dashboard",
]);

/** A few merchant words that name a different operation vocabulary. */
const SYNONYMS: Record<string, string[]> = {
  stock: ["inventory", "stock"],
  inventory: ["inventory", "stock"],
  coupon: ["discount"],
  code: ["discount", "code"],
  sale: ["discount", "promotion"],
  off: ["discount"],
  headline: ["headline", "hero"],
  header: ["header", "placement"],
  back: ["back", "restore"],
  deleted: ["trashed", "delete"],
  connect: ["connect", "create"],
  save: ["save", "connect", "update"],
  bought: ["order"],
  buy: ["cart", "checkout"],
  sell: ["sales", "sell"],
  sold: ["sales", "sell"],
  price: ["price", "pricing"],
  cod: ["cod", "payment", "cash"],
  // "The cash the rider brought back" is cash on delivery collected.
  cash: ["cash", "cod"],
  rider: ["rider", "cod", "delivery"],
  vat: ["tax"],
  tax: ["tax"],
  delivery: ["shipping", "delivery"],
  deliver: ["delivery", "fulfillment", "shipping"],
  send: ["fulfillment", "shipment", "send"],
  ship: ["fulfillment", "shipment"],
  track: ["order", "receipt", "shipment"],
  broken: ["return", "support"],
  refund: ["refund", "support"],
  shipping: ["shipping", "delivery"],
  staff: ["staff", "team"],
  member: ["staff", "member"],
  invite: ["invitation", "invite", "team"],
  menu: ["navigation", "menu"],
  page: ["page", "content"],
  home: ["home", "homepage"],
  photo: ["media", "image"],
  image: ["media", "image"],
  cancel: ["cancel", "status"],
  buyer: ["customer"],
  client: ["customer"],
};

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("es") && /(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  return word;
}

function searchTerms(text: string): string[] {
  return text.toLowerCase()
    .split(/[^a-z0-9]+/)
    // A number names a record or an amount, never an operation.
    .filter((word) => word.length > 1 && !STOPWORDS.has(word) && !/^\d+$/.test(word))
    .map(stem);
}

interface IndexedOperation {
  operation: AgentOperationManifestEntry;
  id: Set<string>;
  summary: Set<string>;
  tags: Set<string>;
  when: Set<string>;
  description: Set<string>;
  /** Written for apps ("Use when an app ..."): its dashboard twin does the same for an agent. */
  forApps: boolean;
}

interface OperationIndex {
  entries: IndexedOperation[];
  /** How telling a word is: "stripe" names three operations, "check" a hundred. */
  weight(term: string): number;
}

const indexes = new Map<AgentResource, OperationIndex>();

/** Immutable generated metadata only: safe at module scope. */
function operationIndex(surface: AgentResource): OperationIndex {
  const existing = indexes.get(surface);
  if (existing) return existing;
  const built = AGENT_OPERATIONS
    .filter((operation) => operation.surface === surface && isMcpOperationExposure(operation))
    .map((operation) => ({
      operation,
      id: new Set(searchTerms(operation.operationId.replace(/^(dashboard|storefront)\./, "").replace(/_/g, " "))),
      summary: new Set(searchTerms(operation.summary)),
      tags: new Set(operation.tags.flatMap(searchTerms)),
      when: new Set(searchTerms(operation.when ?? "")),
      description: new Set(searchTerms(operation.description ?? "")),
      forApps: operation.when?.startsWith("Use when an app ") ?? false,
    }));
  const uses = new Map<string, number>();
  for (const entry of built) {
    for (const term of new Set([...entry.id, ...entry.summary, ...entry.tags, ...entry.when, ...entry.description])) uses.set(term, (uses.get(term) ?? 0) + 1);
  }
  const index: OperationIndex = { entries: built, weight: (term) => Math.log(1 + built.length / (uses.get(term) ?? built.length)) };
  indexes.set(surface, index);
  return index;
}

function scoreOperation(entry: IndexedOperation, terms: readonly string[][], weight: (term: string) => number): number {
  let total = 0;
  let possible = 0;
  for (const alternatives of terms) {
    // A word no operation uses says nothing about which one is meant.
    const importance = Math.max(...alternatives.map(weight));
    let best = 0;
    for (const term of alternatives) {
      const value = (entry.id.has(term) ? 2 : 0) + (entry.summary.has(term) ? 2 : 0) + (entry.when.has(term) ? 2 : 0) +
        (entry.tags.has(term) ? 1 : 0) + (entry.description.has(term) ? 1 : 0);
      best = Math.max(best, value);
    }
    total += Math.min(best, 4) * importance;
    possible += 4 * importance;
  }
  return possible === 0 ? 0 : total / possible * (entry.forApps ? 0.7 : 1);
}

function clip(text: string, length = SUMMARY_CHARS): string {
  return text.length > length ? `${text.slice(0, length - 3)}...` : text;
}

/**
 * A confident plan carries each operation's inputs (the compact describe's
 * `inputs`), so the agent can call it without scalius_describe. Only while
 * the whole plan still fits `INLINE_PLAN_MAX_BYTES`; else it is left to
 * describe. The plan's operations are already authorized for this grant.
 */
function withInputContracts(inline: Record<string, unknown>, operationIds: readonly string[]): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const operationId of operationIds) {
    const operation = AGENT_OPERATIONS_BY_ID[operationId];
    if (!operation) return inline;
    inputs[operationId] = describeOperationBrief(operation, "compact").inputs;
  }
  const next = { ...inline, inputs };
  return jsonBytes(next) <= INLINE_PLAN_MAX_BYTES ? next : inline;
}

function compactPlan(plan: AuthorizedWorkflowPlan): Record<string, unknown> {
  return {
    operationIds: plan.operationIds,
    rules: plan.rules,
    requiresFacts: plan.requiresFacts,
    requiresConfirmation: plan.requiresConfirmation,
    requiresVerification: plan.requiresVerification,
    ...(plan.externalAudienceVerification.length > 0 ? { storefrontVerification: plan.externalAudienceVerification.map((item) => item.operationId) } : {}),
  };
}

function workflowResource(plan: AuthorizedWorkflowPlan): string | undefined {
  const id = plan.workflowIds[0];
  return plan.detail && id ? `scalius://workflows/${id}` : undefined;
}

function operationHit(operation: AgentOperationManifestEntry, score: number): SearchHit {
  return {
    id: operation.operationId,
    kind: "operation",
    title: clip(operation.summary),
    summary: clip(operation.when ?? operation.description ?? operation.summary),
    score: Number(score.toFixed(3)),
    risk: operation.risk,
    stability: operation.stability,
    ...(isConfirmGated(operation) ? { confirm: true as const } : {}),
  };
}

/**
 * The resolver's single-operation fallback is an operation, not a workflow:
 * it is listed as one (or dropped when it names another audience's operation).
 */
function fallbackHit(source: string, operationIds: readonly string[], score: number): SearchHit | null | undefined {
  if (source !== "operation-fallback") return undefined;
  const operation = operationIds.length === 1 ? AGENT_OPERATIONS_BY_ID[operationIds[0]!] : undefined;
  return operation ? operationHit(operation, score) : null;
}

/**
 * A control passes through as advice: no server path reads the control itself, so the hit
 * says `guidance`. A control whose rule the server also enforces elsewhere says `enforced`
 * instead (AGENT_WORKFLOW_CONTROL_GUARDS names the code).
 */
export function controlHit(resolution: {
  disposition: string;
  classification: { controlId: string; code: string; reason: string };
  safePlan: AuthorizedWorkflowPlan | null;
}): SearchHit {
  const enforced = resolution.classification.controlId in AGENT_WORKFLOW_CONTROL_GUARDS;
  return {
    id: resolution.classification.controlId,
    kind: "control",
    title: clip(resolution.classification.code),
    summary: clip(resolution.classification.reason),
    score: 1,
    ...(enforced ? { enforced: true as const } : { guidance: true as const }),
    disposition: resolution.disposition,
    code: resolution.classification.code,
    safePlan: resolution.safePlan ? compactPlan(resolution.safePlan) : null,
  };
}

async function workflowHits(query: string, surface: AgentResource, principal: AgentPrincipal) {
  const resolution = await resolveAuthorizedWorkflow({ prompt: query, surface, principal });
  const hits: SearchHit[] = [];
  const notes: string[] = "safetyNotes" in resolution ? resolution.safetyNotes : [];
  if (resolution.kind === "plan" && fallbackHit(resolution.plan.source, resolution.plan.operationIds, resolution.plan.confidence) !== undefined) {
    const hit = fallbackHit(resolution.plan.source, resolution.plan.operationIds, resolution.plan.confidence);
    if (hit) hits.push(hit);
  } else if (resolution.kind === "plan") {
    const plan = resolution.plan;
    const inline = withInputContracts(compactPlan(plan), plan.operationIds);
    hits.push({
      id: plan.routeIds[0] ?? plan.workflowIds[0] ?? plan.operationIds[0] ?? "plan",
      kind: "workflow",
      title: clip(plan.title),
      summary: clip(plan.summary),
      score: plan.confidence,
      operationIds: plan.operationIds,
      ...(plan.confidence >= INLINE_PLAN_MIN_CONFIDENCE && jsonBytes(inline) <= INLINE_PLAN_MAX_BYTES ? { plan: inline } : {}),
      ...(workflowResource(plan) ? { resource: workflowResource(plan) } : {}),
    });
  } else if (resolution.kind === "choices") {
    for (const choice of resolution.choices) {
      const fallback = fallbackHit(choice.source, choice.operationIds, choice.confidence);
      if (fallback !== undefined) {
        if (fallback) hits.push(fallback);
        continue;
      }
      hits.push({
        id: choice.id,
        kind: "workflow",
        title: clip(choice.title),
        summary: clip(choice.summary),
        score: choice.confidence,
        operationIds: choice.operationIds,
      });
    }
  } else if (resolution.kind === "control") {
    hits.push(controlHit(resolution));
  }
  return { hits, notes };
}

/**
 * The ranked catalogue (workflows/resolver-core.ts `createWorkflowSearch`):
 * routes and operations scored together over their "Use when" lines, kept
 * only when the grant can run every operation of the hit.
 */
async function rankedHits(
  query: string,
  surface: AgentResource,
  principal: AgentPrincipal,
  limit: number,
): Promise<SearchHit[]> {
  const backend = await loadAgentAccessBackend();
  const authorized = new Map<string, boolean>();
  const allowed = async (operationId: string): Promise<boolean> => {
    const known = authorized.get(operationId);
    if (known !== undefined) return known;
    const operation = AGENT_OPERATIONS_BY_ID[operationId];
    const result = operation !== undefined &&
      operation.surface === surface &&
      isMcpOperationExposure(operation) &&
      await backend.authorizeOperation(principal, {
        rbac: operation.rbac,
        risk: operation.risk,
        surface: operation.surface,
        exposure: operation.exposure,
        principals: operation.principals,
        grantScope: operation.grantScope ?? null,
      });
    authorized.set(operationId, result);
    return result;
  };
  const hits: SearchHit[] = [];
  for (const hit of searchAgentWorkflows({ query, surface, limit: SEARCH_MAX_LIMIT }).hits) {
    if (hits.length >= limit) break;
    let usable = true;
    for (const operationId of hit.operationIds) {
      if (!(await allowed(operationId))) {
        usable = false;
        break;
      }
    }
    if (!usable) continue;
    if (hit.kind === "operation") {
      hits.push(operationHit(AGENT_OPERATIONS_BY_ID[hit.id]!, hit.confidence));
      continue;
    }
    hits.push({
      id: hit.id,
      kind: "workflow",
      title: clip(hit.title),
      summary: clip(hit.summary),
      score: hit.confidence,
      risk: hit.risk,
      stability: hit.stability,
      operationIds: hit.operationIds,
      ...(hit.operationIds.some((operationId) => isConfirmGated(AGENT_OPERATIONS_BY_ID[operationId]!)) ? { confirm: true as const } : {}),
    });
  }
  return hits;
}

async function operationHits(
  query: string,
  surface: AgentResource,
  principal: AgentPrincipal,
  limit: number,
): Promise<SearchHit[]> {
  const terms = searchTerms(query).map((term) => [...new Set([term, ...(SYNONYMS[term] ?? []).map(stem)])]);
  if (terms.length === 0) return [];
  const backend = await loadAgentAccessBackend();
  const index = operationIndex(surface);
  // "Export the orders" is not "list orders": the request's own verb decides between a read and a write over the same nouns.
  const change = requestedMutation(query);
  const ranked = index.entries
    .map((entry) => ({ entry, score: scoreOperation(entry, terms, index.weight) * (change && entry.operation.risk === "read" ? 0.75 : 1) }))
    .filter((candidate) => candidate.score >= 0.2)
    .sort((left, right) => right.score - left.score || left.entry.operation.operationId.localeCompare(right.entry.operation.operationId));
  const hits: SearchHit[] = [];
  for (const { entry, score } of ranked) {
    if (hits.length >= limit) break;
    const operation = entry.operation;
    const authorized = await backend.authorizeOperation(principal, {
      rbac: operation.rbac,
      risk: operation.risk,
      surface: operation.surface,
      exposure: operation.exposure,
      principals: operation.principals,
    });
    if (!authorized) continue;
    hits.push(operationHit(operation, score));
  }
  return hits;
}

/** A hit that can answer a data question: a control to honour, or a read whose every step only reads. */
export function answersQuestion(hit: SearchHit): boolean {
  if (hit.kind === "control") return true;
  const steps = hit.kind === "operation" ? [hit.id] : hit.operationIds ?? [];
  return steps.length > 0 && steps.every((operationId) => AGENT_OPERATIONS_BY_ID[operationId]?.risk === "read");
}

/** A plan the resolver committed to, or a control the agent must read: it leads whatever else matches. */
const leads = (hit: SearchHit) => hit.kind === "control" || (hit.kind === "workflow" && hit.score >= INLINE_PLAN_MIN_CONFIDENCE);

/**
 * One list from the three rankers. They score on different scales, so they
 * vote by position: a hit two of them place high comes before one that only
 * one does, and no ranker's guesses push another's first answer off the page.
 */
function fuseHits(resolved: SearchHit[], ranked: SearchHit[], lexical: SearchHit[], limit: number): SearchHit[] {
  const votes = new Map<string, { hit: SearchHit; score: number }>();
  for (const list of [resolved, ranked, lexical]) {
    list.forEach((hit, position) => {
      const vote = 1 / (position + 2);
      const known = votes.get(hit.id);
      if (known) known.score += vote;
      else votes.set(hit.id, { hit, score: vote + (list === resolved && leads(hit) ? 10 : 0) });
    });
  }
  return [...votes.values()].sort((left, right) => right.score - left.score).slice(0, limit).map(({ hit }) => hit);
}

/**
 * Up to `limit` ranked hits: a confident workflow plan or a control first (the
 * plan inlines its compact steps), then the workflows and operations the
 * grant can run, best agreed first. Bounded to 6 KiB.
 */
export async function searchCapabilities(input: {
  query: string;
  limit?: number;
  surface: AgentResource;
  principal: AgentPrincipal;
}): Promise<{ hits: ListedHit[]; notes?: string[] }> {
  const limit = Math.max(1, Math.min(input.limit ?? SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT));
  const workflows = await workflowHits(input.query, input.surface, input.principal);
  const ranked = await rankedHits(input.query, input.surface, input.principal, limit);
  const operations = await operationHits(input.query, input.surface, input.principal, limit);
  const fused = fuseHits(workflows.hits, ranked, operations, limit);
  // A plan carries its operations' inputs; after one, the rest is only there for when it does not fit.
  const shown = fused[0]?.plan && input.limit === undefined ? fused.slice(0, HITS_WITH_PLAN) : fused;
  const hits: ListedHit[] = shown.map(({ score: _score, stability: _stability, ...hit }) => hit);
  const notes = workflows.notes.slice(0, 3).map((note) => clip(note, 200));
  // The operations are described in English: another language matches nothing, or by accident.
  if (/\p{L}/u.test(input.query.replace(/\p{Script=Latin}/gu, ""))) notes.unshift("Search reads English only: translate the goal and search again.");
  while (hits.length > 1 && jsonBytes({ hits, notes }) > SEARCH_MAX_BYTES) hits.pop();
  if (hits[0]?.plan && jsonBytes({ hits, notes }) > SEARCH_MAX_BYTES) delete hits[0].plan;
  return notes.length > 0 ? { hits, notes } : { hits };
}
