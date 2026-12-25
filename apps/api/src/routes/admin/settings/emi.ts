// EMI plans: the store's "EMI on card payment, from X/month" line on
// eligible products. Informational only; checkout offers no EMI.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { getEmiSettings, saveEmiSettings } from "@scalius/core/modules/settings";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { EMI_MAX_FEE_BPS, EMI_MAX_MONTHS, EMI_MAX_PLANS, EMI_MIN_MONTHS } from "@scalius/shared/emi";

import { ok } from "../../../utils/api-response";

import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { majorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const emiPlanSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).openapi({ description: "A stable id the editor assigns (lowercase letters, numbers, - and _)." }),
  provider: z.string().trim().min(1).max(60).openapi({ description: "The bank or card as buyers know it (\"City Bank\")." }),
  months: z.number().int().min(EMI_MIN_MONTHS).max(EMI_MAX_MONTHS),
  feePercentage: z.number().min(0).max(EMI_MAX_FEE_BPS / 100).openapi({
    description: "The bank's total conversion fee over the tenure, in percent (0 for a 0% plan).",
  }),
  minAmount: majorMoney(z.number().min(0)).openapi({ description: "The smallest price the plan applies to (whole taka in BDT)." }),
}).strict();

const emiSettingsSchema = z.object({
  enabled: z.boolean().openapi({ description: "Off by default; the line shows only when on and a plan applies." }),
  plans: z.array(emiPlanSchema).max(EMI_MAX_PLANS),
});
const emiSettingsDocumentSchema = emiSettingsSchema.extend({ revision: z.number().int().nonnegative() });

const getEmiRoute = createRoute({
  method: "get",
  path: "/emi",
  operationId: "dashboard.settings_emi.get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384, response: 16_384 } },
  when: "Use when reading the store's card EMI plans.",
  tags: ["Admin - Settings"],
  summary: "Get the store's EMI plans",
  description: "The plans behind \"EMI on card payment, from X/month\" on EMI-eligible products. Informational only: checkout does not offer EMI.",
  responses: { 200: jsonResponse("EMI plans", successEnvelope(emiSettingsDocumentSchema)), ...errorResponses },
});

app.openapi(getEmiRoute, async (c) => ok(c, await getEmiSettings(c.get("db"))));

const saveEmiRoute = createRoute({
  method: "put",
  path: "/emi",
  operationId: "dashboard.settings_emi.update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { impact: "money", revision: "required", limits: { request: 16_384, response: 16_384 } },
  when: "Use when changing the card EMI plans shown on products.",
  tags: ["Admin - Settings"],
  summary: "Save the store's EMI plans",
  description: "Replaces the plans. Each plan's monthly amount is the price plus its fee, split over its months and rounded up to whole taka.",
  request: { body: jsonBody(emiSettingsSchema.extend({ expectedRevision: z.number().int().nonnegative() }).strict()) },
  responses: { 200: jsonResponse("EMI plans saved", successEnvelope(emiSettingsDocumentSchema)), ...errorResponses, 409: conflictResponse },
});

app.openapi(saveEmiRoute, async (c) => {
  const { expectedRevision, ...input } = c.req.valid("json");
  const db = c.get("db");
  const saved = await saveEmiSettings(db, input, expectedRevision, await readStoreCurrency(db));
  // Product pages show the EMI line.

  return ok(c, saved);
});

export { app as emiSettingsRoutes };
