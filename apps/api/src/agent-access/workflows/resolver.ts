import {
  AGENT_OPERATIONS,
  AGENT_WORKFLOW_CATALOG,
} from "../../generated/agent-operations.gen";
import { createWorkflowSearch, type WorkflowSearchInput, type WorkflowSearchResult } from "./resolver-core";

export {
  
  
  
  
  
  
  
  
  type WorkflowSearchInput,
  type WorkflowSearchResult,
} from "./resolver-core";

const sources = {
  catalog: AGENT_WORKFLOW_CATALOG,
  operations: AGENT_OPERATIONS,
};
const defaultSearch = createWorkflowSearch(sources);

/** Ranked workflow and operation candidates for a merchant goal (MCP `scalius_search`). */
export function searchAgentWorkflows(input: WorkflowSearchInput): WorkflowSearchResult {
  return defaultSearch(input);
}
