/**
 * Import first in a suite that proves a notice commits with the change it reports: it signs a user in, renders emails
 * to their markup, stages every bell and email for real, and can fail the outbox write of one email type.
 */
import { vi } from "vitest";

const edges = () =>
  vi.importActual<typeof import("./harness-edges")>("./harness-edges");
const session = () =>
  vi.importActual<typeof import("./harness-session")>("./harness-session");

vi.mock("../../../lib/auth-helpers", async () =>
  (await session()).authAsSessionUser(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (await session()).rateLimitOff(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email/render", async () =>
  (await edges()).markupEmailMock(),
);
vi.mock("../../../lib/email/deliver", async () =>
  (await edges()).stageFaultMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (await edges()).noFlushMock(),
);
vi.mock("../../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => ({
    trigger: async () => ({ result: { status: "processed" } }),
    triggerBulk: vi.fn(),
  }),
}));

import prisma from "../../../lib/prisma";

/** The bells and emails staged for one booking. */
export async function noticesOf(appointmentId: string) {
  const entityRef = `appointment:${appointmentId}`;
  const [bells, emails] = await Promise.all([
    prisma.notificationOutbox.findMany({
      where: { entityRef, workflowId: "appointment-cancelled" },
      select: { recipients: true, payload: true },
    }),
    prisma.emailOutbox.findMany({
      where: { entityRef, emailType: "APPOINTMENT_CANCELLED" },
      select: {
        deliveryUserId: true,
        deliveryCategory: true,
        htmlBody: true,
      },
    }),
  ]);
  return { bells, emails };
}
