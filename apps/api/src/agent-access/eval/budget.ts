// Per-task efficiency budgets: the most tool calls, describes, result bytes
// and failed calls a merchant task may spend. Budgets are maxima measured
// from the scripted run with a little headroom, so a regression (an extra
// describe, a larger result, a failed call) fails the eval, while changes
// that save calls keep passing.

/** A refusal that hands the merchant an approval link: part of the gated-write flow, not a failure. */
export const APPROVAL_REFUSAL = "confirmation_required";

export interface TaskBudget {
  calls: number;
  /** scalius_describe calls; no headroom by default, since an extra describe is the regression to catch. */
  describes?: number;
  /** Bytes of content text the agent read back, over the whole task. */
  resultBytes: number;
  /** Error results other than approval refusals; 0 when omitted. */
  failedCalls?: number;
}

export interface BudgetCall {
  tool: string;
  resultBytes: number;
  isError: boolean;
  errorCode?: string;
}

export interface BudgetUsage {
  calls: number;
  describes: number;
  resultBytes: number;
  failedCalls: number;
  /** Calls per tool, `scalius_` dropped: {search: 1, describe: 1, ...}. */
  callsByTool: Record<string, number>;
  bytesByTool: Record<string, number>;
}

const short = (tool: string) => tool.replace(/^scalius_/, "");

export const isFailedCall = (call: BudgetCall) => call.isError && call.errorCode !== APPROVAL_REFUSAL;

export function budgetUsage(calls: readonly BudgetCall[]): BudgetUsage {
  const callsByTool: Record<string, number> = {};
  const bytesByTool: Record<string, number> = {};
  for (const call of calls) {
    const tool = short(call.tool);
    callsByTool[tool] = (callsByTool[tool] ?? 0) + 1;
    bytesByTool[tool] = (bytesByTool[tool] ?? 0) + call.resultBytes;
  }
  return {
    calls: calls.length,
    describes: callsByTool.describe ?? 0,
    resultBytes: calls.reduce((sum, call) => sum + call.resultBytes, 0),
    failedCalls: calls.filter(isFailedCall).length,
    callsByTool,
    bytesByTool,
  };
}

const breakdown = (counts: Record<string, number>) =>
  Object.entries(counts).map(([tool, count]) => `${tool} ${count}`).join(", ");

/** Every way the task's calls exceed its budget, each line naming the task and a per-tool breakdown. */
export function budgetViolations(n: number, budget: TaskBudget | undefined, calls: readonly BudgetCall[]): string[] {
  if (!budget) return [`task ${n}: declares no budget`];
  const usage = budgetUsage(calls);
  const violations: string[] = [];
  if (usage.calls > budget.calls) {
    violations.push(`task ${n}: calls ${usage.calls} > budget ${budget.calls} (${breakdown(usage.callsByTool)})`);
  }
  if (budget.describes !== undefined && usage.describes > budget.describes) {
    violations.push(`task ${n}: describes ${usage.describes} > budget ${budget.describes} (${breakdown(usage.callsByTool)})`);
  }
  if (usage.resultBytes > budget.resultBytes) {
    violations.push(`task ${n}: resultBytes ${usage.resultBytes} > budget ${budget.resultBytes} (${breakdown(usage.bytesByTool)})`);
  }
  const failedBudget = budget.failedCalls ?? 0;
  if (usage.failedCalls > failedBudget) {
    const failed = calls.filter(isFailedCall).map((call) => `${short(call.tool)} ${call.errorCode ?? "error"}`);
    violations.push(`task ${n}: failedCalls ${usage.failedCalls} > budget ${failedBudget} (${failed.join(", ")})`);
  }
  return violations;
}

/** The budget the measured usage suggests: calls +10% (at least +1), describes exact, bytes +10% rounded up to 100. */
export function suggestedBudget(usage: BudgetUsage): TaskBudget {
  return {
    calls: Math.max(usage.calls + 1, Math.ceil(usage.calls * 1.1)),
    describes: usage.describes,
    resultBytes: Math.ceil((usage.resultBytes * 1.1) / 100) * 100,
    ...(usage.failedCalls > 0 ? { failedCalls: usage.failedCalls } : {}),
  };
}

export interface ApprovalCall {
  tool: string;
  args: Record<string, unknown>;
  dryRun: boolean;
  gated: boolean;
  errorCode?: string;
  approvalId?: string;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** A change's identity: the write's arguments without the approval id that redeems it. */
function changeKey(args: Record<string, unknown>): string {
  const { approvalId: _approvalId, dryRun: _dryRun, ...change } = args;
  return stable(change);
}

/**
 * Exactly one approval request per distinct gated change: each gated write
 * (not a dry run) must have been answered with confirmation_required and one
 * approvalId, and repeating the change (with or without that id) must not
 * mint another one.
 */
export function approvalViolations(calls: readonly ApprovalCall[]): string[] {
  const minted = new Map<string, { label: string; ids: Set<string> }>();
  for (const call of calls) {
    if (call.tool !== "scalius_write" || call.dryRun || !call.gated) continue;
    const key = changeKey(call.args);
    const label = typeof call.args.operationId === "string" ? call.args.operationId : "steps";
    const entry = minted.get(key) ?? { label, ids: new Set<string>() };
    minted.set(key, entry);
    if (call.errorCode === APPROVAL_REFUSAL && call.approvalId) entry.ids.add(call.approvalId);
  }
  return [...minted.values()].filter((entry) => entry.ids.size !== 1)
    .map((entry) => `${entry.label}: ${entry.ids.size} approval requests for one gated change`);
}
