const RECOVERABLE_ROUTE_RELOAD_KEY =
  "scalius-admin:recoverable-route-error-reload";

const RECOVERABLE_ROUTE_ERROR_PATTERNS = [
  "failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "importing a module script failed",
  "chunkloaderror",
  "loading chunk",
  "css_chunk_load_failed",
];

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name} ${error.message} ${error.stack ?? ""}`;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "";
  }
}

export function isRecoverableRouteLoadError(error: unknown): boolean {
  const normalized = errorText(error).toLowerCase();
  return RECOVERABLE_ROUTE_ERROR_PATTERNS.some((pattern) =>
    normalized.includes(pattern),
  );
}

export function recoverableRouteErrorSignature(error: unknown): string {
  return errorText(error).slice(0, 240);
}

export function reloadRecoverableRouteOnce({
  error,
  pathname,
  storage,
  reload,
}: {
  error: unknown;
  pathname: string;
  storage: Pick<Storage, "getItem" | "setItem">;
  reload: () => void;
}): boolean {
  if (!isRecoverableRouteLoadError(error)) return false;

  const signature = `${pathname}:${recoverableRouteErrorSignature(error)}`;
  if (storage.getItem(RECOVERABLE_ROUTE_RELOAD_KEY) === signature) {
    return false;
  }

  storage.setItem(RECOVERABLE_ROUTE_RELOAD_KEY, signature);
  reload();
  return true;
}

/** Loads the page anew. With text in one of its fields the browser asks first: a press on "Try again" must not lose it unasked. */
export function reloadPage(): void {
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("textarea, input:not([type=checkbox], [type=radio], [type=hidden])");
  if ([...fields].some((field) => field.value.trim())) window.addEventListener("beforeunload", (event) => event.preventDefault(), { once: true });
  window.location.reload();
}
