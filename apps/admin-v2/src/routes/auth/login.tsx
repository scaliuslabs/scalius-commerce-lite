import { createFileRoute } from "@tanstack/react-router";
import { LoginForm } from "~/components/auth/LoginForm";
import { loginPageGuard } from "~/lib/auth-guards";
import { handoffRefusal, type HandoffRefusal } from "@scalius/shared/sign-in-return";
import { signInReturnSearch } from "~/lib/sign-in-return";
import { pageHead } from "~/i18n/page-titles";

export const Route = createFileRoute("/auth/login")({
  // `next`: the dashboard page sign-in returns to (validated: never another site).
  // `refused`: why a link from the sign-in service did not open the store.
  validateSearch: (search: Record<string, unknown>): { next?: string; refused?: HandoffRefusal } => {
    const refused = handoffRefusal(search.refused);
    return { ...signInReturnSearch(search), ...(refused ? { refused } : {}) };
  },
  beforeLoad: ({ search }) => loginPageGuard(search.next),
  head: () => pageHead("signIn"),
  component: LoginPage,
});

function LoginPage() {
  const { signIn, signedOut } = Route.useRouteContext();
  const { next, refused } = Route.useSearch();
  return <LoginForm signIn={signIn} signedOut={signedOut} refused={refused} next={next} />;
}
