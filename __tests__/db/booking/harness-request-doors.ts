/**
 * Import first in a database-tier suite that drives the 1:1 request or trial
 * door: it registers the edges they reach (the signed-in user, consent, the
 * rate limiter, Novu, email, content checks and Sentry) before any of those
 * modules load. The gateway and lock mocks stay in each suite.
 */
import { vi } from "vitest";
vi.mock("@sentry/nextjs", async () => ({
  ...(await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs")),
  captureException: vi.fn(),
}));
vi.mock("../../../lib/compliance/dpdp", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/compliance/dpdp")>(
    "../../../lib/compliance/dpdp",
  )),
  checkConsent: vi.fn(async () => true),
}));
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).authHelpersMock(),
);
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => ({
    user: (
      await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
    ).sessionUser.current,
  }),
}));
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).rateLimitMock()),
  trialRequestRefusal: async () => null,
  spendTrialRequest: async () => undefined,
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule({
    success: true,
  }),
);
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
vi.mock(
  "../../../utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../../fixtures/content-validation-stub")
    >("../../fixtures/content-validation-stub"),
);

export {};
