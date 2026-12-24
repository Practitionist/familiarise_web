/**
 * Doubles for suites that call the allocator's availability search directly.
 * Importing this module mocks the Prisma client and the lock module the search
 * imports (appointmentlock pulls @upstash/redis, which is ESM, in); import it
 * before anything from `lib/booking/allocation`.
 */

import { vi } from "vitest";
import type { PrismaLike } from "../../lib/prisma";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: vi.fn() },
    rescheduleRequest: { findFirst: vi.fn() },
  },
  ALLOCATION_TX_MAX_WAIT_MS: 8000,
  ALLOCATION_TX_TIMEOUT_MS: 30000,
}));

vi.mock("../../utils/appointmentlock", () => ({
  lockAutoAllocate: vi.fn(),
  unlockAutoAllocate: vi.fn(),
  lockConsulteeBooking: vi.fn(),
  unlockConsulteeBooking: vi.fn(),
}));

/** A search client on which nobody is booked: every candidate the availability allows is placeable. */
export const emptySearchDb = (): PrismaLike =>
  ({
    appointment: { findMany: vi.fn().mockResolvedValue([]) },
  }) as unknown as PrismaLike;
