/**
 * @jest-environment node
 */

/**
 * Both payout rails classify each gateway answer alike. One status read is
 * classified once, by `classifyPayoutStatusRead`; the real stuck-payout job
 * then hands the consultant payout and the organisation payout the same
 * class. A create error is classified once, by `classifyGatewaySubmissionError`,
 * and each rail's send path goes through it and through `decidePayoutSend`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const handlePayoutWebhook = jest.fn().mockResolvedValue(undefined);
const applyOrgGatewayStatus = jest.fn().mockResolvedValue(true);

jest.mock("../../lib/cron/with-cron-lock", () => ({
  __esModule: true,
  // The debit account these runs see is the one the job last recorded.
  readJobCheckpoint: jest.fn(async () =>
    jest
      .requireActual<
        typeof import("../../lib/payments/payouts/razorpay-payouts")
      >("../../lib/payments/payouts/razorpay-payouts")
      .debitAccountFingerprint(),
  ),
  withCronLock: jest.requireActual("../fixtures/lock-mocks").runWithLease,
  LONG_JOB_TTL_MS: 1000,
  CronLockHeldError: class extends Error {},
  CronLockUnavailableError: class extends Error {},
}));
jest.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  parkOrgPayoutForOperator: jest.fn(async () => "parked"),
  handlePayoutWebhook: (...a: unknown[]) => handlePayoutWebhook(...a),
  applyOrgGatewayStatus: (...a: unknown[]) => applyOrgGatewayStatus(...a),
}));
// The consultant park writes through a transaction these doubles do not model; the retry-ceiling suite covers it.
jest.mock("../../lib/payments/payouts/payout-service", () => ({
  ...jest.requireActual("../../lib/payments/payouts/payout-service"),
  parkConsultantPayoutForOperator: jest.fn(async () => "parked"),
}));
jest.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryMessage: jest.fn(),
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertPayout: {
      findMany: jest.fn(async () => [
        {
          id: "po_1",
          provider: "RAZORPAY",
          providerPayoutId: "pout_consultant",
          status: "PROCESSING",
          retryCount: 0,
          netAmountPaise: 90_000,
          amountPaise: 100_000,
          // Sent under the debit account configured now.
          debitAccountHash: jest
            .requireActual("../../lib/payments/payouts/razorpay-payouts")
            .debitAccountFingerprint(),
          currency: "INR",
          updatedAt: new Date(0),
          expertProfile: { user: { name: "Asha", email: "asha@x.com" } },
        },
      ]),
    },
    organizationPayout: {
      findMany: jest.fn(async () => [
        {
          id: "op_1",
          gatewayPayoutId: "pout_org",
          retryCount: 0,
          debitAccountHash: jest
            .requireActual("../../lib/payments/payouts/razorpay-payouts")
            .debitAccountFingerprint(),
        },
      ]),
    },
    $disconnect: jest.fn(async () => {}),
    $executeRaw: jest.fn(async () => 0),
  },
}));

import { handleStuckPayouts } from "../../scripts/payouts/handle-stuck-payouts";
import { RazorpayXHttpError } from "../../lib/payments/payouts/razorpay-payouts";
import {
  CONSULTANT_STATUS_FOR_READ,
  classifyGatewaySubmissionError,
  classifyPayoutStatusRead,
  type PayoutStatusRead,
} from "../../lib/payments/payouts/shared-lifecycle";

type Kind = PayoutStatusRead["kind"];
type GatewayResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};
const status = (s: string): GatewayResponse => ({
  ok: true,
  status: 200,
  json: async () => ({ status: s, utr: "UTR1" }),
});
const httpError = (code: number, description: string): GatewayResponse => ({
  ok: false,
  status: code,
  json: async () => ({ error: { description } }),
});

/** [the gateway's answer to GET /payouts/:id, the class both rails act on] */
const ANSWERS: [string, GatewayResponse, Kind][] = [
  ["processed", status("processed"), "COMPLETED"],
  ["queued", status("queued"), "IN_FLIGHT"],
  ["pending", status("pending"), "IN_FLIGHT"],
  ["processing", status("processing"), "IN_FLIGHT"],
  ["failed", status("failed"), "FAILED"],
  ["rejected", status("rejected"), "FAILED"],
  ["cancelled", status("cancelled"), "CANCELLED"],
  ["reversed", status("reversed"), "REVERSED"],
  ["PROCESSED, upper case", status("PROCESSED"), "COMPLETED"],
  ["a status this code does not know", status("scheduled"), "HOLD"],
  ["404 unknown id", httpError(404, "not found"), "HOLD"],
  ["400 naming a missing id", httpError(400, "id does not exist"), "HOLD"],
  ["400 naming nothing", httpError(400, "bad amount"), "HOLD"],
  ["503", httpError(503, "unavailable"), "HOLD"],
];

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RAZORPAY_KEY_ID = "k";
  process.env.RAZORPAY_SECRET = "s";
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "acc";
});

it.each(ANSWERS)(
  "%s: the consultant and the organisation payout get the same class",
  async (_label, response, kind) => {
    (global as unknown as { fetch: jest.Mock }).fetch = jest
      .fn()
      .mockResolvedValue(response);

    await handleStuckPayouts();

    // A hold moves neither payout; an in-flight read leaves the consultant row as it is.
    const orgCall = ["op_1", expect.objectContaining({ kind })];
    expect(applyOrgGatewayStatus.mock.calls).toEqual(
      kind === "HOLD" ? [] : [orgCall],
    );
    expect(handlePayoutWebhook.mock.calls).toEqual(
      kind === "HOLD" || kind === "IN_FLIGHT"
        ? []
        : [
            [
              "RAZORPAY",
              "pout_consultant",
              CONSULTANT_STATUS_FOR_READ[kind],
              undefined,
              kind === "COMPLETED" ? "UTR1" : undefined,
              undefined,
              kind === "FAILED" || kind === "REVERSED"
                ? { code: null, source: null, gatewayStatus: _label }
                : undefined,
            ],
          ],
    );
  },
);

it("an unknown id, a failed read and a payout not in INR are doubt of different kinds, and none is a status", () => {
  expect(
    classifyPayoutStatusRead({ kind: "unknown_id", detail: "not found" }),
  ).toEqual({ kind: "HOLD", why: "UNKNOWN_ID", detail: "not found" });
  expect(
    classifyPayoutStatusRead({ kind: "gateway_error", detail: "503" }),
  ).toEqual({ kind: "HOLD", why: "READ_ERROR", detail: "503" });
  expect(
    classifyPayoutStatusRead({
      kind: "status",
      status: "processed",
      currency: "USD",
    }),
  ).toMatchObject({ kind: "HOLD", why: "NOT_INR" });
  expect(
    classifyPayoutStatusRead({
      kind: "status",
      status: "failed",
      failureReason: "beneficiary bank offline",
    }),
  ).toEqual({
    kind: "FAILED",
    gatewayStatus: "failed",
    gatewayReason: "beneficiary bank offline",
    gatewayFailure: { code: null, source: null, gatewayStatus: "failed" },
  });
});

it.each([
  [
    "400",
    new RazorpayXHttpError("bad request", "GATEWAY", 400),
    "PERMANENT_4XX",
  ],
  [
    "422",
    new RazorpayXHttpError("unprocessable", "GATEWAY", 422),
    "PERMANENT_4XX",
  ],
  [
    "408",
    new RazorpayXHttpError("timeout", "GATEWAY", 408),
    "TRANSIENT_OR_UNKNOWN",
  ],
  [
    "409",
    new RazorpayXHttpError("conflict", "GATEWAY", 409),
    "TRANSIENT_OR_UNKNOWN",
  ],
  [
    "429",
    new RazorpayXHttpError("slow down", "GATEWAY", 429),
    "TRANSIENT_OR_UNKNOWN",
  ],
  [
    "503",
    new RazorpayXHttpError("unavailable", "GATEWAY", 503),
    "TRANSIENT_OR_UNKNOWN",
  ],
  ["a socket error", new Error("ECONNRESET"), "TRANSIENT_OR_UNKNOWN"],
  ["a non-error", "boom", "TRANSIENT_OR_UNKNOWN"],
])("a create error of %s is %s on both rails", (_label, error, expected) => {
  expect(classifyGatewaySubmissionError(error)).toBe(expected);
});

it("each rail's send path goes through the shared classifiers and the shared gate, with no copy of its own", () => {
  for (const rail of ["payout-service.ts", "org-payout-service.ts"]) {
    const source = readFileSync(
      join(process.cwd(), "lib/payments/payouts", rail),
      "utf8",
    );
    expect(source).toContain("classifyGatewaySubmissionError(");
    expect(source).toContain("decidePayoutSend(");
    expect(source).not.toContain("isDefinitiveGatewayRejection");
    expect(source).not.toMatch(/case "(processed|rejected|reversed)"/);
  }
});

it("a status read takes the failure code from the legacy error object when status_details has none, as the webhook does", async () => {
  (global as unknown as { fetch: jest.Mock }).fetch = jest
    .fn()
    .mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        status: "failed",
        error: { reason: "bank_account_closed", source: "beneficiary_bank" },
      }),
    });

  await handleStuckPayouts();

  expect(handlePayoutWebhook.mock.calls[0]?.[6]).toEqual({
    code: "bank_account_closed",
    source: "beneficiary_bank",
    gatewayStatus: "failed",
  });
});
