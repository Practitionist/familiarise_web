/**
 * Better Auth on uuid columns: with `generateId: "uuid"` it omits every id, so Prisma's
 * `@default(uuid(7))` fills it, and its single-use reservation ids are formatted as uuids.
 */
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import prisma from "../../lib/prisma";
import { assertDisposableDatabase } from "./guard";

const V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EMAIL = "uuid-ids@example.test";
const IDENTIFIER = "uuid-ids-reservation";

const auth = betterAuth({
  secret: "db-tier-secret-that-is-at-least-32-characters",
  baseURL: "http://localhost:3000",
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  emailAndPassword: { enabled: true },
  advanced: { database: { generateId: "uuid" } },
});

async function cleanup() {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.verification.deleteMany({ where: { value: IDENTIFIER } });
}

beforeAll(async () => {
  assertDisposableDatabase();
  await cleanup();
});
afterAll(cleanup);

it("a sign-up writes a v7 user, account and session id", async () => {
  const { user } = await auth.api.signUpEmail({
    body: { email: EMAIL, password: "correct-horse-battery-1", name: "Ids" },
  });
  expect(user.id).toMatch(V7);
  const account = await prisma.account.findFirstOrThrow({
    where: { userId: user.id },
    select: { id: true },
  });
  const session = await prisma.session.findFirstOrThrow({
    where: { userId: user.id },
    select: { id: true },
  });
  expect(account.id).toMatch(V7);
  expect(session.id).toMatch(V7);
});

it("a single-use reservation fits the uuid verifications.id column", async () => {
  const ctx = await auth.$context;
  await ctx.internalAdapter.reserveVerificationValue({
    identifier: `reserve-${IDENTIFIER}`,
    value: IDENTIFIER,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const row = await prisma.verification.findFirstOrThrow({
    where: { value: IDENTIFIER },
    select: { id: true },
  });
  expect(row.id).toMatch(UUID);
});
