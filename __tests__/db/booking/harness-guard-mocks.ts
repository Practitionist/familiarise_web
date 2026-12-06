/**
 * Import first in a released-seat guard suite: it registers the mocks for the
 * edges its doors reach (the signed-in host and back-office admin, the money
 * budget, the gateway, notices and Stream) and the pause points of
 * `harness-gates.ts`, which do nothing until a test arms one.
 */

/** What the gateway answers the next refunds it is asked for, or the refusal code it throws; a processed refund once the queue is empty. */
export const mockRefundAnswers: (
  { status: "FAILED" | "PENDING"; refundId: string } | { refusal: string }
)[] = [];

jest.mock("../../../lib/auth-helpers", () => ({
  ...jest.requireActual("./harness-session").authAsSessionUser(),
  requireBackofficeSurface: async () => ({
    session: {
      user: {
        id: jest.requireActual("./harness-edges").opsAdmin.id,
        role: "ADMIN",
      },
      session: { createdAt: new Date() },
    },
  }),
}));
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  ...jest.requireActual("./harness-edges").orderGatewayMock(),
  createRefund: async (params: { amount: number }) => {
    const answer = mockRefundAnswers.shift();
    if (answer && "refusal" in answer) {
      const { RefundError } = jest.requireActual(
        "../../../lib/payments/core/types",
      );
      throw new RefundError("refused by the gateway", answer.refusal);
    }
    return {
      refundId:
        answer?.refundId ?? `rfnd_dbtier_${globalThis.crypto.randomUUID()}`,
      amount: params.amount,
      currency: "INR",
      status: answer?.status ?? "SUCCEEDED",
    };
  },
}));
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/stream-client", () => ({
  ...jest.requireActual("../../../lib/stream-client"),
  isStreamConfigured: () => false,
}));
jest.mock("../../../lib/stream/event-channel-service", () => ({
  ...jest.requireActual("../../../lib/stream/event-channel-service"),
  removeUsersFromEventChannel: jest.fn(async () => ({ failedUserIds: [] })),
}));
jest.mock("../../../lib/backoffice/top-up-hold", () =>
  jest.requireActual("./harness-gates").releaseGateMock(),
);
jest.mock("../../../lib/payments/operations/top-up-attribution", () =>
  jest.requireActual("./harness-gates").refundGateMock(),
);
