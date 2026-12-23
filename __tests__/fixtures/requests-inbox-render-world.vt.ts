/**
 * Imported first, for its effect, by a jsdom suite that renders the Requests
 * inbox: the modules the inbox cannot load in jsdom (clawback notices, Prisma,
 * the router, auth, the viewer zone and the toast) are stand-ins.
 */
import { vi } from "vitest";
vi.mock("@/lib/payments/payouts/clawback-notifications", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks.vt")>(
      "../fixtures/requests-inbox-mocks.vt",
    )
  ).clawbackNoticesModule(),
);
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks.vt")>(
      "../fixtures/requests-inbox-mocks.vt",
    )
  ).inboxPrismaModule(),
);
vi.mock("next/navigation", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks.vt")>(
      "../fixtures/requests-inbox-mocks.vt",
    )
  ).inboxNavigationModule(),
);
vi.mock("../../lib/auth-client", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks.vt")>(
      "../fixtures/requests-inbox-mocks.vt",
    )
  ).signedOutAuthModule(),
);
vi.mock("../../lib/time/use-viewer-zone", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks.vt")>(
      "../fixtures/requests-inbox-mocks.vt",
    )
  ).kolkataViewerZoneModule(),
);
vi.mock("../../components/ui/use-toast", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks.vt")>(
      "../fixtures/requests-inbox-mocks.vt",
    )
  ).toastModule(),
);
