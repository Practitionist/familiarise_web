/**
 * @vitest-environment node
 */

/**
 * With live payouts on, RazorpayX runs on its own settings only: none falls back to the collection pair, an
 * incomplete set holds every payout, and a payout webhook signed with the collection secret is refused. The
 * balance is read from the documented list, for our account.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import type { NextRequest } from "next/server";

const SETTINGS = {
  RAZORPAYX_KEY_ID: "rzp_live_x",
  RAZORPAYX_KEY_SECRET: "x_secret",
  RAZORPAYX_ACCOUNT_NUMBER: "2323230011112222",
  RAZORPAYX_WEBHOOK_SECRET: "x_webhook_secret",
  RAZORPAYX_EGRESS_PROXY_URL: "http://proxy.test:8080",
} as const;
const COLLECTION = {
  RAZORPAY_KEY_ID: "rzp_live_collect",
  RAZORPAY_SECRET: "collect_secret",
  RAZORPAY_WEBHOOK_SECRET: "collect_webhook_secret",
} as const;

const prior = { ...process.env };
beforeEach(() => {
  vi.resetModules();
  process.env = {
    ...prior,
    ...SETTINGS,
    ...COLLECTION,
    ENABLE_LIVE_PAYOUTS: "true",
  };
  delete process.env.RAZORPAYX_WEBHOOK_SECRET_PREVIOUS;
  delete process.env.RAZORPAY_WEBHOOK_SECRET_PREVIOUS;
});
afterEach(() => {
  process.env = prior;
  vi.restoreAllMocks();
});

vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
const recordSystemEvent = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: () => recordSystemEvent(),
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));

type Payouts = typeof import("../../lib/payments/payouts/razorpay-payouts");
const loadPayouts = async () =>
  await vi.importActual<Payouts>("../../lib/payments/payouts/razorpay-payouts");
const loadPreflight = async () =>
  await vi.importActual<
    typeof import("../../lib/payments/payouts/balance-preflight")
  >("../../lib/payments/payouts/balance-preflight");

/**
 * A module load is asynchronous here and the assertions read the module synchronously, so a test
 * loads first, after it has set the environment, and reads through the stand-in.
 */
async function loaded<T>(load: () => Promise<T>): Promise<() => T> {
  const loadedModule = await load();
  return () => loadedModule;
}

describe("live payouts use only the RazorpayX settings", () => {
  it.each(Object.keys(SETTINGS))(
    "holds every payout without %s",
    async (name) => {
      delete process.env[name];
      const preflight = await loaded(loadPreflight);
      const payouts = await loaded(loadPayouts);

      const held = await preflight().assertPayoutBalance(100_000);

      expect(held.ok).toBe(false);
      expect(held.reason).toContain(name);
      expect(payouts().isRazorpayPayoutsConfigured()).toBe(false);
      expect(() => payouts().getRazorpayPayoutsService()).toThrow(name);
    },
  );

  it.each(["RAZORPAY_WEBHOOK_SECRET", "RAZORPAY_WEBHOOK_SECRET_PREVIOUS"])(
    "holds every payout when the RazorpayX webhook secret is the collection's %s",
    async (name) => {
      process.env[name] = "shared_webhook_secret";
      process.env.RAZORPAYX_WEBHOOK_SECRET = "shared_webhook_secret";
      const preflight = await loaded(loadPreflight);

      const held = await preflight().assertPayoutBalance(100_000);

      expect(held).toMatchObject({ ok: false });
      expect(held.reason).toContain("RAZORPAYX_WEBHOOK_SECRET");
    },
  );

  it("never answers with the collection pair, which stays the fallback while payouts are off", async () => {
    delete process.env.RAZORPAYX_KEY_ID;
    delete process.env.RAZORPAYX_KEY_SECRET;
    let payouts = await loaded(loadPayouts);
    expect(payouts().resolveRazorpayXCredentials()).toEqual({
      keyId: "",
      keySecret: "",
    });

    vi.resetModules();
    process.env.ENABLE_LIVE_PAYOUTS = "false";
    payouts = await loaded(loadPayouts);
    expect(payouts().resolveRazorpayXCredentials()).toEqual({
      keyId: COLLECTION.RAZORPAY_KEY_ID,
      keySecret: COLLECTION.RAZORPAY_SECRET,
    });
  });
});

describe("the RazorpayX balance", () => {
  // A test key needs no static egress, so the read is a plain fetch; live payouts are off for it.
  beforeEach(() => {
    process.env.ENABLE_LIVE_PAYOUTS = "false";
    process.env.RAZORPAYX_KEY_ID = "rzp_test_x";
    delete process.env.RAZORPAYX_EGRESS_PROXY_URL;
  });
  const item = (account_number: string, available_amount: number) => ({
    entity: "banking_balance",
    currency: "INR",
    account_number,
    account_type: "current_account",
    amount: available_amount + 5_000,
    available_amount,
    refreshed_at: 1_764_000_000,
  });
  const gatewayAnswers = (status: number, body: unknown) =>
    vi
      .spyOn(global, "fetch")
      .mockImplementation(
        async () => new Response(JSON.stringify(body), { status }),
      );

  it("reads what our account can pay out from the documented list", async () => {
    const payouts = await loaded(loadPayouts);
    const fetchSpy = gatewayAnswers(200, {
      entity: "collection",
      count: 2,
      items: [
        item("9999999999", 1),
        item(SETTINGS.RAZORPAYX_ACCOUNT_NUMBER, 750_000),
      ],
    });

    await expect(
      payouts().getRazorpayPayoutsService().getAccountBalance(),
    ).resolves.toBe(750_000);
    expect(String(fetchSpy.mock.calls[0][0])).toBe(
      "https://api.razorpay.com/v1/banking_balances?count=100",
    );
  });

  it.each([
    ["our account is not listed", 200, { items: [item("9999999999", 1)] }],
    ["the shape is not the documented one", 200, { balance: 1 }],
    ["Razorpay refuses", 401, { error: { code: "BAD_REQUEST_ERROR" } }],
  ])("is unknown when %s", async (_why, status, body) => {
    gatewayAnswers(status, body);
    const payouts = await loaded(loadPayouts);

    await expect(
      payouts().getRazorpayPayoutsService().getAccountBalance(),
    ).resolves.toBeNull();
  });
});

describe("a payout webhook's secret", () => {
  beforeEach(() => {
    vi.doMock("../../app/api/webhooks/utils", () => ({
      isDbHealthy: async () => true,
      logWebhookEvent: async () => ({ isNew: false }),
    }));
    vi.doMock("../../app/api/webhooks/razorpay-dispatch", () => ({
      processRazorpayWebhookEvent: vi.fn(),
    }));
  });

  const deliver = async (event: string, secret: string) => {
    const { POST } = await import("../../app/api/webhooks/razorpay/route");
    const body = JSON.stringify({ event, payload: {} });
    const signature = crypto
      .createHmac("sha256", secret)
      .update(body)
      .digest("hex");
    const res = await POST(
      new Request("http://localhost/api/webhooks/razorpay", {
        method: "POST",
        headers: { "x-razorpay-signature": signature },
        body,
      }) as NextRequest,
    );
    return res.status;
  };

  it.each([
    ["payout.processed", "collection", 400],
    ["fund_account.validation.completed", "collection", 400],
    ["payout.processed", "RazorpayX", 200],
    ["payment.captured", "collection", 200],
    ["payment.captured", "RazorpayX", 400],
  ])(
    "live: %s under the %s secret answers %i",
    async (event, whose, status) => {
      expect(
        await deliver(
          event,
          whose === "collection"
            ? COLLECTION.RAZORPAY_WEBHOOK_SECRET
            : SETTINGS.RAZORPAYX_WEBHOOK_SECRET,
        ),
      ).toBe(status);
    },
  );

  it("refuses a payout event when both products share one secret", async () => {
    process.env.RAZORPAYX_WEBHOOK_SECRET = COLLECTION.RAZORPAY_WEBHOOK_SECRET;

    expect(
      await deliver("payout.processed", COLLECTION.RAZORPAY_WEBHOOK_SECRET),
    ).toBe(400);
  });

  it("still takes the collection secret while payouts are off", async () => {
    process.env.ENABLE_LIVE_PAYOUTS = "false";

    expect(
      await deliver("payout.processed", COLLECTION.RAZORPAY_WEBHOOK_SECRET),
    ).toBe(200);
  });
});
