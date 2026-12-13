// Storefront order routes, mounted at /orders. Each file owns one buyer flow.
// Mount order is route registration order, which is also the published
// OpenAPI path order: append new routers, do not reorder.
import { OpenAPIHono } from "@hono/zod-openapi";
import { orderConversationRoutes } from "./conversation";
import { receiptDownloadRoutes } from "./downloads";
import { paymentRecoveryRoutes } from "./payment-recovery";
import { receiptRoutes } from "./receipt";
import { receiptReviewRoutes } from "./reviews";
import { checkoutStatusRoutes } from "./status";
import { receiptSupportRequestRoutes } from "./support-requests";
import { receiptWarrantyRoutes } from "./warranties";
import { buyerUploadRoutes } from "./uploads";

const app = new OpenAPIHono<{ Bindings: Env }>();

app.route("/", checkoutStatusRoutes);
app.route("/", paymentRecoveryRoutes);
app.route("/", receiptRoutes);
app.route("/", receiptSupportRequestRoutes);
app.route("/", orderConversationRoutes);
app.route("/", receiptReviewRoutes);
app.route("/", receiptDownloadRoutes);
app.route("/", receiptWarrantyRoutes);
app.route("/", buyerUploadRoutes);

export { app as orderRoutes };
