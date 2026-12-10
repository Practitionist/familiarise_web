/**
 * Shared utilities for admin + staff ("operator") API routes.
 *
 * The goal is one source of truth for queries and aggregations that power
 * both the admin dashboard and the staff dashboard. Historically these
 * lived as duplicated code across ~13 route file pairs; see the canonical
 * enterprise design doc's follow-up section for the full migration plan.
 *
 * Current migrations:
 *   - [x] getOperatorInvoices        ← used by /api/admin/invoices (both dashboards)
 *   - [x] getOperatorPayouts         ← used by /api/admin/payouts
 *   - [x] getVerificationQueue       ← used by /api/admin/verification
 *   - [ ] getOperatorPayments        ← TODO: unify /api/admin/payments, /api/staff/payments
 *   - [ ] getOperatorDisputes        ← TODO
 *   - [ ] getOperatorFeedback        ← TODO
 *   - [ ] getOperatorSupportTickets  ← TODO
 *
 * The route handlers remain thin shells that call these utilities after
 * their back-office surface gate (`requireBackofficeSurface`).
 */

export { getOperatorInvoices } from "./invoices";
export type { OperatorInvoice, OperatorInvoiceResult } from "./invoices";

export { exportOperatorPayouts, getOperatorPayouts } from "./payouts";
export type {
  OperatorPayout,
  OperatorPayoutFilters,
  OperatorPayoutResult,
} from "./payouts";

export { getVerificationItem, getVerificationQueue } from "./verification";
export type { OperatorVerificationResult } from "./verification";
