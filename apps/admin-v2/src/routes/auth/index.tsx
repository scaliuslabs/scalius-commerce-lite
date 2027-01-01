import { createFileRoute, redirect } from "@tanstack/react-router";

/** The bare address is the sign-in page: on its own it drew an empty card. */
export const Route = createFileRoute("/auth/")({
  beforeLoad: () => {
    throw redirect({ to: "/auth/login" });
  },
});
