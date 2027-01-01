/** The one currency the platform charges, refunds and pays out in; outgoing payloads carry it as `currency`. */
export const SETTLEMENT_CURRENCY = "INR";
export type SettlementCurrency = typeof SETTLEMENT_CURRENCY;

/** A response row with the settlement currency: rows store none, payloads always name it. */
export function withSettlementCurrency<T extends object>(
  row: T,
): T & { currency: SettlementCurrency } {
  return { ...row, currency: SETTLEMENT_CURRENCY };
}

type PlanKey =
  "consultationPlan" | "mentorshipPlan" | "webinarPlan" | "classPlan";
type BookingKey = "consultation" | "mentorship" | "webinar" | "class" | "trial";
type PricedPlan<V> = V extends readonly unknown[]
  ? V
  : V extends object
    ? V & { currency: SettlementCurrency }
    : V;
type PricedBooking<V> = V extends readonly unknown[]
  ? V
  : V extends object
    ? WithPlanCurrency<V>
    : V;
/** What `withPlanCurrency` returns: each nested plan, directly or under a booking, names the currency. */
export type WithPlanCurrency<T> = {
  [K in keyof T]: K extends PlanKey
    ? PricedPlan<T[K]>
    : K extends BookingKey
      ? PricedBooking<T[K]>
      : T[K];
};

const PLAN_KEYS = new Set<string>([
  "consultationPlan",
  "mentorshipPlan",
  "webinarPlan",
  "classPlan",
]);
const BOOKING_KEYS = new Set<string>([
  "consultation",
  "mentorship",
  "webinar",
  "class",
  "trial",
]);

/** A booking or appointment row whose nested plan, priced like any other, names the settlement currency. */
export function withPlanCurrency<T extends object>(row: T): WithPlanCurrency<T>;
export function withPlanCurrency(row: object): object {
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

type AmountKey<T> = {
  [K in keyof T]-?: K extends `${string}Paise`
    ? Exclude<T[K], null | undefined> extends object
      ? never
      : K
    : never;
}[keyof T];
/** What `withAmountCurrency` returns: every object holding a `…Paise` amount names the currency. */
export type WithAmountCurrency<T> = T extends Date
  ? T
  : T extends readonly (infer U)[]
    ? WithAmountCurrency<U>[]
    : T extends object
      ? { [K in keyof T]: WithAmountCurrency<T[K]> } & ([AmountKey<T>] extends [
          never,
        ]
          ? unknown
          : { currency: SettlementCurrency })
      : T;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A response body in which every object holding a `…Paise` amount, nested rows included, names the settlement currency; a currency already there is kept. */
export function withAmountCurrency<T>(body: T): WithAmountCurrency<T>;
export function withAmountCurrency(body: unknown): unknown {
  if (Array.isArray(body)) return body.map((item) => withAmountCurrency(item));
  if (!isPlainObject(body)) return body;
  const out: Record<string, unknown> = {};
  let holdsAmount = false;
  for (const [key, value] of Object.entries(body)) {
    if (
      key.endsWith("Paise") &&
      (value === null || typeof value !== "object")
    ) {
      holdsAmount = true;
    }
    out[key] = withAmountCurrency(value);
  }
  return holdsAmount && !("currency" in out)
    ? { ...out, currency: SETTLEMENT_CURRENCY }
    : out;
}
