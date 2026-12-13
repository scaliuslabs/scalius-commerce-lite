// The reads a storefront checkout commit needs before it writes.
import { safeBatch, type Database } from "@scalius/database/client";
import type { BatchItem } from "drizzle-orm/batch";
import { selectReservationVariantStates, type ReservationVariantState } from "../inventory";
import {
  type ContactCustomerCandidate,
  type OrderContact,
  hashCustomerSessionToken,
  selectContactCustomerCandidates,
  selectSessionCustomer,
} from "../customers";
import {
    resolveCheckoutAttemptRow,
    selectCheckoutAttemptByKey,
    type CheckoutAttemptIdentity,
    type CheckoutAttemptRow,
    type CheckoutAttemptReplayResult,
} from "./attempts";
import {
  type ActiveFunctionRegistrationRow,
  type RegisteredPlugin,
  resolveActiveFunctionRegistrations,
  selectActiveCheckoutRegistrations,
} from "../plugins";
import { BUILT_IN_PAYMENT_PROVIDERS, type PaymentProviders, resolveAppPaymentUsability } from "../payments";
import { checkoutLineInputs, checkoutPurchaseOptions, NO_CHECKOUT_APP_FUNCTIONS, type CheckoutAppFunctions } from "./app-functions";
import type { AppLinePricer } from "./app-line-prices";
import { issuesOnBuyerLines, presentTransformedCart, type CartTransformer, type TransformedCart } from "./cart-transform";
import { cartVariantIdsSql, type StorefrontCartItemIssue, type StorefrontCartValidationItem } from "./cart-validation";
import { ValidationError } from "@scalius/core/errors";
import {
    createStorefrontCheckoutAuthorityReadPlan,
    assertStorefrontCheckoutFenceUnchanged,
    type StorefrontCheckoutAuthorityInput,
    type StorefrontCheckoutAuthoritySnapshot,
} from "./authority";

export type SQLiteBatchItem = BatchItem<"sqlite">;

/**
 * Rows the commit would otherwise read one by one, fetched in the checkout's
 * single read batch. Everything stays re-guarded inside the commit batch.
 */
export interface StorefrontOrderCommitReads {
    contact: OrderContact;
    contactCustomers: ContactCustomerCandidate[];
    variantStates: ReservationVariantState[];
}

type SettledAuthority =
    | { ok: true; snapshot: StorefrontCheckoutAuthoritySnapshot }
    | { ok: false; error: unknown };

function tagCheckoutError(error: unknown, code: string): unknown {
    if (error instanceof Error && !("code" in error)) {
        Object.defineProperty(error, "code", { configurable: true, enumerable: false, value: code });
    }
    return error;
}

/**
 * One read round trip for a storefront checkout: the idempotency row, the
 * checkout authority snapshot, the rows the commit needs and the apps'
 * checkout function and payment provider registrations (none: checkout does
 * no app work). The attempt is decided first so a committed request replays
 * even if authority changed. `paymentProviders` turns the active payment
 * provider registrations into the request's gateways (the API builds them;
 * without it only built-in gateways are offered). `apps` builds the
 * request's checkout functions from every checkout registration (payment
 * providers included, as the quote does), and
 * `linePricer` the `cart.line_prices` pricer from them, before the cart
 * is priced.
 */
export async function loadStorefrontCheckoutReads<TResponse>(
    db: Database,
    identity: CheckoutAttemptIdentity,
    authorityInput: CheckoutReadsAuthorityInput,
    credentialEncryptionKey?: string,
    options: CheckoutReadsOptions & {
        /** The `customerId` is the signed-in buyer's (`session`), read once the batch has answered. */
        linePricer?: (apps: CheckoutAppFunctions, customerId: PromiseLike<string | null>) => AppLinePricer | undefined;
        /** `cart.transform`: rewritten lines are read again (one more round trip, only while such an app is active). */
        transformer?: (apps: CheckoutAppFunctions, customerId: PromiseLike<string | null>) => CartTransformer | undefined;
    } = {},
): Promise<StorefrontCheckoutReads<TResponse>> {
    let linePricer: AppLinePricer | undefined;
    let transformer: CartTransformer | undefined;
    const reads = await readCheckoutOnce<TResponse>(db, identity, authorityInput, credentialEncryptionKey, options, (apps, customerId) => {
        linePricer = options.linePricer?.(apps, customerId);
        transformer = options.transformer?.(apps, customerId);
        // With a transform the first pass is what the transform sees: catalogue
        // prices, as on the cart page (`validateStorefrontCartItems`). The
        // apps price the lines once, as the order holds them.
        return { linePricer: () => (transformer ? undefined : linePricer), beforeTransform: () => transformer !== undefined, deferSubmittedPriceCheck: () => transformer !== undefined };
    });
    // A replayed attempt resolves nothing new.
    if (!transformer || reads.existingAttempt) return reads;
    let first: StorefrontCheckoutAuthoritySnapshot;
    try {
        first = reads.authority();
    } catch {
        // The cart cannot be ordered as it is: the caller reports why.
        return reads;
    }
    const buyerItems = authorityInput.items;
    // The apps rewrite the lines from the first pass; the buyer's prices are
    // checked on the second, for the lines as the order holds them.
    const transform = await transformer(buyerItems, first.cartValidation);
    const again = await readCheckoutOnce<TResponse>(
        db,
        identity,
        { ...authorityInput, items: transform?.items ?? buyerItems, marketAuthority: first.cartValidation.marketAuthority },
        credentialEncryptionKey,
        { ...options, apps: () => reads.apps, beforePrepare: undefined },
        () => ({ linePricer: () => linePricer }),
    );
    // The frozen market belongs to the first read's fence. Never accept
    // newer policy/catalog facts while retaining an older market or FX rate.
    if (again.existingAttempt) return again;
    return {
        ...again,
        ...(transform ? { transform } : {}),
        authority() {
            let snapshot: StorefrontCheckoutAuthoritySnapshot;
            try {
                snapshot = again.authority();
            } catch (error) {
                throw transform ? remapTransformedIssues(error, transform, buyerItems) : error;
            }
            assertStorefrontCheckoutFenceUnchanged(snapshot.authorityFence, first.authorityFence);
            if (!transform) return snapshot;
            const buyerView = presentTransformedCart(snapshot.cartValidation, transform, buyerItems);
            if (!buyerView.valid) {
                throw new ValidationError("Some items in your cart need attention.", { itemIssues: buyerView.issues });
            }
            return snapshot;
        },
    };
}

type CheckoutReadsAuthorityInput = StorefrontCheckoutAuthorityInput & { customerPhone: string | null; customerEmail?: string | null };

/**
 * The buyer's session: a browser's cookie (hashed here), or the hash a buyer
 * agent's context holds; read in the checkout's batch.
 */
export type CheckoutSessionInput =
    | { token: string; hashKey: string | undefined }
    | { tokenHash: string };

interface CheckoutReadsOptions {
    /** Runs once after idempotent replay, before app pricing, transforms or provider preparation. */
    beforePrepare?: () => Promise<void>;
    paymentProviders?: (registrations: readonly RegisteredPlugin[]) => PaymentProviders;
    apps?: (registrations: RegisteredPlugin[]) => CheckoutAppFunctions;
    /**
     * The request's session (null: none sent). It replaces
     * `authorityInput.customerId`: segment prices, the apps and an
     * account-owned attempt read the signed-in buyer from this batch.
     */
    session?: CheckoutSessionInput | null;
}

export interface StorefrontCheckoutReads<TResponse> {
    existingAttempt: CheckoutAttemptReplayResult<TResponse> | null;
    commitReads: StorefrontOrderCommitReads;
    authority(): StorefrontCheckoutAuthoritySnapshot;
    /**
     * The customer the request's session signs in; null without a session or
     * when it no longer signs anyone in. Throws when the session could not be
     * read (no session key). `taxExemption`: the account is tax-exempt
     * (null: it pays tax).
     */
    session(): { customerId: string; taxExemption: { exemptionId: string | null } | null } | null;
    /** Active checkout function registrations, every point. */
    functionRegistrations: RegisteredPlugin[];
    /** The request's gateways: built-in and the active app providers. */
    paymentProviders: PaymentProviders;
    /** The request's checkout functions (`options.apps`), or none. */
    apps: CheckoutAppFunctions;
    /** Set when `cart.transform` rewrote the lines: the order holds `transform.items`. */
    transform?: TransformedCart;
}

/** Item issues of the rewritten lines, on the buyer's lines. */
function remapTransformedIssues(error: unknown, transform: TransformedCart, buyerItems: readonly StorefrontCartValidationItem[]): unknown {
    if (!(error instanceof ValidationError)) return error;
    const details = error.details as { itemIssues?: StorefrontCartItemIssue[] } | undefined;
    if (!details || !Array.isArray(details.itemIssues)) return error;
    return new ValidationError(error.message, {
        ...details,
        itemIssues: issuesOnBuyerLines(details.itemIssues, transform, buyerItems),
    });
}

async function readCheckoutOnce<TResponse>(
    db: Database,
    identity: CheckoutAttemptIdentity,
    authorityInput: CheckoutReadsAuthorityInput,
    credentialEncryptionKey: string | undefined,
    options: CheckoutReadsOptions,
    bind: (apps: CheckoutAppFunctions, customerId: PromiseLike<string | null>) => Pick<StorefrontCheckoutAuthorityInput, "linePricer" | "beforeTransform" | "deferSubmittedPriceCheck">,
): Promise<StorefrontCheckoutReads<TResponse>> {
    const session = !options.session
        ? null
        : "tokenHash" in options.session
            ? { tokenHash: options.session.tokenHash }
            : await hashCustomerSessionToken(options.session.token, options.session.hashKey)
                .then((tokenHash) => ({ tokenHash }), (error: unknown) => ({ error }));
    let signedInCustomerId: string | null = null;
    let signedInTaxExemption: { exemptionId: string | null } | null = null;
    // The signed-in buyer, from this batch's session row: everything that
    // needs it awaits it only once the batch has answered.
    const customerId: PromiseLike<string | null> = options.session !== undefined
        ? { then: (onFulfilled, onRejected) => Promise.resolve(signedInCustomerId).then(onFulfilled, onRejected) }
        : { then: (onFulfilled, onRejected) => Promise.resolve(authorityInput.customerId ?? null).then(onFulfilled, onRejected) };
    let bound: Pick<StorefrontCheckoutAuthorityInput, "linePricer" | "beforeTransform" | "deferSubmittedPriceCheck" | "purchaseOptions" | "lineInputs"> = {};
    const plan = createStorefrontCheckoutAuthorityReadPlan(db, {
        ...authorityInput,
        customerId,
        linePricer: () => bound.linePricer?.(),
        purchaseOptions: () => bound.purchaseOptions?.(),
        lineInputs: () => bound.lineInputs?.(),
        deferSubmittedPriceCheck: () => bound.deferSubmittedPriceCheck?.() ?? false,
        beforeTransform: () => bound.beforeTransform?.() ?? false,
    });
    const contact: OrderContact = { phone: authorityInput.customerPhone, email: authorityInput.customerEmail ?? null };
    const variantIds = [...new Set(authorityInput.items
        .map((item) => item.variantId)
        .filter((variantId): variantId is string => typeof variantId === "string" && variantId.length > 0))];
    const statements = [
        ...plan.statements,
        selectCheckoutAttemptByKey(db, identity.requestKey),
        selectContactCustomerCandidates(db, contact),
        // What the order reserves: the cart's SKUs and its kits' items (a kit has no stock of its own).
        selectReservationVariantStates(db, cartVariantIdsSql(variantIds)),
        selectActiveCheckoutRegistrations(db),
        ...(session && "tokenHash" in session ? [selectSessionCustomer(db, session.tokenHash)] : []),
    ];
    let results: unknown[];
    try {
        results = await safeBatch(db, statements as SQLiteBatchItem[]) as unknown[];
    } catch (error) {
        throw tagCheckoutError(error, "CHECKOUT_AUTHORITY_BATCH");
    }
    const [attemptRows, customerRows, variantRows, registrationRows, sessionRows] = results.slice(plan.statements.length) as [
        CheckoutAttemptRow[],
        ContactCustomerCandidate[],
        ReservationVariantState[],
        ActiveFunctionRegistrationRow[] | undefined,
        Array<{ customerId: string; taxExempt: boolean | number; taxExemptionId: string | null }> | undefined,
    ];
    signedInCustomerId = sessionRows?.[0]?.customerId ?? null;
    signedInTaxExemption = sessionRows?.[0]?.taxExempt ? { exemptionId: sessionRows[0].taxExemptionId ?? null } : null;
    const existingAttempt = resolveCheckoutAttemptRow<TResponse>(
        attemptRows[0], identity,
        attemptRows[0]?.linkedOrderAccountOwnerCustomerId ? await customerId : undefined,
    );
    // A replay bypasses preparation and its coarse abuse budget. For a new
    // attempt, the budget is checked before any app or gateway work begins.
    if (!existingAttempt) await options.beforePrepare?.();
    const registrations = resolveActiveFunctionRegistrations(registrationRows ?? []);
    const paymentRegistrations = registrations.filter((registration) => registration.kind === "provider");
    const paymentProviders = paymentRegistrations.length > 0 && options.paymentProviders
        ? options.paymentProviders(paymentRegistrations)
        : BUILT_IN_PAYMENT_PROVIDERS;
    const functionRegistrations = registrations.filter((registration) => registration.kind !== "provider");
    // Every checkout registration, as the quote reads them: an app that only
    // provides payment still declares purchase options and line inputs (it
    // runs no function; the builder keeps only the points it was approved for).
    const apps = options.apps?.(registrations) ?? NO_CHECKOUT_APP_FUNCTIONS;
    // A line's purchase option is checked against the apps this batch found.
    bound = { ...bind(apps, customerId), purchaseOptions: () => checkoutPurchaseOptions(apps), lineInputs: () => checkoutLineInputs(apps) };
    const settled: SettledAuthority = existingAttempt
        ? { ok: false, error: new Error("Replayed checkout does not resolve authority.") }
        : await plan.resolve(
            results.slice(0, plan.statements.length),
            credentialEncryptionKey,
            await resolveAppPaymentUsability(db, paymentProviders.gateways, credentialEncryptionKey),
        )
            .then((snapshot): SettledAuthority => ({ ok: true, snapshot }))
            .catch((error: unknown): SettledAuthority => ({
                ok: false,
                error: tagCheckoutError(error, "CHECKOUT_AUTHORITY_RESOLVE"),
            }));
    return {
        existingAttempt,
        commitReads: {
            contact,
            contactCustomers: customerRows,
            variantStates: variantRows,
        },
        authority() {
            if (!settled.ok) throw settled.error;
            return settled.snapshot;
        },
        session() {
            if (session && "error" in session) throw session.error;
            return signedInCustomerId ? { customerId: signedInCustomerId, taxExemption: signedInTaxExemption } : null;
        },
        functionRegistrations,
        paymentProviders,
        apps,
    };
}
