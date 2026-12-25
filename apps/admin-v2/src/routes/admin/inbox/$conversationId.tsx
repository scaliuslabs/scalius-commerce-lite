import { createFileRoute } from "@tanstack/react-router";
import { InboxWorkspace } from "~/components/admin/inbox/InboxWorkspace";
import { threadQueryOptions } from "~/lib/api-query-options/inbox";
import { validateInboxSearch } from "~/components/admin/inbox/inbox-search";
import { pageHead } from "~/i18n/page-titles";
import { RouteErrorComponent } from "~/lib/route-error";
import { warmRouteQuery } from "~/lib/route-query-warming";

/** One conversation beside the inbox list (a page of its own on phones). */
export const Route = createFileRoute("/admin/inbox/$conversationId")({
  validateSearch: validateInboxSearch,
  loader: ({ context: { queryClient }, params }) => warmRouteQuery(queryClient, threadQueryOptions(params.conversationId)),
  head: () => pageHead("inbox"),
  // The list beside the conversation keeps its place while conversations open.
  remountDeps: () => undefined,
  component: InboxConversationPage,
  errorComponent: RouteErrorComponent,
});

function InboxConversationPage() {
  const search = Route.useSearch();
  const { conversationId } = Route.useParams();
  return <InboxWorkspace search={search} selectedId={conversationId} />;
}
