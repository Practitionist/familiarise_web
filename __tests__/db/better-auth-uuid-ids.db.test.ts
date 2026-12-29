/**
 * Better Auth on uuid columns: with `generateId: "uuid"` it omits every id, so Prisma's
 * `@default(uuid(7))` fills it, and the ids it derives itself (single-use reservations and
 * one-time codes) are formatted as uuids.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { emailOTP } from "better-auth/plugins";
import prisma from "../../lib/prisma";
import { assertDisposableDatabase } from "./guard";

const V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EMAIL = "uuid-ids@example.test";
const OTP_EMAIL = "uuid-ids-otp@example.test";
const IDENTIFIER = "uuid-ids-reservation";
const sentCodes: string[] = [];

const auth = betterAuth({
  secret: "db-tier-secret-that-is-at-least-32-characters",
  baseURL: "http://localhost:3000",
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  emailAndPassword: { enabled: true },
  advanced: { database: { generateId: "uuid" } },
  plugins: [
    emailOTP({
      allowedAttempts: 5,
      storeOTP: "hashed",
      sendVerificationOTP: async ({ otp }) => {
        sentCodes.push(otp);
      },
    }),
  ],
});

const otpRows = () =>
  prisma.verification.findMany({
    where: { identifier: { contains: OTP_EMAIL } },
    select: { id: true, value: true },
  });

async function cleanup() {
  await prisma.user.deleteMany({
    where: { email: { in: [EMAIL, OTP_EMAIL] } },
  });
  await prisma.verification.deleteMany({
    where: {
      OR: [{ value: IDENTIFIER }, { identifier: { contains: OTP_EMAIL } }],
    },
  });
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

it("an address holds one live email code, whose id fits the uuid column", async () => {
  await auth.api.signUpEmail({
    body: {
      email: OTP_EMAIL,
      password: "correct-horse-battery-1",
      name: "Otp",
    },
  });
  const send = () =>
    auth.api.sendVerificationOTP({
      body: { email: OTP_EMAIL, type: "email-verification" },
    });
  await send();
  await send();
  const [row, ...older] = await otpRows();
  expect(older).toEqual([]);
  expect(row?.id).toMatch(UUID);

  const code = sentCodes.at(-1) ?? "";
  const wrong = code === "000000" ? "111111" : "000000";
  const verify = (otp: string) =>
    auth.api.verifyEmailOTP({
      // The password is our own requirement, absent from the plugin's type.
      body: Object.assign(
        { email: OTP_EMAIL, otp },
        { password: "correct-horse-battery-1" },
      ),
    });
  await expect(verify(wrong)).rejects.toMatchObject({
    body: { code: "INVALID_OTP" },
  });
  expect((await otpRows()).map((r) => r.value)).toEqual([
    expect.stringMatching(/:1$/),
  ]);
  await expect(verify(code)).resolves.toMatchObject({ status: true });
  expect(await otpRows()).toEqual([]);
});
