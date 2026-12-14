// This file is generated from the declared operations (openapi/operation-registry/declared.ts).
// Do not edit by hand.

import type { DeclaredOperationIndexRow } from "../openapi/operation-registry/define";

export const DECLARED_OPERATION_INDEX: readonly DeclaredOperationIndexRow[] = [
  {
    "operationId": "dashboard.orders.refund",
    "method": "POST",
    "permissionPattern": "/api/v1/admin/orders/*/refund",
    "permission": {
      "permission": "orders.refund"
    },
    "agent": {
      "risk": "financial",
      "openWorld": true,
      "idempotency": "required",
      "batch": "forbidden"
    },
    "when": "Use when refunding money on an order (part or full amount, to the original payment or as cash).",
    "prepared": true
  },
  {
    "operationId": "dashboard.resources.refunds.create",
    "method": "POST",
    "permissionPattern": "/api/v1/admin/resources/orders/*/refunds",
    "permission": {
      "permission": "orders.refund"
    },
    "agent": {
      "risk": "financial",
      "openWorld": true,
      "idempotency": "required",
      "batch": "forbidden",
      "uncurated": true
    },
    "when": "Use when an app gives money back on an order, in minor units, naming the order lines it is for.",
    "prepared": true
  },
  {
    "operationId": "dashboard.resources.payments.create",
    "method": "POST",
    "permissionPattern": "/api/v1/admin/resources/orders/*/payments",
    "permission": {
      "permission": "orders.record_payment"
    },
    "agent": {
      "risk": "financial",
      "idempotency": "required",
      "revision": "optional",
      "batch": "forbidden",
      "uncurated": true
    },
    "when": "Use when recording money received against an invoice (net terms) order: a bank transfer, cheque or cash, in minor units.",
    "prepared": true
  },
  {
    "operationId": "dashboard.gift_cards.adjust",
    "method": "POST",
    "permissionPattern": "/api/v1/admin/gift-cards/*/adjust",
    "permission": {
      "permission": "gift_cards.manage"
    },
    "agent": {
      "risk": "financial",
      "confirmation": "required",
      "batch": "forbidden",
      "idempotency": "required"
    },
    "when": "Use when adding to or taking from a gift card's balance.",
    "prepared": true
  }
];
