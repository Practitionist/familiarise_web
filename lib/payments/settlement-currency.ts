/** The one currency the platform charges, refunds and pays out in; outgoing payloads carry it as `currency`. */
export const SETTLEMENT_CURRENCY = "INR";
export type SettlementCurrency = typeof SETTLEMENT_CURRENCY;

/** A response row with the settlement currency: rows store none, payloads always name it. */
export function withSettlementCurrency<T extends object>(
  row: T,
): T & { currency: SettlementCurrency } {
  return { ...row, currency: SETTLEMENT_CURRENCY };
}

const PLAN_KEYS = new Set([
  "consultationPlan",
  "mentorshipPlan",
  "webinarPlan",
  "classPlan",
]);
const BOOKING_KEYS = new Set([
  "consultation",
  "mentorship",
  "webinar",
  "class",
  "trial",
]);

/** A booking or appointment row whose nested plan, priced like any other, names the settlement currency. */
export function withPlanCurrency<T extends object>(row: T): T {
  const stamped: [string, object][] = [];
  for (const [key, value] of Object.entries(row)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    if (PLAN_KEYS.has(key)) {
      stamped.push([key, withSettlementCurrency(value)]);
    } else if (BOOKING_KEYS.has(key)) {
      stamped.push([key, withPlanCurrency(value)]);
    }
  }
  return { ...row, ...Object.fromEntries(stamped) };
}
