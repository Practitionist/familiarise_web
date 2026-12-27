/**
 * Imported for its effect, ahead of the availability grid route: the Prisma
 * models the grid reads answer nothing until a suite scripts them, and nobody is
 * signed in.
 */
import { vi } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: vi.fn(),
    expertProfile: { findUnique: vi.fn(), count: vi.fn() },
    appointment: { findMany: vi.fn() },
    orgMembership: { findFirst: vi.fn() },
    mentorship: { findFirst: vi.fn() },
    appointmentOccurrence: { aggregate: vi.fn(), findMany: vi.fn() },
    class: { findFirst: vi.fn() },
  },
}));
vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: vi.fn(async () => null),
}));
