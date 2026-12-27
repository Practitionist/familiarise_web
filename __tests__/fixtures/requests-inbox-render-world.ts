/**
 * Imported first, for its effect, by a jsdom suite that renders the Requests
 * inbox: the modules the inbox cannot load in jsdom (clawback notices, Prisma,
 * the router, auth, the viewer zone and the toast) are stand-ins.
 */
import { vi } from "vitest";
vi.mock("@/lib/payments/payouts/clawback-notifications", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).clawbackNoticesModule(),
);
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).inboxPrismaModule(),
);
vi.mock("next/navigation", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).inboxNavigationModule(),
);
vi.mock("../../lib/auth-client", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).signedOutAuthModule(),
);
vi.mock("../../lib/time/use-viewer-zone", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).kolkataViewerZoneModule(),
);
vi.mock("../../components/ui/use-toast", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).toastModule(),
);
