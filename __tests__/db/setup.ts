/**
 * Database-tier setup: re-checks the target per suite, then stubs the edges
 * that would leave the machine. Outbox and email staging stay real (rows only).
 */
import prisma from "../../lib/prisma";
import { assertDisposableDatabase } from "./guard";

assertDisposableDatabase();

jest.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: jest.fn(async () => undefined),
  restoreSessionCredits: jest.fn(async () => undefined),
}));

jest.mock("../../lib/supabase-storage-core", () => ({
  __esModule: true,
  supabaseAdmin: null,
  adminStorage: jest.fn(() => {
    throw new Error("Storage is stubbed in the database tier");
  }),
  ensureBucketExists: jest.fn(async () => true),
  removeObjects: jest.fn(async () => true),
}));

// React Email's renderer needs an ESM dynamic import this jest cannot run; a suite that reads the copy mocks it itself.
jest.mock("../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));

// A cache purge needs Next's request store, which no jest run has; readers of the cache stay real.
jest.mock("next/cache", () => ({
  ...jest.requireActual<typeof import("next/cache")>("next/cache"),
  revalidateTag: jest.fn(),
  revalidatePath: jest.fn(),
}));

afterAll(async () => {
  await prisma.$disconnect();
});
