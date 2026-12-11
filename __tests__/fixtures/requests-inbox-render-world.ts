/**
 * Imported first, for its effect, by a jsdom suite that renders the Requests
 * inbox: the modules the inbox cannot load in jsdom (clawback notices, Prisma,
 * the router, auth, the viewer zone and the toast) are stand-ins.
 */
jest.mock("@/lib/payments/payouts/clawback-notifications", () =>
  jest
    .requireActual("../fixtures/requests-inbox-mocks")
    .clawbackNoticesModule(),
);
jest.mock("../../lib/prisma", () =>
  jest.requireActual("../fixtures/requests-inbox-mocks").inboxPrismaModule(),
);
jest.mock("next/navigation", () =>
  jest
    .requireActual("../fixtures/requests-inbox-mocks")
    .inboxNavigationModule(),
);
jest.mock("../../lib/auth-client", () =>
  jest.requireActual("../fixtures/requests-inbox-mocks").signedOutAuthModule(),
);
jest.mock("../../lib/time/use-viewer-zone", () =>
  jest
    .requireActual("../fixtures/requests-inbox-mocks")
    .kolkataViewerZoneModule(),
);
jest.mock("../../components/ui/use-toast", () =>
  jest.requireActual("../fixtures/requests-inbox-mocks").toastModule(),
);
