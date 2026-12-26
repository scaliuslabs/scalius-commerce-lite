import { isEmailAddress } from "@scalius/shared/text-scan";
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { requireStoreOwner } from "../request-actor";
import { getCredentialEncryptionKey, requireEncryptionKey } from "../../../utils/encryption-key";
import {
    BUILT_IN_EMAIL_PROVIDER_IDS,
    getEmailProviderReadiness,
    getEmailRuntimeSettings,
} from "@scalius/core/integrations/email";
import {
    normalizeFirebaseServiceAccountJson,
    readFirebaseSettings,
} from "@scalius/core/integrations/firebase/settings";
import {
    firstWhatsAppPlaceholderConfigError,
    getWhatsAppCloudApiSettings,
} from "@scalius/core/integrations/whatsapp";
import { acceptedOrKeptOff, checkResendKey, checkWhatsAppSender, keptOffMessage, requireAccepted } from "@scalius/core/integrations/service-check";
import { getActivePaymentMethods } from "@scalius/core/modules/payments";
import { serviceNotOnSchema } from "../../../schemas/service-not-on";
import { requireChosenServiceAnswers } from "../../../plugins/provider-adoption";
import { requestProviderRuntime } from "../../../plugins/providers/runtime";
import { requestPaymentProviders } from "../../../plugins/providers/payment";
import { assertAppProviderInstalled, requestAppProviders } from "../../../plugins/providers/app-providers";
import { assertMessagingProviderCarries } from "../../../plugins/providers/channels";
import { resolveAppProvider } from "@scalius/core/integrations/provider-port";
import { messagingTemplateSchema } from "@scalius/shared/plugins/providers";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import {
    CUSTOMER_AUTH_OTP_CHANNELS,
    EMAIL_COLLECTION_MODES,
    WHATSAPP_COLLECTION_MODES,
    customerIdentityProblem,
    type CustomerAuthOtpChannel,
    type CustomerIdentitySettings,
} from "@scalius/shared/customer-auth-policy";
import {
    getCurrencySettings,
    customerAuthDocument,
    emailDocument,
    firebaseDocument,
    securityDocument,
    whatsappDocument,
    type EmailSettings,
    type FirebaseSettings,
    type WhatsAppSettings,
} from "@scalius/core/modules/settings";
import { CHECKOUT_READINESS_CUSTOMER_SIGN_IN_ISSUE, checkoutReadinessAppIssue, checkoutReadinessOldRateIssue, checkoutReadinessUndeliveredIssues } from "@scalius/shared/checkout-readiness";
import { listRefusingFunctions } from "@scalius/core/modules/plugins";
import { listOldAppRates } from "@scalius/core/modules/markets";
import { nameOldRates } from "../../../plugins/providers/fx";
import { getCustomerSignInReadiness, isCustomerAuthChannelReady } from "@scalius/core/modules/customers";
import { getCheckoutReadiness, listUndeliveredCountries } from "@scalius/core/modules/checkout";
import {
    SettingsRevisionConflictError,
    selectSettingsDocuments,
    writeSettingsDocuments,
    type SettingsDocumentWriteRequest,
    settingsMirror,
} from "@scalius/core/settings-store";
import { getCheckoutFlowSettingsDocument, saveCheckoutFlowSettingsDocument } from "@scalius/core/modules/checkout";

import { buildClearNotificationProviderBlocksStatements } from "@scalius/core/modules/notifications";
import {
    normalizeMerchantCspSource,
    normalizePlatformOrigin,
    cspSourcesAllowOrigin,
    parseMerchantCspSources,
    serializeMerchantCspSources,
    type CspSourceProblem,
} from "@scalius/shared/security-csp";
import { categoryImageOrigins, CATEGORY_IMAGE_ORIGINS_MAX } from "@scalius/core/modules/categories";

import { ok } from "../../../utils/api-response";
import { ValidationError } from "../../../utils/api-error";
import {
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../../schemas/responses";
import { readinessSchema } from "../../../schemas/readiness";
import { isReady, mergeReadiness, readiness, type Readiness } from "@scalius/shared/readiness";
import { majorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

/** A save that changes a document must say which revision of it the editor loaded. */
function requireExpectedRevision(value: number | undefined, field: string): number {
    if (value === undefined) {
        throw new ValidationError(`expectedRevision.${field} is required to change these settings.`);
    }
    return value;
}
const MASKED = "••••••••••••";
const MERCHANT_CSP_INPUT_MAX_LENGTH = 65_536;
const MERCHANT_CSP_ORIGIN_MAX_LENGTH = 512;
const MERCHANT_CSP_SOURCE_MAX_COUNT = 100;
const MERCHANT_CSP_OUTPUT_MAX_LENGTH =
    MERCHANT_CSP_SOURCE_MAX_COUNT * MERCHANT_CSP_ORIGIN_MAX_LENGTH +
    (MERCHANT_CSP_SOURCE_MAX_COUNT - 1);
const INHERITED_SECURITY_ORIGIN_MAX_LENGTH = 2_048;
const PROVIDER_STATUS_ERROR_MAX_LENGTH = 1_000;
const WHATSAPP_ACCESS_TOKEN_MAX_LENGTH = 2_048;
const WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH = 128;
const WHATSAPP_TEMPLATE_NAME_MAX_LENGTH = 128;
const WHATSAPP_PROVIDER_MAX_LENGTH = 160;
const EMAIL_API_KEY_MAX_LENGTH = 512;
const EMAIL_SENDER_MAX_LENGTH = 320;

function normalizeStoredMerchantCspSources(
    value: string,
    env?: Record<string, unknown>,
): string {
    const inherited = new Set([
        "STOREFRONT_URL",
        "PUBLIC_API_BASE_URL",
        "BETTER_AUTH_URL",
        "CDN_DOMAIN_URL",
        "R2_PUBLIC_URL",
    ].map((key) => normalizePlatformOrigin(env?.[key])).filter(
        (source): source is string => Boolean(source),
    ));
    return serializeMerchantCspSources(
        parseMerchantCspSources(value)
            .filter(
                (source) =>
                    !inherited.has(source) &&
                    source.length <= MERCHANT_CSP_ORIGIN_MAX_LENGTH,
            )
            .slice(0, MERCHANT_CSP_SOURCE_MAX_COUNT),
    );
}

const CSP_PROBLEM_MESSAGES: Record<CspSourceProblem, string> = {
    https: "Use https.",
    path: "Enter just the site address, without a path.",
    invalid: "Enter a full address like https://chat.example.com.",
};

/** A save refuses (never drops) an entry it can't trust, naming the entry and the fix. */
function assertMerchantCspSourcesValid(value: string): void {
    const entries = value.split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);
    const problems = entries.flatMap((entry) => {
        const { value: source, error } = normalizeMerchantCspSource(entry);
        if (error) return [`${entry}: ${CSP_PROBLEM_MESSAGES[error]}`];
        return source && source.length > MERCHANT_CSP_ORIGIN_MAX_LENGTH
            ? [`${entry}: ${CSP_PROBLEM_MESSAGES.invalid}`]
            : [];
    });
    if (new Set(entries).size > MERCHANT_CSP_SOURCE_MAX_COUNT) {
        problems.push(`Add up to ${MERCHANT_CSP_SOURCE_MAX_COUNT} trusted websites.`);
    }
    if (problems.length > 0) {
        throw new ValidationError(problems.join(" "), {
            issues: problems.map((message) => ({ path: ["cspAllowedDomains"], message })),
        });
    }
}

const inheritedSecuritySourceKindSchema = z.enum([
    "storefront",
    "api",
    "dashboard",
    "media",
]);

const inheritedSecuritySourceSchema = z.object({
    key: z.string(),
    label: z.string(),
    kind: inheritedSecuritySourceKindSchema,
    source: z.string().max(INHERITED_SECURITY_ORIGIN_MAX_LENGTH).nullable(),
    consequence: z.string(),
});

function inheritedSecuritySource(
    key: string,
    label: string,
    kind: z.infer<typeof inheritedSecuritySourceKindSchema>,
    raw: unknown,
    consequence: string,
) {
    const normalizedSource = normalizePlatformOrigin(raw);
    return {
        key,
        label,
        kind,
        source:
            normalizedSource &&
            normalizedSource.length <= INHERITED_SECURITY_ORIGIN_MAX_LENGTH
                ? normalizedSource
                : null,
        consequence,
    };
}

/**
 * Origins the storefront security policy trusts automatically. They are read
 * from the composed runtime env, which the Worker fills from the Platform
 * settings (Settings > Store details > Web addresses) at request time; they are not
 * Wrangler vars and cannot be edited on the Security page.
 */
function getInheritedSecuritySources(
    env: Record<string, unknown>,
): Array<z.infer<typeof inheritedSecuritySourceSchema>> {
    return [
        inheritedSecuritySource(
            "storefront",
            "Storefront",
            "storefront",
            env.STOREFRONT_URL,
            "Add the Storefront URL in Settings → Platform.",
        ),
        inheritedSecuritySource(
            "api",
            "Commerce API",
            "api",
            env.PUBLIC_API_BASE_URL,
            "Add the API URL in Settings → Platform.",
        ),
        inheritedSecuritySource(
            "dashboard",
            "Admin dashboard",
            "dashboard",
            env.BETTER_AUTH_URL,
            "Add the Dashboard URL in Settings → Platform.",
        ),
        inheritedSecuritySource(
            "cdn",
            "Canonical media CDN",
            "media",
            env.CDN_DOMAIN_URL,
            "Add the Media URL in Settings → Platform.",
        ),
        inheritedSecuritySource(
            "r2",
            "Public media storage",
            "media",
            env.R2_PUBLIC_URL,
            "Add the Media URL in Settings → Platform.",
        ),
    ];
}

/**
 * Settings → Customer accounts. Phone is required unless the merchant opts in
 * (`phoneOptionalForDigital`) and the order is only digital or service lines
 * (`orderContactNeeds` in @scalius/shared/customer-auth-policy).
 */
const customerIdentitySchema = z.object({
    email: z.enum(EMAIL_COLLECTION_MODES),
    whatsapp: z.enum(WHATSAPP_COLLECTION_MODES),
    channels: z.array(z.enum(CUSTOMER_AUTH_OTP_CHANNELS)).min(1).max(3),
    phoneOptionalForDigital: z.boolean().openapi({
        description: "Phone is optional for orders made only of digital or service lines, paid in full online, outside Bangladesh. Email is then required. Off by default.",
    }),
}).strict();

const CHANNEL_NOT_READY: Record<CustomerAuthOtpChannel, string> = {
    email: "Email codes can't be turned on until transactional email is set up.",
    sms: "SMS codes can't be turned on until an SMS provider is set up.",
    whatsapp: "WhatsApp codes can't be turned on until a WhatsApp provider is connected.",
};

/**
 * A provider message is merchant copy from a third party; bound it so one
 * pathological string cannot push the response past the operation ceiling.
 */
function boundedReadiness(value: Readiness): Readiness {
    return {
        status: value.status,
        issues: value.issues.map((issue) => ({
            ...issue,
            message: issue.message.slice(0, PROVIDER_STATUS_ERROR_MAX_LENGTH),
            ...(issue.fix ? { fix: issue.fix.slice(0, PROVIDER_STATUS_ERROR_MAX_LENGTH) } : {}),
        })),
    };
}

const checkoutReadinessResponseSchema = readinessSchema.extend({
    hasActiveShippingMethod: z.boolean(),
    hasActiveDeliveryHierarchy: z.boolean(),
    customerSignInRequired: z.boolean(),
    hasUsableCustomerSignIn: z.boolean(),
    undeliveredCountries: z.array(z.object({
        countryCode: z.string().length(2),
        marketId: z.string(),
        market: z.string(),
        live: z.boolean().openapi({ description: "The market is active: buyers there cannot order what is delivered." }),
    })).openapi({ description: "Countries the markets sell to that no delivery charge serves; a draft market's too, to set before it goes live." }),
});

// ─────────────────────────────────────────
// AUTH
// ─────────────────────────────────────────

const getCheckoutReadinessRoute = createRoute({
    method: "get",
    path: "/checkout-readiness",
    operationId: "dashboard.checkout.readiness_get",
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
    when: "Use when asked whether checkout can take orders and what blocks it (payments, delivery, currency, store URL).",
    tags: ["Admin - Settings"],
    summary: "Get checkout readiness",
    description: "Inspect delivery setup and customer sign-in diagnostics, and any active app keeping checkout from taking orders (`app_function_failing`: a function approved as blocking is failing; `app_refusing_checkout`: a cart rule refused every recent checkout; `market_rate_old`: an app has given a market no new exchange rate for half a day or more, and after a day buyers there cannot order; `market_country_undelivered`: an active market sells to a country no delivery charge serves). Delivery diagnostics do not indicate global checkout availability; each cart validates its applicable delivery requirements.",
    responses: { 200: jsonResponse("Checkout readiness", successEnvelope(checkoutReadinessResponseSchema)) }
});

app.openapi(getCheckoutReadinessRoute, async (c) => {
    const db = c.get("db");
    const [setup, refusing, oldRates, undeliveredCountries] = await Promise.all([
        getCheckoutReadiness(db, {
            encryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
            runtimeEnv: c.env as Record<string, unknown>,
            appProviders: requestAppProviders(c),
            inspectOptionalCustomerSignIn: true,
        }),
        listRefusingFunctions(db),
        listOldAppRates(db).then((rates) => nameOldRates(db, rates)),
        listUndeliveredCountries(db),
    ]);
    // An app keeping checkout from taking orders (a blocking function failing, or a rule refusing every checkout).
    const apps = readiness.from(refusing.map((entry) => checkoutReadinessAppIssue({
        name: entry.name,
        point: entry.point,
        since: new Date(entry.since * 1000).toISOString(),
        reason: entry.reason,
        failing: entry.failing,
        failure: entry.failure,
    })));
    const markets = readiness.from([...oldRates.map(checkoutReadinessOldRateIssue), ...checkoutReadinessUndeliveredIssues(undeliveredCountries)]);
    return ok(c, { ...setup, ...mergeReadiness(setup, apps, markets), undeliveredCountries });
});

const checkoutFlowSettingsSchema = z.object({
    guestCheckoutEnabled: z.boolean(),
    checkoutMode: z.enum(["guest_cod_only", "gateways_only", "all"]),
    partialPaymentEnabled: z.boolean(),
    partialPaymentAmount: majorMoney(z.number()),
    /** When digital and gift-card lines are delivered (Settings → Checkout → Downloads and gift cards). */
    autoFulfilMode: z.enum(["after_payment", "after_confirmation"]),
    /**
     * Every order asks for a full billing address (Shopify's "Require full
     * billing address"). Off: shipped orders bill at the shipping address and
     * orders with nothing to ship ask only the country, plus the region and
     * postal code the country requires.
     */
    requireFullBillingAddress: z.boolean(),
    /** The buyer ticks "I agree to the terms" before any order is placed; the order records it. */
    requireTermsAcceptance: z.boolean(),
    revision: z.number().int().nonnegative(),
});

const getCheckoutFlowRoute = createRoute({
    method: "get",
    path: "/checkout-flow",
    operationId: "dashboard.checkout.flow_get",
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
    when: "Use when reading checkout flow settings: guest checkout, required fields, steps and order notes.",
    tags: ["Admin - Settings"],
    summary: "Get versioned checkout flow settings",
    responses: { 200: jsonResponse("Checkout flow settings", successEnvelope(checkoutFlowSettingsSchema)) },
});

app.openapi(getCheckoutFlowRoute, async (c) => {
    return ok(c, await getCheckoutFlowSettingsDocument(c.get("db")));
});

const saveCheckoutFlowSchema = checkoutFlowSettingsSchema
    .omit({ revision: true, autoFulfilMode: true, requireFullBillingAddress: true, requireTermsAcceptance: true })
    .extend({
        autoFulfilMode: checkoutFlowSettingsSchema.shape.autoFulfilMode.optional(),
        /** Omitted: keep the saved choice. */
        requireFullBillingAddress: checkoutFlowSettingsSchema.shape.requireFullBillingAddress.optional(),
        /** Omitted: keep the saved choice. */
        requireTermsAcceptance: checkoutFlowSettingsSchema.shape.requireTermsAcceptance.optional(),
        expectedRevision: z.number().int().nonnegative(),
    })
    .strict();

const saveCheckoutFlowRoute = createRoute({
    method: "put",
    path: "/checkout-flow",
    operationId: "dashboard.checkout.flow_update",
    permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
    agent: { impact: "money", revision: "required" },
    when: "Use when changing how checkout works: whether customers must sign in before ordering, required fields, phone/email rules, order notes.",
    tags: ["Admin - Settings"],
    summary: "Save versioned checkout flow settings",
    request: { body: jsonBody(saveCheckoutFlowSchema) },
    responses: { 200: jsonResponse("Checkout flow settings saved", successEnvelope(checkoutFlowSettingsSchema)) },
    errors: [409],
});

app.openapi(saveCheckoutFlowRoute, async (c) => {
    const db = c.get("db");
    const body = c.req.valid("json");
    const current = await getCheckoutFlowSettingsDocument(db);
    if (current.revision !== body.expectedRevision) {
        throw new SettingsRevisionConflictError("checkout", body.expectedRevision, current.revision);
    }
    const credentialEncryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
    if (!body.guestCheckoutEnabled) {
        const signInReadiness = await getCustomerSignInReadiness(db, {
            encryptionKey: credentialEncryptionKey,
            runtimeEnv: c.env as Record<string, unknown>,
            appProviders: requestAppProviders(c),
            customerSignInRequiredOverride: true,
        });
        if (!signInReadiness.hasUsableCustomerSignIn) {
            throw new ValidationError(CHECKOUT_READINESS_CUSTOMER_SIGN_IN_ISSUE.message);
        }
    }
    const paymentProviders = await requestPaymentProviders(c);
    const [activePaymentMethods, currencySettings] = await Promise.all([
        getActivePaymentMethods(db, credentialEncryptionKey, paymentProviders),
        getCurrencySettings(db),
    ]);
    const saved = await saveCheckoutFlowSettingsDocument(db, {
        ...body,
        availablePaymentMethods: paymentProviders.filterForCurrency(
            activePaymentMethods.enabledMethods,
            currencySettings.currencyCode,
        ),
        paymentProviders,
    });

    return ok(c, saved);
});

const revisionSchema = z.number().int().nonnegative();
/** One revision per document /auth edits; a save sends back the ones it touches. */
const authRevisionsSchema = z.object({ customerAuth: revisionSchema, whatsapp: revisionSchema });
const savedRevisionResponse = successEnvelope(z.object({ message: z.string(), revision: revisionSchema }));

const authSettingsResponseSchema = z.object({
    revision: authRevisionsSchema,
    customerIdentity: customerIdentitySchema,
    whatsappAccessToken: z.string().max(MASKED.length),
    whatsappPhoneNumberId: z.string().max(WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH),
    whatsappTemplateName: z.string().max(WHATSAPP_TEMPLATE_NAME_MAX_LENGTH),
    whatsappTemplateLanguage: z.string().openapi({ description: "The language Meta approved the sign-in code template in, such as `en_US` or `bn`." }),
    whatsappProvider: z.string().max(WHATSAPP_PROVIDER_MAX_LENGTH).openapi({
        description: "Who sends WhatsApp messages: an empty string for the built-in Meta WhatsApp Cloud API, or an installed app's messaging provider that carries WhatsApp (`<plugin id>:<provider id>`).",
    }),
});

const getAuthRoute = createRoute({
    method: "get",
    path: "/auth",
    operationId: "dashboard.settings.customer_auth_get",
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
    agent: { risk: "security", limits: { request: 16_384, response: 8192 } },
    when: "Use when reading customer account and sign-in settings (OTP, accounts on or off).",
    tags: ["Admin - Settings"],
    summary: "Get customer authentication settings",
    responses: { 200: jsonResponse("Auth settings", successEnvelope(authSettingsResponseSchema)) }
});

app.openapi(getAuthRoute, async (c) => {
    const db = c.get("db");
    const credentialEncryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
    const [auth, whatsapp, whatsappDocumentRead] = await Promise.all([
        customerAuthDocument.readDetailed(db),
        getWhatsAppCloudApiSettings(db, credentialEncryptionKey),
        whatsappDocument.readDetailed(db, { encryptionKey: credentialEncryptionKey }),
    ]);

    return ok(c, {
        revision: { customerAuth: auth.revision, whatsapp: whatsappDocumentRead.revision },
        customerIdentity: auth.value,
        whatsappAccessToken: whatsapp.accessTokenConfigured ? MASKED : "",
        whatsappPhoneNumberId: (whatsapp.phoneNumberId || "").slice(0, WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH),
        whatsappTemplateName: (whatsapp.authTemplateName || "").slice(0, WHATSAPP_TEMPLATE_NAME_MAX_LENGTH),
        whatsappTemplateLanguage: whatsapp.authTemplateLanguage,
        whatsappProvider: (whatsapp.provider || "").slice(0, WHATSAPP_PROVIDER_MAX_LENGTH),
    });
});

const saveAuthSchema = z.object({
    expectedRevision: authRevisionsSchema.partial(),
    customerIdentity: customerIdentitySchema.optional(),
    whatsappAccessToken: z.string().max(WHATSAPP_ACCESS_TOKEN_MAX_LENGTH).optional(),
    whatsappPhoneNumberId: z
        .string()
        .max(WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH)
        .nullable()
        .optional(),
    whatsappTemplateName: z
        .string()
        .max(WHATSAPP_TEMPLATE_NAME_MAX_LENGTH)
        .nullable()
        .optional(),
    whatsappTemplateLanguage: messagingTemplateSchema.shape.language.optional(),
    /** "" sends through the built-in Meta Cloud API; else an installed app's messaging provider that carries WhatsApp. */
    whatsappProvider: z
        .string()
        .max(WHATSAPP_PROVIDER_MAX_LENGTH)
        .refine((value) => value === "" || isQualifiedProviderId(value), "Name an app provider as <plugin id>:<provider id>.")
        .optional(),
}).strict();

const saveAuthRoute = createRoute({
    method: "post",
    path: "/auth",
    operationId: "dashboard.settings.customer_auth_update",
    permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
    agent: { revision: "required", risk: "security", limits: { request: 16_384, response: 8192 } },
    when: "Use when turning customer accounts or sign-in methods on or off.",
    tags: ["Admin - Settings"],
    summary: "Save customer authentication settings",
    request: { body: jsonBody(saveAuthSchema) },
    responses: { 200: jsonResponse("Auth settings saved", successEnvelope(z.object({ message: z.string(), revision: authRevisionsSchema }))) },
    errors: [409, 503],
});

app.openapi(saveAuthRoute, async (c) => {
    const db = c.get("db");
    const body = c.req.valid("json");
    const credentialEncryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
    const existingAuth = await customerAuthDocument.read(db);
    const env = c.env as Record<string, unknown>;

    const incomingWhatsAppAccessToken =
        typeof body.whatsappAccessToken === "string" && body.whatsappAccessToken !== MASKED
            ? body.whatsappAccessToken.trim()
            : undefined;
    const whatsappPlaceholderError = firstWhatsAppPlaceholderConfigError([
        ["WhatsApp access token", incomingWhatsAppAccessToken],
        ["WhatsApp phone number ID", typeof body.whatsappPhoneNumberId === "string" ? body.whatsappPhoneNumberId : undefined],
        ["WhatsApp template name", typeof body.whatsappTemplateName === "string" ? body.whatsappTemplateName : undefined],
    ]);
    if (whatsappPlaceholderError) {
        throw new ValidationError(whatsappPlaceholderError);
    }

    // A null clears the field; the store falls back to the default template.
    const whatsappPatch: Partial<WhatsAppSettings> = {
        accessToken: incomingWhatsAppAccessToken,
        phoneNumberId: body.whatsappPhoneNumberId === undefined ? undefined : body.whatsappPhoneNumberId ?? "",
        authTemplateName: body.whatsappTemplateName === undefined ? undefined : body.whatsappTemplateName ?? "",
        authTemplateLanguage: body.whatsappTemplateLanguage,
        provider: body.whatsappProvider,
    };
    const whatsappProviderTouched = Object.values(whatsappPatch).some((value) => value !== undefined);
    // An app sender must be installed and carry WhatsApp.
    if (body.whatsappProvider) await assertMessagingProviderCarries(db, body.whatsappProvider, "whatsapp");

    const requestedIdentity: CustomerIdentitySettings | undefined = body.customerIdentity
        ? { ...body.customerIdentity, channels: [...new Set(body.customerIdentity.channels)] }
        : undefined;
    const problem = requestedIdentity ? customerIdentityProblem(requestedIdentity) : null;
    if (problem) throw new ValidationError(problem);

    // Fail closed: every chosen channel must be able to send. A WhatsApp
    // channel is judged against the credentials this same save leaves behind.
    const effectiveIdentity = requestedIdentity ?? existingAuth;
    for (const channel of requestedIdentity?.channels ?? []) {
        if (channel === "whatsapp") continue;
        if (!(await isCustomerAuthChannelReady(db, channel, { encryptionKey: credentialEncryptionKey, runtimeEnv: env, appProviders: requestAppProviders(c) }))) {
            throw new ValidationError(CHANNEL_NOT_READY[channel]);
        }
    }
    if (effectiveIdentity.channels.includes("whatsapp") && (requestedIdentity || whatsappProviderTouched)) {
        const whatsapp = await getWhatsAppCloudApiSettings(db, credentialEncryptionKey);
        const nextProvider = (body.whatsappProvider ?? whatsapp.provider ?? "").trim();
        if (nextProvider) {
            // An app sender: it must be able to run here and carry WhatsApp.
            const choice = await resolveAppProvider(requestAppProviders(c), "messaging", nextProvider);
            if (!choice.provider) throw new ValidationError(choice.issue);
            if (!choice.provider.channels?.includes("whatsapp")) throw new ValidationError(CHANNEL_NOT_READY.whatsapp);
        } else {
            const nextAccessToken = whatsappPatch.accessToken === undefined
                ? whatsapp.accessToken
                : whatsappPatch.accessToken || undefined;
            const nextPhoneNumberId = whatsappPatch.phoneNumberId === undefined
                ? whatsapp.phoneNumberId?.trim() || undefined
                : whatsappPatch.phoneNumberId.trim() || undefined;
            if (!nextAccessToken || !nextPhoneNumberId) throw new ValidationError(CHANNEL_NOT_READY.whatsapp);
        }
    }

    // Credentials and policy commit together (or not at all), each at the
    // revision the merchant loaded: a policy never points at credentials this
    // request failed to store.
    const writes: SettingsDocumentWriteRequest[] = [];
    if (whatsappProviderTouched) {
        writes.push({
            document: whatsappDocument,
            patch: whatsappPatch,
            ctx: {
                encryptionKey: whatsappPatch.accessToken
                    ? requireEncryptionKey(c.env as Record<string, unknown>)
                    : credentialEncryptionKey,
            },
            expectedRevision: requireExpectedRevision(body.expectedRevision.whatsapp, "whatsapp"),
        });
    }
    if (requestedIdentity) {
        writes.push({
            document: customerAuthDocument,
            patch: requestedIdentity,
            expectedRevision: requireExpectedRevision(body.expectedRevision.customerAuth, "customerAuth"),
        });
    }
    // A changed WhatsApp sender is tried before order messages and sign-in codes go through it.
    if (whatsappProviderTouched) {
        const saved = await getWhatsAppCloudApiSettings(db, credentialEncryptionKey);
        const next = {
            provider: (whatsappPatch.provider ?? saved.provider ?? "").trim(),
            accessToken: whatsappPatch.accessToken ?? saved.accessToken ?? "",
            phoneNumberId: (whatsappPatch.phoneNumberId ?? saved.phoneNumberId ?? "").trim(),
        };
        const providerChanges = next.provider !== (saved.provider ?? "").trim();
        if (next.provider) {
            if (providerChanges) await requireChosenServiceAnswers(db, requestProviderRuntime(c), credentialEncryptionKey, "messaging", next.provider);
        } else if (next.accessToken && next.phoneNumberId
            && (providerChanges || next.accessToken !== saved.accessToken || next.phoneNumberId !== saved.phoneNumberId?.trim())) {
            requireAccepted("WhatsApp", await checkWhatsAppSender(next));
        }
    }

    if (writes.length > 0) {
        await writeSettingsDocuments(db, writes, {
            after: whatsappProviderTouched
                ? buildClearNotificationProviderBlocksStatements(db, { channel: "whatsapp" })
                : [],
        });
    }
    const rows = await selectSettingsDocuments(db, [customerAuthDocument, whatsappDocument]);
    const revisionOf = (key: string) => rows.find((row) => row.category === key)?.revision ?? 0;

    return ok(c, {
        message: "Auth settings saved successfully",
        revision: {
            customerAuth: revisionOf(customerAuthDocument.key),
            whatsapp: revisionOf(whatsappDocument.key),
        },
    });
});

// ─────────────────────────────────────────
// SECURITY
// ─────────────────────────────────────────

const getSecurityRoute = createRoute({
    method: "get",
    path: "/security",
    tags: ["Admin - Settings"],
    summary: "Get security settings",
    operationId: "dashboard.security.policy_get",
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
    agent: { limits: { request: 16_384 }, stability: "internal" },
    when: "Use when reading store security settings.",
    responses: {
        200: jsonResponse("Security settings", successEnvelope(z.object({
            cspAllowedDomains: z.string().max(MERCHANT_CSP_OUTPUT_MAX_LENGTH),
            imageSources: z.string().max(MERCHANT_CSP_OUTPUT_MAX_LENGTH).describe("Hosts the storefront loads images from and nothing else (img-src), on every page, private and payment pages included; comma-separated."),
            revision: revisionSchema,
        }))),
    }
});

app.openapi(getSecurityRoute, async (c) => {
    const { value: stored, revision } = await securityDocument.readDetailed(
        c.get("db"),
        {},
        { skipCache: true },
    );

    return ok(c, {
        cspAllowedDomains: normalizeStoredMerchantCspSources(
            stored.cspAllowedDomains,
            c.env as Record<string, unknown>,
        ),
        imageSources: normalizeStoredMerchantCspSources(stored.imageSources, c.env as Record<string, unknown>),
        revision,
    });
});

const getSecurityRuntimeSourcesRoute = createRoute({
    method: "get",
    path: "/security/runtime-sources",
    tags: ["Admin - Settings"],
    summary: "Get inherited storefront security origins",
    operationId: "dashboard.security.runtime_sources",
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
    agent: { limits: { request: 16_384, response: 16_384 }, stability: "internal" },
    when: "Use when checking the storefront's allowed security origins.",
    responses: { 200: jsonResponse("Inherited storefront security origins", successEnvelope(z.array(inheritedSecuritySourceSchema))) },
});

app.openapi(getSecurityRuntimeSourcesRoute, async (c) => {
    return ok(
        c,
        getInheritedSecuritySources(c.env as unknown as Record<string, unknown>),
    );
});

const getSecurityImageHostsRoute = createRoute({
    method: "get",
    path: "/security/image-hosts",
    tags: ["Admin - Settings"],
    summary: "Image hosts the catalogue uses beyond the platform's",
    description: "The other https hosts the catalogue's images come from (category images: every other catalogue image is one of the store's files). A buyer's private page (cart, checkout, payment, receipt, account) loads images only from the platform's origins and the image hosts saved here (and, but on a payment page, the trusted websites); an image from any other host is drawn as the store's placeholder there.",
    operationId: "dashboard.security.image_hosts",
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
    agent: { limits: { request: 16_384, response: 16_384 }, stability: "internal" },
    when: "Use when catalogue images show as placeholders on the cart, checkout or account pages.",
    responses: {
        200: jsonResponse("Image hosts outside the platform's origins", successEnvelope(z.object({ hosts: z.array(z.string().max(INHERITED_SECURITY_ORIGIN_MAX_LENGTH)).max(CATEGORY_IMAGE_ORIGINS_MAX) }))),
    },
});

app.openapi(getSecurityImageHostsRoute, async (c) => {
    const platform = getInheritedSecuritySources(c.env as unknown as Record<string, unknown>).flatMap((entry) => entry.source ? [entry.source] : []);
    const hosts = (await categoryImageOrigins(c.get("db"))).filter((origin) => !cspSourcesAllowOrigin(origin, platform));
    return ok(c, { hosts });
});

const saveSecuritySchema = z.object({
    expectedRevision: revisionSchema,
    cspAllowedDomains: z.string().max(MERCHANT_CSP_INPUT_MAX_LENGTH).optional(),
    /** Hosts allowed for images only (img-src), comma-separated. */
    imageSources: z.string().max(MERCHANT_CSP_INPUT_MAX_LENGTH).optional(),
});

const saveSecurityRoute = createRoute({
    method: "post",
    path: "/security",
    tags: ["Admin - Settings"],
    summary: "Save security settings",
    operationId: "dashboard.security.policy_update",
    permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
    agent: { revision: "required", risk: "security", limits: { request: 131_072, response: 8192 }, stability: "internal" },
    when: "Use when changing store security settings.",
    request: { body: jsonBody(saveSecuritySchema) },
    responses: { 200: jsonResponse("Security settings saved", savedRevisionResponse) },
    errors: [409],
});

app.openapi(saveSecurityRoute, async (c) => {
    const db = c.get("db");
    const { cspAllowedDomains, imageSources, expectedRevision } = c.req.valid("json");
    let revision = expectedRevision;
    const env = c.env as Record<string, unknown>;

        if (typeof cspAllowedDomains === "string" || typeof imageSources === "string") {
            if (typeof cspAllowedDomains === "string") assertMerchantCspSourcesValid(cspAllowedDomains);
            if (typeof imageSources === "string") assertMerchantCspSourcesValid(imageSources);
            // Writing through refreshes the mirror the Partytown proxy reads.
            ({ revision } = await securityDocument.write(db, {
                ...(typeof cspAllowedDomains === "string" ? { cspAllowedDomains: normalizeStoredMerchantCspSources(cspAllowedDomains, env) } : {}),
                ...(typeof imageSources === "string" ? { imageSources: normalizeStoredMerchantCspSources(imageSources, env) } : {}),
            }, { kv: settingsMirror(c.env) }, { expectedRevision }));

        }

        return ok(c, { message: "Security settings saved successfully", revision });
});

// ─────────────────────────────────────────
// EMAIL
// ─────────────────────────────────────────

/** A built-in sender, or an installed app's email provider (`<plugin id>:<provider id>`). */
const emailProviderChoiceSchema = z.union([
    z.enum(BUILT_IN_EMAIL_PROVIDER_IDS),
    z.string().max(160).refine(isQualifiedProviderId, "Name an app provider as <plugin id>:<provider id>."),
]);

const getEmailRoute = createRoute({
    method: "get",
    path: "/email",
    operationId: "dashboard.settings.email_get",
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
    agent: { risk: "security", limits: { request: 16_384, response: 8192 } },
    when: "Use when reading the outgoing email setup.",
    tags: ["Admin - Settings"],
    summary: "Get email settings (system)",
    responses: {
        200: jsonResponse("Email settings", successEnvelope(z.object({
            provider: emailProviderChoiceSchema,
            apiKey: z.string().max(MASKED.length),
            sender: z.string().max(EMAIL_SENDER_MAX_LENGTH),
            senderConfigured: z.boolean(),
            cloudflareBindingConfigured: z.boolean(),
            resendConfigured: z.boolean(),
            readiness: readinessSchema,
            revision: revisionSchema,
        }))),
    }
});

app.openapi(getEmailRoute, async (c) => {
    const db = c.get("db");
        const emailSettings = await getEmailRuntimeSettings({
            db,
            env: c.env as Record<string, unknown>,
            encryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
        });
        const emailReadiness = await getEmailProviderReadiness({
            db,
            env: c.env as Record<string, unknown>,
            encryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
            settings: emailSettings,
            appProviders: requestAppProviders(c),
        });
        const { value: { sender }, revision } = await emailDocument.readDetailed(db, {
            encryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
        });

        return ok(c, {
            provider: emailSettings.provider,
            apiKey: emailSettings.hasResendApiKey ? MASKED : "",
            sender: sender.slice(0, EMAIL_SENDER_MAX_LENGTH),
            senderConfigured: emailReadiness.senderConfigured,
            cloudflareBindingConfigured: emailSettings.cloudflareBindingConfigured,
            resendConfigured: emailSettings.hasResendApiKey,
            readiness: boundedReadiness(emailReadiness),
            revision,
        });
});

const saveEmailSchema = z.object({
    expectedRevision: revisionSchema,
    provider: emailProviderChoiceSchema.optional(),
    apiKey: z.string().max(EMAIL_API_KEY_MAX_LENGTH).optional(),
    sender: z.string().max(EMAIL_SENDER_MAX_LENGTH).refine(
        (value) => value.trim() === "" || isEmailAddress(value),
        "Sender must be a valid email address",
    ).optional(),
});

const saveEmailRoute = createRoute({
    method: "post",
    path: "/email",
    operationId: "dashboard.settings.email_update",
    permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
    agent: { revision: "required", risk: "security", limits: { request: 16_384, response: 8192 } },
    when: "Use when changing the outgoing email setup.",
    tags: ["Admin - Settings"],
    summary: "Save email settings (system)",
    request: { body: jsonBody(saveEmailSchema) },
    responses: { 200: jsonResponse("Email settings saved", successEnvelope(z.object({ message: z.string(), revision: revisionSchema, notOn: serviceNotOnSchema }))) },
    errors: [409, 503],
});

app.openapi(saveEmailRoute, async (c) => {
    // Staff password resets and sign-in codes, the owner's included, go out through this sender.
    requireStoreOwner(c, "Only the store owner can change the email sender.");
    const db = c.get("db");
        const { apiKey, sender, provider, expectedRevision } = c.req.valid("json");
        let revision = expectedRevision;
        const patch: Partial<EmailSettings> = {};
        const credentialEncryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
        const [currentEmailSettings, customerAuth] = await Promise.all([
            getEmailRuntimeSettings({
                db,
                env: c.env as Record<string, unknown>,
                encryptionKey: credentialEncryptionKey,
            }),
            customerAuthDocument.read(db),
        ]);

        if (provider) {
            if (isQualifiedProviderId(provider)) await assertAppProviderInstalled(db, "email", provider);
            patch.provider = provider;
        }

        let credentialWriteKey: string | undefined;
        if (typeof apiKey === "string" && apiKey !== MASKED) {
            const trimmedApiKey = apiKey.trim();
            if (trimmedApiKey) {
                credentialWriteKey = requireEncryptionKey(c.env as Record<string, unknown>);
                patch.resendApiKey = trimmedApiKey;
            } else {
                patch.resendApiKey = "";
            }
        }

        if (typeof sender === "string") {
            patch.sender = sender.trim();
        }

        const emailSettingsTouched = Object.keys(patch).length > 0;
        if (emailSettingsTouched && customerAuth.channels.includes("email")) {
            // Judge the settings this save would leave behind with the one
            // shared email readiness rule instead of re-deriving it here.
            const nextResendApiKey = typeof apiKey === "string" && apiKey !== MASKED
                ? (apiKey.trim() || null)
                : currentEmailSettings.resendApiKey;
            const nextSender = typeof sender === "string" ? sender.trim() : currentEmailSettings.sender;
            const nextReadiness = await getEmailProviderReadiness({
                env: c.env as Record<string, unknown>,
                appProviders: requestAppProviders(c),
                settings: {
                    ...currentEmailSettings,
                    provider: provider ?? currentEmailSettings.provider,
                    sender: nextSender,
                    senderConfigured: isEmailAddress(nextSender),
                    resendApiKey: nextResendApiKey,
                    hasResendApiKey: Boolean(nextResendApiKey),
                },
            });
            if (!isReady(nextReadiness)) {
                throw new ValidationError(
                    "Email OTP is enabled for customer sign-in. Keep a valid sender and the selected email provider configured, or remove Email OTP first.",
                );
            }
        }

        // The store's mail moves to other keys only once the service accepts them.
        let notOn: string | undefined;
        const nextProvider = provider ?? currentEmailSettings.provider;
        const providerChanges = nextProvider !== currentEmailSettings.provider;
        if (nextProvider === "resend") {
            const nextKey = patch.resendApiKey ?? currentEmailSettings.resendApiKey;
            if (nextKey && (providerChanges || nextKey !== currentEmailSettings.resendApiKey)
                && !acceptedOrKeptOff("Resend", await checkResendKey(nextKey), currentEmailSettings.provider === "resend" && currentEmailSettings.hasResendApiKey)) {
                // The key waits; the store's mail stays with the sender it has.
                patch.provider = currentEmailSettings.provider === "resend" ? "cloudflare" : currentEmailSettings.provider;
                notOn = "Resend";
            }
        } else if (providerChanges && isQualifiedProviderId(nextProvider)) {
            await requireChosenServiceAnswers(db, requestProviderRuntime(c), credentialEncryptionKey, "email", nextProvider);
        }

        if (emailSettingsTouched) {
            ({ revision } = await emailDocument.write(db, patch, {
                encryptionKey: credentialWriteKey ?? credentialEncryptionKey,
            }, {
                expectedRevision,
                after: buildClearNotificationProviderBlocksStatements(db, { channel: "email" }),
            }));
            // Email readiness is projected into the cached public checkout
            // configuration when customer sign-in is required.

        }
        return ok(c, { message: notOn ? keptOffMessage(notOn) : "Email settings saved successfully", revision, ...(notOn ? { notOn } : {}) });
});

// ─────────────────────────────────────────
// FIREBASE
// ─────────────────────────────────────────

const getFirebaseRoute = createRoute({
    method: "get",
    path: "/firebase",
    operationId: "dashboard.notifications.firebase_get",
    permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT,
    when: "Use when reading the Firebase push notification setup.",
    tags: ["Admin - Settings"],
    summary: "Get Firebase settings (system)",
    responses: {
        200: jsonResponse("Firebase settings", successEnvelope(z.object({ serviceAccount: z.string(), publicConfig: z.record(z.string(), z.unknown()), revision: revisionSchema }))),
    }
});

app.openapi(getFirebaseRoute, async (c) => {
    const stored = await readFirebaseSettings(
        c.get("db"),
        getCredentialEncryptionKey(c.env as Record<string, unknown>),
    );

    return ok(c, {
        serviceAccount: stored.serviceAccountStored ? MASKED : "",
        publicConfig: stored.publicConfig,
        revision: stored.revision,
    });
});

const saveFirebaseSchema = z.object({
    expectedRevision: revisionSchema,
    serviceAccount: z.string().optional(),
    publicConfig: z.record(z.string(), z.unknown()).optional(),
});

const saveFirebaseRoute = createRoute({
    method: "post",
    path: "/firebase",
    operationId: "dashboard.notifications.firebase_update",
    permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT,
    agent: { revision: "required", risk: "security", batch: "forbidden" },
    when: "Use when connecting or changing Firebase push notifications.",
    tags: ["Admin - Settings"],
    summary: "Save Firebase settings (system)",
    request: { body: jsonBody(saveFirebaseSchema) },
    responses: { 200: jsonResponse("Firebase settings saved", savedRevisionResponse) },
    errors: [409, 503],
});

app.openapi(saveFirebaseRoute, async (c) => {
    const db = c.get("db");
    const { serviceAccount, publicConfig, expectedRevision } = c.req.valid("json");
    let revision = expectedRevision;
    const patch: Partial<FirebaseSettings> = {};
    let encryptionKey: string | undefined;
    const credentialChanged = typeof serviceAccount === "string" && serviceAccount !== MASKED;

    if (credentialChanged) {
        const normalizedServiceAccount = normalizeFirebaseServiceAccountJson(serviceAccount);
        if (normalizedServiceAccount) encryptionKey = requireEncryptionKey(c.env as Record<string, unknown>);
        patch.serviceAccount = normalizedServiceAccount;
    }

    if (publicConfig) {
        patch.publicConfig = publicConfig;
    }

    if (Object.keys(patch).length > 0) {
        ({ revision } = await firebaseDocument.write(db, patch, {
            encryptionKey: encryptionKey
                ?? getCredentialEncryptionKey(c.env as Record<string, unknown>),
        }, {
            expectedRevision,
            after: credentialChanged
                ? buildClearNotificationProviderBlocksStatements(db, { channel: "push" })
                : [],
        }));
    }

    return ok(c, { message: "Settings saved successfully", revision });
});

export { app as systemSettingsRoutes };
