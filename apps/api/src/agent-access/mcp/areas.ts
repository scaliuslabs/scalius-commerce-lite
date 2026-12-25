// The catalogue by area: what scalius_search answers for `area`. Ranking can
// miss words nobody foresaw; a list of an area's operations cannot, so every
// operation is at most one read of its area away. The area names stand in the
// tool's own description, which a client reads once.
import { AGENT_OPERATIONS } from "../../generated/agent-operations.gen";
import type { AgentPrincipal, AgentResource } from "../types";
import { isConfirmGated } from "./confirm";
import { getAuthorizedOperation, isMcpOperationExposure } from "./operations";
import { jsonBytes } from "./shape";

const AREA_MAX_BYTES = 8 * 1024;

interface SurfaceAreas {
  /** Each area's operation ids, in the manifest's order. */
  operations: ReadonlyMap<string, readonly string[]>;
}

const bySurface = new Map<AgentResource, SurfaceAreas>();

/** `dashboard.orders.refund` is in `orders`; `dashboard.inventory_transfers.delete` in `inventory`, the area its name starts with. */
function areasOf(surface: AgentResource): SurfaceAreas {
  const known = bySurface.get(surface);
  if (known) return known;
  const operations = AGENT_OPERATIONS.filter((operation) => operation.surface === surface && isMcpOperationExposure(operation));
  const segment = (operationId: string) => {
    const parts = operationId.split(".");
    return parts[0] === surface ? parts[1]! : parts[0]!;
  };
  const names = new Set(operations.map((operation) => segment(operation.operationId)));
  const areaOf = (name: string): string => {
    const words = name.split("_");
    for (let length = 1; length < words.length; length += 1) {
      const parent = words.slice(0, length).join("_");
      if (names.has(parent)) return parent;
    }
    return name;
  };
  const grouped = new Map<string, string[]>();
  for (const { operationId } of operations) {
    const area = areaOf(segment(operationId));
    grouped.set(area, [...(grouped.get(area) ?? []), operationId]);
  }
  const built = { operations: grouped };
  bySurface.set(surface, built);
  return built;
}

/** The area names, for the tool's description. `resources` holds the apps' twins of the dashboard's own operations. */
export function areaNames(surface: AgentResource): string[] {
  return [...areasOf(surface).operations.keys()].filter((name) => name !== "resources").sort();
}

/** Every operation of an area this connection can run, with what it does; null when there is no such area. */
export async function listArea(area: string, surface: AgentResource, principal: AgentPrincipal): Promise<Record<string, unknown> | null> {
  const name = area.trim().toLowerCase();
  const { operations: areas } = areasOf(surface);
  // `resources.products`: part of an area too long to list whole.
  const ids = areas.get(name) ?? (name.includes(".") ? [...areas.values()].flat().filter((id) => id.startsWith(`${surface}.${name}.`)) : []);
  if (ids.length === 0) return null;
  const operations: Array<{ id: string; title?: string; write?: true; confirm?: true }> = [];
  for (const id of ids) {
    const operation = await getAuthorizedOperation(id, surface, principal);
    if (operation) operations.push({ id, title: operation.summary, ...(operation.risk !== "read" ? { write: true as const } : {}), ...(isConfirmGated(operation) ? { confirm: true as const } : {}) });
  }
  const notAllowed = ids.length - operations.length;
  const answer = (rows: typeof operations) => ({ area, operations: rows, ...(notAllowed > 0 ? { notAllowed } : {}) });
  // Names alone still say what there is; the summaries give way first.
  if (jsonBytes(answer(operations)) > AREA_MAX_BYTES) for (const row of operations) delete row.title;
  let shown = operations.length;
  while (shown > 1 && jsonBytes(answer(operations.slice(0, shown))) > AREA_MAX_BYTES) shown -= 1;
  return { ...answer(operations.slice(0, shown)), ...(shown < operations.length ? { more: operations.length - shown } : {}) };
}
