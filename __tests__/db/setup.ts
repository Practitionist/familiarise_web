/**
 * Database-tier setup: re-checks the target per suite, then stubs the edges
 * that would leave the machine. Outbox and email staging stay real (rows only).
 */
import { afterAll, beforeAll, vi } from "vitest";

import prisma from "../../lib/prisma";
import { AUTO_REFUND_PENDING_PREFIX } from "../../lib/payments/webhooks/auto-refund-marker";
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

/**
 * The suites share one database, and some code reads the whole table: a payment
 * sweep's bounded, oldest-first cohort, every unpaid invoice, and every incident over
 * an hour. So each suite starts with none of that work left by an earlier one.
 */
beforeAll(async () => {
  await prisma.incidentRemedy.deleteMany();
  await prisma.platformIncident.deleteMany();
  await prisma.$executeRaw`UPDATE "OrganizationInvoice" SET status = 'VOID'
    WHERE status IN ('ISSUED', 'OVERDUE')`;
  await prisma.$executeRaw`UPDATE "Payment" SET "refundOwedNextAt" = now() + interval '10 years'
    WHERE "refundOwedKey" IS NOT NULL`;
  await prisma.$executeRaw`UPDATE "Payment" SET description = 'left by an earlier suite'
    WHERE starts_with(description, ${AUTO_REFUND_PENDING_PREFIX})`;
  // Closed long ago, so the reconcile pass no longer re-reads them at the gateway.
  await prisma.$executeRaw`UPDATE "Payment" SET "paymentStatus" = 'FAILED', "updatedAt" = now() - interval '1 year'
    WHERE "paymentStatus" IN ('PENDING', 'EXPIRED', 'FAILED')`;
});

afterAll(async () => {
  await prisma.$disconnect();
});
