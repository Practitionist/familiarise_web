/**
 * @vitest-environment node
 */

/**
 * The last check before a bank request: the RazorpayX client runs the caller's check after every other await
 * and before the request, so a throw sends nothing; the check refuses while payouts are stopped, while the
 * expert is paused, and when it cannot read either.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { RazorpayPayoutsService } from "../../lib/payments/payouts/razorpay-payouts";
import {
  lastBrakeCheck,
  SendRefusedBeforeRequest,
} from "../../lib/payments/payouts/payout-controls";

const fetchMock = vi.fn();
beforeEach(() => {
  delete process.env.RAZORPAYX_EGRESS_PROXY_URL;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    json: async () => ({ id: "pout_1" }),
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
});

const service = () =>
  new RazorpayPayoutsService({
    keyId: "rzp_test_k",
    keySecret: "s",
    accountNumber: "acc",
  });
const request = (beforeSend: () => Promise<void>) => ({
  fundAccountId: "fa_1",
  amount: 500_000,
  currency: "INR",
  mode: "IMPS" as const,
  purpose: "payout" as const,
  referenceId: "po_1",
  idempotencyKey: "idem_po_1",
  beforeSend,
});

it("a refused check sends nothing and surfaces its own refusal", async () => {
  const refusal = new SendRefusedBeforeRequest("STOPPED");

  await expect(
    service().createPayout(request(() => Promise.reject(refusal))),
  ).rejects.toBe(refusal);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("a passing check runs before the one request", async () => {
  const order: string[] = [];
  fetchMock.mockImplementation(async () => {
    order.push("request");
    return { ok: true, json: async () => ({ id: "pout_1" }) };
  });

  await service().createPayout(
    request(async () => {
      order.push("check");
    }),
  );

  expect(order).toEqual(["check", "request"]);
});

/** A database with the stop switch and one expert's pause, or reads that fail. */
const db = (state: {
  stopped?: boolean;
  paused?: boolean;
  fails?: boolean;
}) => {
  const read = async <T>(value: T) => {
    if (state.fails) throw new Error("connection terminated");
    return value;
  };
  return {
    platformPayoutConfig: {
      findUnique: () =>
        read({
          id: "singleton",
          payoutsStopped: Boolean(state.stopped),
          autoApproveLimitPaise: 0,
          perPayoutCapPaise: null,
          platformDailyCapPaise: null,
          expertDailyCapPaise: null,
          updatedAt: new Date(0),
        }),
    },
    expertProfile: {
      findUnique: () =>
        read({ payoutsPausedAt: state.paused ? new Date() : null }),
    },
  } as unknown as Parameters<typeof lastBrakeCheck>[0];
};

it.each([
  ["payouts are stopped", { stopped: true }, "cp_1", "STOPPED"],
  ["the expert is paused", { paused: true }, "cp_1", "PAUSED"],
  ["the brakes cannot be read", { fails: true }, "cp_1", "UNREADABLE"],
  ["an organisation payout while stopped", { stopped: true }, null, "STOPPED"],
])("refuses when %s", async (_case, state, expertProfileId, why) => {
  await expect(
    lastBrakeCheck(db(state), expertProfileId)(),
  ).rejects.toMatchObject({ name: "SendRefusedBeforeRequest", why });
});

it("lets the request go when neither brake is on; an organisation payout reads no pause", async () => {
  await expect(lastBrakeCheck(db({}), "cp_1")()).resolves.toBeUndefined();
  await expect(
    lastBrakeCheck(db({ paused: true }), null)(),
  ).resolves.toBeUndefined();
});
