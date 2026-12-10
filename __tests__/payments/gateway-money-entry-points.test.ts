/**
 * @jest-environment node
 */

/**
 * Every place a Razorpay amount enters the system reads it with its currency.
 * A new call to Razorpay, or a new vendor schema with an `amount`, fails here
 * until its currency goes through the one shared schema or guard.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z, type ZodTypeAny } from "zod";
import * as vendorSchemas from "../../schemas/webhooks/razorpay";

const ROOT = join(__dirname, "../..");
const SOURCE_DIRS = ["actions", "app", "jobs", "lib", "scripts", "utils"];

/** A call that answers with, or a parse of, what Razorpay holds. */
const GATEWAY_READ = new RegExp(
  [
    String.raw`\.(payments|orders|refunds|disputes|settlements)\s*\.(fetch\w*|all|create|reports|refund)\(`,
    String.raw`api\.razorpay\.com`,
    String.raw`\brazorpayGet\(`,
    String.raw`razorpayWebhookEnvelopeSchema\.parse`,
  ].join("|"),
);

/** Each file that reads Razorpay itself, with what checks the currency of the amounts it hands on. */
const CHECKED_BY: Record<string, string> = {
  // Captures: `routeCapturedPayment` / `handlePaymentSuccess` normalise the code, and park or refuse it.
  "app/api/checkout/verify-signature/route.ts": "routeCapturedPayment",
  "app/api/checkout/verify/route.ts": "routeCapturedPayment",
  "app/api/organizations/[orgId]/billing-account/wallet/top-ups/[topUpId]/verify/route.ts":
    "routeCapturedPayment",
  "scripts/payments/reconcile-payment-status.ts": "routeCapturedPayment",
  // Every webhook event: captures as above, refunds and disputes in their handlers.
  "app/api/webhooks/razorpay-dispatch.ts": "gatewayCurrencyCode",
  // Orders, holdings, refunds and their lists, decoded in one module.
  "lib/payments/core/razorpay.ts": "requireGatewayCurrency",
  "app/api/overage/[overageEventId]/order/route.ts": "toSettlementCurrency",
  // Refunds and disputes handed to the webhook's handlers.
  "lib/payments/discovery/refund-discovery.ts": "handleRefundCreated",
  "lib/payments/webhooks/gateway-refund-import.ts": "handleRefundCreated",
  "lib/payments/core/razorpay-disputes.ts": "razorpayListedDisputePageSchema",
  "scripts/disputes/reconcile-disputes.ts": "toSettlementCurrency",
  // Settlement report lines and entities.
  "jobs/reconcile/reconcile-gateway-settlements.ts": "gatewayCurrencySchema",
  // No amount is read: an order id, or whether the payment was captured.
  "app/api/webhooks/utils.ts": "order_id",
  "scripts/refunds/reconcile-pending-refunds.ts": "gatewayShowsCapture",
  // RazorpayX pays out our own amounts and only a payout's status is read back, which settles one in INR alone.
  "lib/payments/payouts/razorpay-payouts.ts": "currency: request.currency",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Source without comments, so a doc link is not a call. */
const codeOf = (path: string) =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");

it("every file that reads Razorpay names what checks its currency", () => {
  const readers = SOURCE_DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir)))
    .filter((path) => GATEWAY_READ.test(codeOf(path).replace(/\n\s*\./g, ".")))
    .map((path) => relative(ROOT, path));

  expect(readers.sort()).toEqual(Object.keys(CHECKED_BY).sort());
  for (const [file, check] of Object.entries(CHECKED_BY)) {
    expect([file, codeOf(join(ROOT, file)).includes(check)]).toEqual([
      file,
      true,
    ]);
  }
});

it("a vendor schema declared in a file that reads Razorpay pairs its amount with the shared currency schema", () => {
  const unpaired = Object.keys(CHECKED_BY).filter((file) => {
    const code = codeOf(join(ROOT, file));
    const amounts = code.match(/\bamount: (z\.|amountSchema)/g) ?? [];
    const currencies = code.match(/\bcurrency: gatewayCurrencySchema/g) ?? [];
    return amounts.length > currencies.length;
  });
  expect(unpaired).toEqual([]);
});

/** Every object schema inside `schema`, however it is wrapped. */
function objectsIn(schema: ZodTypeAny): z.AnyZodObject[] {
  if (schema instanceof z.ZodObject) {
    const inner = Object.values(schema.shape) as ZodTypeAny[];
    return [schema, ...inner.flatMap(objectsIn)];
  }
  if (schema instanceof z.ZodArray) return objectsIn(schema.element);
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
    return objectsIn(schema.unwrap());
  }
  if (schema instanceof z.ZodCatch) return objectsIn(schema.removeCatch());
  if (schema instanceof z.ZodEffects) return objectsIn(schema.innerType());
  return [];
}

it("every shared vendor schema with an amount reads its currency through the shared schema", () => {
  const objects = Object.values<unknown>(vendorSchemas)
    .filter((value): value is ZodTypeAny => value instanceof z.ZodType)
    .flatMap(objectsIn);
  const withAmount = objects.filter((o) => "amount" in o.shape);
  expect(withAmount.length).toBeGreaterThan(0);
  for (const { shape } of withAmount) {
    const currency: unknown =
      shape.currency instanceof z.ZodOptional
        ? shape.currency.unwrap()
        : shape.currency;
    expect(Object.keys(shape)).toContain("currency");
    expect(currency).toBe(vendorSchemas.gatewayCurrencySchema);
  }
});
