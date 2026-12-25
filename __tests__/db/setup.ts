/**
 * Database-tier setup: re-checks the target per suite, then stubs the edges
 * that would leave the machine. Outbox and email staging stay real (rows only).
 */
import { afterAll, vi } from "vitest";

import prisma from "../../lib/prisma";
import { assertDisposableDatabase } from "./guard";

assertDisposableDatabase();

vi.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: vi.fn(async () => undefined),
  restoreSessionCredits: vi.fn(async () => undefined),
}));

vi.mock("../../lib/supabase-storage-core", () => ({
  __esModule: true,
  supabaseAdmin: null,
  adminStorage: vi.fn(() => {
    throw new Error("Storage is stubbed in the database tier");
  }),
  ensureBucketExists: vi.fn(async () => true),
  removeObjects: vi.fn(async () => true),
}));

// The renderer is stubbed in both runners; a suite that reads the copy mocks it itself.
vi.mock("../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));

// A cache purge needs Next's request store, which no test run has; readers of the cache stay real.
vi.mock("next/cache", async () => ({
  ...(await vi.importActual<typeof import("next/cache")>("next/cache")),
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

afterAll(async () => {
  await prisma.$disconnect();
});
