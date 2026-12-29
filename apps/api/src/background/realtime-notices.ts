// The dashboard hears what work after the response wrote: the request's own
// notice went out with its answer, before this work began.
import { runWithReadObserver } from "@scalius/database/read-observer";
import { createEventWriteObserver } from "../middleware/event-dispatch";
import { publishRealtime, tableChanges } from "../realtime/publish";

export async function tellingTheDashboard(env: Env, work: () => Promise<unknown>): Promise<void> {
  const writes = createEventWriteObserver();
  try {
    await runWithReadObserver(writes, work);
  } finally {
    await publishRealtime(env, tableChanges(writes.realtimeTopics));
  }
}
