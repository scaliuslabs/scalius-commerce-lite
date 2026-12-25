// The reviewed reads `scalius_answer` runs in one call: a workflow whose card
// lists fixed read steps and the fields each answers with. The catalogue is
// checked when it is generated (catalog.ts); here a card's steps get their
// inputs, and an answer is cut to its reviewed fields.
import type { AgentOperationInput } from "../dispatch-error";
import type { AgentWorkflowCard, AgentWorkflowCatalog, AgentWorkflowIntentRoute, AgentWorkflowOutputField, AgentWorkflowOutputProjection } from "./types";

type Scalar = string | number | boolean | null;
type ProjectedValue = Scalar | Scalar[] | Record<string, Scalar> | Array<Record<string, Scalar>>;
export type ProjectedWorkflowReadStep = Record<string, ProjectedValue>;

export interface WorkflowReadStep {
  /** `<phase>.<step>`: the key of its answer. */
  namespace: string;
  operationId: string;
  input: Pick<AgentOperationInput, "path" | "query" | "body">;
  output: AgentWorkflowOutputProjection;
}

export interface WorkflowRead {
  workflowId: string;
  rules: string[];
  /** Phases run in order; a phase's reads may run together. */
  phases: WorkflowReadStep[][];
}

/** Whether a route is a reviewed read that runs whole in one call. */
export function isAnswerable(route: Pick<AgentWorkflowIntentRoute, "kind" | "workflowId">): boolean {
  return route.kind === "read" && route.workflowId !== undefined;
}

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g)?.join(" ") ?? "";

/**
 * The reviewed read named by `question`: its id (with or without the
 * surface), its card's id or its title, whatever the case and punctuation.
 * Any other wording runs nothing: a fixed read answers only its own question,
 * so the caller is shown the reads that may answer instead.
 */
export function namedWorkflowRead(catalog: Pick<AgentWorkflowCatalog, "routes" | "cards">, surface: string, question: string): WorkflowRead | null {
  const asked = words(question);
  const route = asked === "" ? undefined : catalog.routes.find((candidate) => candidate.surface === surface && isAnswerable(candidate) &&
    [candidate.id, candidate.id.slice(surface.length + 1), candidate.workflowId!, candidate.title].some((name) => words(name) === asked));
  const card = route && catalog.cards.find((candidate) => candidate.id === route.workflowId);
  if (!route || !card) return null;
  const phases = card.phases.map((phase) => phase.steps.map((step) => ({
    namespace: `${phase.id}.${step.id}`,
    operationId: step.operationId,
    input: stepInput(card, step),
    output: step.output!,
  })));
  return { workflowId: card.id, rules: [...route.rules], phases };
}

/** The step's template with its card's fixed facts filled in. */
function stepInput(card: AgentWorkflowCard, step: AgentWorkflowCard["phases"][number]["steps"][number]): WorkflowReadStep["input"] {
  const template = structuredClone(step.input.template) as WorkflowReadStep["input"];
  for (const { templatePointer, source } of step.input.dependencies) {
    if (source.kind !== "fact") throw new Error(`${card.id} ${step.id} takes an input no fixed read has.`);
    const fact = card.requiredFacts.find((candidate) => candidate.id === source.factId);
    const value = fact?.defaultValue ?? (fact?.source.kind === "constant" ? fact.source.value : undefined);
    const fixed = source.factPointer === undefined ? value : valueAt(value, source.factPointer);
    const segments = pointerSegments(templatePointer);
    const parent = valueAt(template, segments.slice(0, -1)) as Record<string, unknown> | undefined;
    if (fixed === undefined || !parent) throw new Error(`${card.id} ${step.id} has no fixed value for ${templatePointer}.`);
    parent[segments.at(-1)!] = structuredClone(fixed);
  }
  return template;
}

const pointerSegments = (pointer: string) => pointer.split("/").slice(1).map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));

/** The own value at a JSON pointer, or undefined. */
function valueAt(root: unknown, pointer: string | readonly string[]): unknown {
  let value = root;
  for (const segment of typeof pointer === "string" ? pointerSegments(pointer) : pointer) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

const isScalar = (value: unknown): value is Scalar =>
  value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));

/**
 * A response cut to its card's reviewed fields. Null when one is missing or
 * is not a plain value: the whole answer then fails, never a part of it, and
 * nothing outside the list (a buyer's name in an order row) is carried.
 */
export function projectWorkflowRead(response: unknown, projection: AgentWorkflowOutputProjection): ProjectedWorkflowReadStep | null {
  const output: ProjectedWorkflowReadStep = {};
  for (const { pointer, alias, maxItems, exactItems, fields } of projection.selectors) {
    const selected = valueAt(response, pointer);
    if (maxItems === undefined) {
      const value = projectItem(selected, fields);
      if (value === undefined) return null;
      output[alias] = value;
      continue;
    }
    if (!Array.isArray(selected) || (exactItems !== undefined && selected.length !== exactItems)) return null;
    const items = selected.slice(0, maxItems).map((item) => projectItem(item, fields));
    if (items.includes(undefined)) return null;
    output[alias] = items as Scalar[] | Array<Record<string, Scalar>>;
  }
  return output;
}

function projectItem(item: unknown, fields: readonly AgentWorkflowOutputField[] | undefined): Scalar | Record<string, Scalar> | undefined {
  if (!fields) return isScalar(item) ? item : undefined;
  const projected: Record<string, Scalar> = {};
  for (const { pointer, alias } of fields) {
    const value = valueAt(item, pointer);
    if (!isScalar(value)) return undefined;
    projected[alias] = value;
  }
  return projected;
}
