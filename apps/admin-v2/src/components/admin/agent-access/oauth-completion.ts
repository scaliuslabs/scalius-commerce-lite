export function getTrustedOAuthCompletionUrl(
  value: string,
  trustedApiOrigin: string,
): string | null {
  let completion: URL;
  try {
    completion = new URL(value);
  } catch {
    return null;
  }
  // The decided request and the ticket the decision was answered with, and nothing else.
  if (
    completion.origin !== trustedApiOrigin ||
    !/^\/oauth\/complete\/aar_[A-Za-z0-9_-]{8,120}\/[0-9a-f]{64}$/.test(completion.pathname) ||
    completion.search !== "" ||
    completion.hash !== ""
  ) {
    return null;
  }
  return completion.href;
}

export function getOAuthDecisionCompletionUrl(
  result: { status: string; completionUrl?: string },
  trustedApiOrigin: string,
): string | null {
  if (
    (result.status !== "approved" && result.status !== "denied") ||
    !result.completionUrl
  ) {
    return null;
  }
  return getTrustedOAuthCompletionUrl(result.completionUrl, trustedApiOrigin);
}

export function navigateOAuthDecisionCompletion(
  result: { status: string; completionUrl?: string },
  trustedApiOrigin: string,
  assign: (url: string) => void = (url) => window.location.assign(url),
): boolean {
  const completionUrl = getOAuthDecisionCompletionUrl(
    result,
    trustedApiOrigin,
  );
  if (!completionUrl) return false;
  assign(completionUrl);
  return true;
}
