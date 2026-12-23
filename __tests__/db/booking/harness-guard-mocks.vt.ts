/**
 * Import first in a released-seat guard suite: it registers the mocks for the
 * edges its doors reach (the signed-in host and back-office admin, the money
 * budget, the gateway, notices and Stream) and the pause points of
 * `harness-gates.vt.ts`, which do nothing until a test arms one.
 */

import { vi } from "vitest";

/** What the gateway answers the next refunds it is asked for, or the refusal code it throws; a processed refund once the queue is empty. */
const mockRefundAnswers: (
  { status: "FAILED" | "PENDING"; refundId: string } | { refusal: string }
)[] = vi.hoisted(() => []);
export { mockRefundAnswers };

vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await (
    await vi.importActual<typeof import("./harness-session.vt")>(
      "./harness-session.vt",
    )
  ).authAsSessionUser()),
  requireBackofficeSurface: async () => ({
    session: {
      user: {
        id: (
          await vi.importActual<typeof import("./harness-edges.vt")>(
            "./harness-edges.vt",
          )
        ).opsAdmin.id,
        role: "ADMIN",
      },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/payments/index", async () => ({
  __esModule: true,
  ...(
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
  createRefund: async (params: { amount: number }) => {
    const answer = mockRefundAnswers.shift();
    if (answer && "refusal" in answer) {
      const { RefundError } = await vi.importActual<
        typeof import("../../../lib/payments/core/types")
      >("../../../lib/payments/core/types");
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
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).renderedEmailMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/stream-client")>(
    "../../../lib/stream-client",
  )),
  isStreamConfigured: () => false,
}));
vi.mock("../../../lib/stream/event-channel-service", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/stream/event-channel-service")
  >("../../../lib/stream/event-channel-service")),
  removeUsersFromEventChannel: vi.fn(async function () {
    return { failedUserIds: [] };
  }),
}));
vi.mock("../../../lib/backoffice/top-up-hold", async () =>
  (
    await vi.importActual<typeof import("./harness-gates.vt")>(
      "./harness-gates.vt",
    )
  ).releaseGateMock(),
);
vi.mock("../../../lib/payments/operations/top-up-attribution", async () =>
  (
    await vi.importActual<typeof import("./harness-gates.vt")>(
      "./harness-gates.vt",
    )
  ).refundGateMock(),
);
