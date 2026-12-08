/**
 * Imported for its effect, ahead of the availability grid route: the Prisma
 * models the grid reads answer nothing until a suite scripts them, and nobody is
 * signed in.
 */
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: jest.fn(),
    expertProfile: { findUnique: jest.fn(), count: jest.fn() },
    appointment: { findMany: jest.fn() },
    membership: { findFirst: jest.fn() },
  },
}));
jest.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: jest.fn(async () => null),
}));
