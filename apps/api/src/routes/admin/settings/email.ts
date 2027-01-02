// Who sends the store's email (Settings → Notifications → Email): the two
// choices, the keys they work with, how each stands, and a test.
import { z } from "@hono/zod-openapi";
import {
    checkEmailSender,
    codesCanGo,
    EmailFailure,
    emailRuntimeOf,
    forgetEmailProofs,
    getEmailRuntimeSettings,
    keepEmailProof,
    type BuiltInEmailProviderId,
    type EmailRuntimeSettings,
} from "@scalius/core/integrations/email";
import { sendFailureOf, SENDER_NOT_SET_UP } from "@scalius/core/integrations/provider-port";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import {
    blockDetailsOf,
    buildClearNotificationProviderBlocksStatements,
    EMAIL_PAUSE,
    EMAIL_ROW_PROBLEMS,
    EMAIL_ROW_STATES,
    markNotificationProviderBlocked,
    readEmailStatus,
    resumeNotificationProvider,
    sendTestEmail,
    type EmailRowStatus,
} from "@scalius/core/modules/notifications";
import { customerAuthDocument, EMAIL_SECRETS, EMAIL_SETTING_SHAPES, emailDocument, type EmailSettings } from "@scalius/core/modules/settings";
import { MESSAGE_ROWS, type MessageRowId } from "@scalius/shared/message-purposes";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import type { AppWords } from "@scalius/shared/plugins/reader-text";
import { createRoute } from "../../../openapi/route";
import { requireChosenServiceAnswers } from "../../../plugins/provider-adoption";
import { assertAppProviderInstalled, requestAppProviders } from "../../../plugins/providers/app-providers";
import { requestProviderRuntime } from "../../../plugins/providers/runtime";
import { fixedByHostSchema, jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { AppError, ValidationError } from "../../../utils/api-error";
import { ok } from "../../../utils/api-response";
import { getCredentialEncryptionKey, requireEncryptionKey } from "../../../utils/encryption-key";
import { requireWithinRateLimit } from "../../../utils/rate-limit";
import { adminRouter } from "../admin-router";
import { requestActorId, requestStaffUser, requireStaffId, requireStoreOwner } from "../request-actor";

const app = adminRouter();

const revisionSchema = z.number().int().nonnegative();

/** A saved secret is answered as this, and this sent back changes nothing. */
const MASKED = "••••••••••••";
const SECRETS = Object.keys(EMAIL_SECRETS) as Array<keyof typeof EMAIL_SECRETS>;

// `describe`, not `openapi`: the shapes are made where the OpenAPI methods may not be loaded yet.
const choices = z.object({
    ...EMAIL_SETTING_SHAPES,
    provider: EMAIL_SETTING_SHAPES.provider.describe("Who sends the store's own email (codes, orders, staff): a built-in service, an installed app's (`<plugin id>:<provider id>`), or \"\" for the sender that comes with the store."),
    marketingProvider: EMAIL_SETTING_SHAPES.marketingProvider.describe("Who sends marketing; \"\" sends none. Never Cloudflare, whose terms allow no marketing."),
    sender: EMAIL_SETTING_SHAPES.sender.describe("The address the store's own email comes from."),
    marketingSender: EMAIL_SETTING_SHAPES.marketingSender.describe("The address of marketing; \"\" is `sender`."),
    smtpPort: EMAIL_SETTING_SHAPES.smtpPort.describe("465 (TLS from the start) or 587 (STARTTLS)."),
});

const problemSchema = z.enum(EMAIL_ROW_PROBLEMS).nullable();
const untilSchema = z.string().nullable().openapi({ description: "When it takes messages again, where it said so." });
const lineSchema = z.union([z.string(), z.record(z.string(), z.string())]).nullable().openapi({ description: "The sender's own line for the merchant." });
const iso = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000).toISOString());
const lineOf = (line: AppWords | null | undefined): string | Record<string, string> | null => line ?? null;

const rowSchema = z.object({
    state: z.enum(EMAIL_ROW_STATES).openapi({ description: "`off`: nobody is chosen; `incomplete`: a key or the address is missing; `problem`: it refused, and its messages wait; `untested`: no test was taken since the last change; `ready`." }),
    from: z.string().openapi({ description: "The address it writes from." }),
    problem: problemSchema,
    until: untilSchema,
    line: lineSchema,
    trial: z.boolean().nullable().openapi({ description: "The account writes only to addresses it has proved (Amazon's sandbox, Resend's shared address); null where the service does not say." }),
    testedAt: z.string().nullable(),
});
const rowOf = (status: EmailRowStatus) => ({ ...status, until: iso(status.until), line: lineOf(status.line), testedAt: iso(status.testedAt) });

app.openapi(createRoute({
    method: "get",
    path: "/",
    operationId: "dashboard.settings.email_get",
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
    agent: { risk: "security", limits: { request: 16_384, response: 8192 } },
    when: "Use when reading who sends the store's email and whether it works.",
    tags: ["Admin - Settings"],
    summary: "Get email settings and how each sender stands",
    responses: {
        200: jsonResponse("Email settings", successEnvelope(choices.extend({
            included: z.object({
                from: z.string().nullable().openapi({ description: "The address it always writes from; null when it writes from `sender`." }),
            }).nullable().openapi({ description: "The sender that comes with the store, which an empty `provider` uses; null without one." }),
            replyTo: z.string().nullable().openapi({ description: "Where answers go: the contact email of the store's details." }),
            rows: z.object({ store: rowSchema, marketing: rowSchema }),
            revision: revisionSchema,
            fixed: fixedByHostSchema,
        }))),
    },
}), async (c) => {
    const db = c.get("db");
    const env = c.env as Record<string, unknown>;
    const encryptionKey = getCredentialEncryptionKey(env);
    const [settings, { value, revision, secretsConfigured }] = await Promise.all([
        getEmailRuntimeSettings({ db, env, encryptionKey }),
        emailDocument.readDetailed(db, { encryptionKey }),
    ]);
    const { store, marketing } = await readEmailStatus(db, { settings, env, encryptionKey, appProviders: requestAppProviders(c) });
    return ok(c, {
        ...value,
        ...Object.fromEntries(SECRETS.map((field) => [field, secretsConfigured[field] ? MASKED : ""])) as Record<keyof typeof EMAIL_SECRETS, string>,
        included: settings.included && { from: settings.included.named ? settings.included.from : null },
        replyTo: settings.replyTo ?? null,
        rows: { store: rowOf(store), marketing: rowOf(marketing) },
        revision,
        fixed: emailDocument.fixedByHost(),
    });
});

/** What a row sends through: a changed one is asked again, and counts as untried. */
const wayOf = (settings: EmailRuntimeSettings, row: MessageRowId) => JSON.stringify([settings[row], settings.senders[settings[row].provider as BuiltInEmailProviderId]]);

app.openapi(createRoute({
    method: "post",
    path: "/",
    operationId: "dashboard.settings.email_update",
    permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
    agent: { revision: "required", risk: "security", limits: { request: 16_384, response: 8192 } },
    when: "Use when changing who sends the store's email.",
    tags: ["Admin - Settings"],
    summary: "Save email settings",
    description: "Each service is asked about its keys and address first. One that refuses them is a 400 `email_sender_refused` with `row`, `provider` and `problem`, and nothing is saved.",
    request: { body: jsonBody(z.object({ expectedRevision: revisionSchema, ...choices.partial().shape }).strict()) },
    responses: { 200: jsonResponse("Email settings saved", successEnvelope(z.object({ message: z.string(), revision: revisionSchema }))) },
    errors: [409, 503],
}), async (c) => {
    // Staff password resets and sign-in codes, the owner's included, go out through this sender.
    requireStoreOwner(c, "Only the store owner can change the email sender.");
    const db = c.get("db");
    const env = c.env as Record<string, unknown>;
    const { expectedRevision, ...body } = c.req.valid("json");
    const encryptionKey = getCredentialEncryptionKey(env);
    const appProviders = requestAppProviders(c);
    const patch: Partial<EmailSettings> = Object.fromEntries(Object.entries(body)
        .filter(([field, value]) => value !== undefined && !((SECRETS as string[]).includes(field) && value === MASKED))
        .map(([field, value]) => [field, typeof value === "string" ? value.trim() : value]));
    const saved = (revision: number) => ok(c, { message: "Email settings saved successfully", revision });
    if (Object.keys(patch).length === 0) return saved(expectedRevision);

    const [stored, customerAuth] = await Promise.all([emailDocument.readDetailed(db, { encryptionKey }), customerAuthDocument.read(db)]);
    const current = emailRuntimeOf(stored.value, env);
    const next = emailRuntimeOf({ ...stored.value, ...patch }, env);
    const changed = MESSAGE_ROWS.filter((row) => wayOf(next, row) !== wayOf(current, row));
    const newApps = new Set(changed.map((row) => next[row].provider).filter((id) => isQualifiedProviderId(id) && !MESSAGE_ROWS.some((row) => current[row].provider === id)));
    for (const id of newApps) await assertAppProviderInstalled(db, "email", id);
    if (customerAuth.channels.includes("email") && !(await codesCanGo({ env, appProviders, settings: next }))) {
        throw new ValidationError(
            "Email OTP is enabled for customer sign-in. Keep a valid sender and the selected email provider configured, or remove Email OTP first.",
        );
    }

    // Mail moves to another service, key or address only once that one accepts them. Nothing is kept of one that stays
    // silent either: for a mail server that is how a wrong name or port looks.
    for (const id of newApps) await requireChosenServiceAnswers(db, requestProviderRuntime(c), encryptionKey, "email", id);
    const answers = await Promise.all(changed.map(async (row) => ({
        row,
        trial: (await checkEmailSender(next, row).catch((error: unknown) => {
            const failure = sendFailureOf(error);
            throw new AppError(400, "email_sender_refused", `Nothing was saved. ${failure.message}`, {
                row, provider: next[row].provider, problem: failure instanceof EmailFailure ? failure.problem : "app",
            });
        }))?.trial,
    })));

    const { revision } = await emailDocument.write(db, patch, {
        encryptionKey: SECRETS.some((field) => patch[field]) ? requireEncryptionKey(env) : encryptionKey,
    }, {
        expectedRevision,
        after: [
            ...buildClearNotificationProviderBlocksStatements(db, { channel: "email" }),
            ...(changed.length > 0 ? [forgetEmailProofs(db, changed)] : []),
        ],
    });
    for (const { row, trial } of answers) if (trial !== undefined) await keepEmailProof(db, row, next[row], { testedAt: null, trial });
    return saved(revision);
});

app.openapi(createRoute({
    method: "post",
    path: "/test",
    operationId: "dashboard.settings.email_test",
    permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when checking that the store's email really goes out: it sends one short test to the signed-in person or to the store's contact address.",
    tags: ["Admin - Settings"],
    summary: "Send a test email the way the store's own email or its marketing goes",
    request: {
        body: jsonBody(z.object({
            row: z.enum(MESSAGE_ROWS),
            to: z.enum(["me", "contact"]).openapi({ description: "The signed-in person, or the contact email of the store's details, where answers go." }),
        }).strict()),
    },
    responses: {
        200: jsonResponse("What became of the test", successEnvelope(z.object({
            to: z.string(),
            problem: problemSchema.openapi({ description: "Why it did not go; null when the sender took it." }),
            until: untilSchema,
            line: lineSchema,
        }))),
    },
}), async (c) => {
    requireStoreOwner(c, "Only the store owner can test the email sender.");
    requireStaffId(c, "Sign in again to send a test email.");
    const db = c.get("db");
    const env = c.env as Record<string, unknown>;
    const encryptionKey = getCredentialEncryptionKey(env);
    const { row, to: target } = c.req.valid("json");
    const settings = await getEmailRuntimeSettings({ db, env, encryptionKey });
    const to = target === "me" ? requestStaffUser(c)?.email : settings.replyTo;
    if (!to) throw new ValidationError("The store has no contact email yet. Add one in Store details.");
    await requireWithinRateLimit(c.env, "RL_STRICT", "notification-test-send", requestActorId(c) ?? "anonymous", "Too many test messages. Wait a minute and try again.");

    const pause = { channel: "email" as const, provider: EMAIL_PAUSE[row] };
    const failure = await sendTestEmail(db, { to, row }, { env, encryptionKey, settings, appProviders: requestAppProviders(c) }).then(() => null, sendFailureOf);
    if (!failure) {
        const asked = await checkEmailSender(settings, row).catch(() => null);
        await keepEmailProof(db, row, settings[row], { testedAt: Math.floor(Date.now() / 1000), trial: asked?.trial ?? null });
        // What waited goes now instead of after the next trial.
        await resumeNotificationProvider(db, pause);
    } else if (failure.category === "misconfigured" && failure.code !== SENDER_NOT_SET_UP) {
        // Every other message would be refused the same way.
        await markNotificationProviderBlocked(db, { ...pause, reason: failure.message, ...blockDetailsOf(failure) });
    }
    const details = failure && blockDetailsOf(failure);
    const problem: EmailRowStatus["problem"] = details && (details.problem ?? "app");
    return ok(c, { to, problem, until: iso(details?.until ?? null), line: lineOf(details?.line) });
});

export { app as emailSettingsRoutes };
