// Sends the codes a request asked for. Small on purpose: routes import it
// statically, and the delivery code (background/otp.ts) loads only then.
import type { Database } from "@scalius/database/client";
import { AppError } from "@scalius/core/errors";
import type { OtpDelivery } from "@scalius/core/modules/customers";
import { LAST_CODE_WORKS_REASON } from "@scalius/shared/customer-auth-policy";
import { isMarketSubfolder, STOREFRONT_PRESENCE_HEADER } from "@scalius/shared/markets";
import { afterResponse, executionContextOf, type BackgroundCaller } from "./after-response";
import type { CodeFate } from "./otp";

type CodeCaller = BackgroundCaller & { env: Env; req?: { header(name: string): string | undefined } };

/** How long an answer waits to say that a code went out; the sending goes on behind it. */
const ANSWER_WITHIN_MS = 4_000;

/** No sender took the code. One answer whoever asked: it says nothing of an account or an order. */
export class CodeNotSentError extends AppError {
  constructor(lastCodeWorks: boolean) {
    super(503, "code_not_sent", "We can't send you a code right now. Check what you entered, or use another way.", lastCodeWorks ? { reason: LAST_CODE_WORKS_REASON } : undefined);
    this.name = "CodeNotSentError";
  }
}

function deliver(caller: CodeCaller, db: Database, delivery: OtpDelivery): Promise<CodeFate> {
  // The page the buyer asked from (`/bn/`), through the storefront's proxy: the code speaks its language.
  const presence = caller.req?.header(STOREFRONT_PRESENCE_HEADER)?.trim().toLowerCase();
  const sent = isMarketSubfolder(presence) ? { ...delivery, presence } : delivery;
  return import("./otp").then(({ deliverAuthOtpWithRetries }) => deliverAuthOtpWithRetries(sent, db, caller.env, executionContextOf(caller)));
}

/**
 * Sends codes somebody waits for and says what became of them: `sent` once
 * every one was taken, false while that is not known within a few seconds
 * ("on its way"). Throws `CodeNotSentError` when one surely did not go. With
 * none to send (held back by the store's ceiling, which others may pass), or
 * one sent past that ceiling, the answer is "on its way" at once for both.
 */
export async function sendAuthOtp(caller: CodeCaller, db: Database, ...deliveries: ReadonlyArray<OtpDelivery | null | undefined>): Promise<{ sent: boolean }> {
  const due = deliveries.filter((delivery): delivery is OtpDelivery => Boolean(delivery));
  const work = Promise.all(due.map((delivery) => deliver(caller, db, delivery)));
  // It goes on when the answer is given, or nobody waits for one any more.
  const kept = afterResponse(caller, "OTP delivery", () => work);
  const late = Symbol("late");
  const quiet = due.length < deliveries.length || due.some(({ ceilingFull }) => ceilingFull);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fates = quiet ? late : await Promise.race([
    work.catch(() => late),
    new Promise<typeof late>((resolve) => { timer = setTimeout(() => resolve(late), ANSWER_WITHIN_MS); }),
  ]);
  clearTimeout(timer);
  if (fates === late) {
    await kept;
    return { sent: false };
  }
  if ((fates as CodeFate[]).includes("refused")) throw new CodeNotSentError(due.every(({ replaces }) => replaces));
  return { sent: (fates as CodeFate[]).every((fate) => fate === "sent") };
}

/** Sends one that nobody waits for (a notice, a code whose answer says nothing of it), after the response. Never throws. */
export const sendAuthOtpLater = (caller: CodeCaller, db: Database, delivery: OtpDelivery): Promise<void> =>
  afterResponse(caller, "OTP delivery", () => deliver(caller, db, delivery));

/** What the buyer reads: that it was sent, only when it was. */
export const codeMessage = ({ sent }: { sent: boolean }, message: string): string => (sent ? message : "Your code is on its way.");
