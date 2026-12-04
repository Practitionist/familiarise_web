/**
 * Import first in a database-tier suite that drives the 1:1 request or trial
 * door: it registers the edges they reach (the signed-in user, consent, the
 * rate limiter, Novu, email, content checks and Sentry) before any of those
 * modules load. The gateway and lock mocks stay in each suite.
 */
jest.mock("@sentry/nextjs", () => ({
  ...jest.requireActual("@sentry/nextjs"),
  captureException: jest.fn(),
}));
jest.mock("../../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: jest.fn(async () => true),
}));
jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").authHelpersMock(),
);
jest.mock("../../../lib/auth-server", () => ({
  getSession: async () => ({
    user: jest.requireActual("./harness-edges").sessionUser.current,
  }),
}));
jest.mock("../../../lib/rate-limit", () => ({
  ...jest.requireActual("./harness-edges").rateLimitMock(),
  trialRequestRefusal: async () => null,
  spendTrialRequest: async () => undefined,
}));
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/email", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule({
    success: true,
  }),
);
jest.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
jest.mock("../../../utils/contentValidation", () =>
  jest.requireActual("../../fixtures/content-validation-stub"),
);

export {};
