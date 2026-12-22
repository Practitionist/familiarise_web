/**
 * The break-glass runbook's SQL, read from the runbook itself and run exactly
 * as written: it clears a locked-out ADMIN's second factor, sessions and
 * pending tokens, keeps the password, writes the audit row, refuses any id
 * that is not an ADMIN, and leaves every other account alone.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import type { PlatformRole } from "@prisma/client";
import prisma from "../../lib/prisma";
import { emailOtpVerificationIdentifiers } from "../../lib/auth/account-lifecycle";
import { assertDisposableDatabase } from "./guard";

const RUNBOOK = "docs/enterprise/50-operations/02-runbooks.md";
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const PLACEHOLDER_EMAIL = "owner@example.com";
const RUN = Date.now();

/** The fenced SQL right below `<!-- break-glass-sql:<name> -->`. */
function runbookSql(name: string): string {
  const doc = readFileSync(path.join(process.cwd(), RUNBOOK), "utf8");
  const block = new RegExp(
    String.raw`<!-- break-glass-sql:${name} -->\s*\`\`\`sql\n([\s\S]*?)\n\`\`\``,
  ).exec(doc);
  if (!block)
    throw new Error(`${RUNBOOK} has no break-glass-sql:${name} block`);
  return block[1];
}

const forUser = (sql: string, user: { id: string; email: string }) => {
  // A block that names neither placeholder would act on someone else's rows.
  expect(sql.includes(PLACEHOLDER_ID) || sql.includes(PLACEHOLDER_EMAIL)).toBe(
    true,
  );
  return sql
    .replaceAll(PLACEHOLDER_ID, user.id)
    .replaceAll(PLACEHOLDER_EMAIL, user.email);
};

async function lockedOutOperator(tag: string, role: PlatformRole) {
  const email = `break-glass-${tag}-${RUN}@example.test`;
  const user = await prisma.user.create({
    data: {
      email,
      name: tag,
      role,
      twoFactorEnabled: true,
      emailVerified: true,
    },
    select: { id: true, email: true },
  });
  await prisma.account.create({
    data: {
      userId: user.id,
      accountId: user.id,
      providerId: "credential",
      password: `kept-hash-${tag}`,
    },
  });
  await prisma.twoFactor.create({
    data: { userId: user.id, secret: "sealed", backupCodes: "sealed" },
  });
  await prisma.passkey.create({
    data: {
      userId: user.id,
      publicKey: "pk",
      credentialID: `break-glass-${tag}-${RUN}`,
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
    },
  });
  for (const n of [1, 2]) {
    const session = await prisma.session.create({
      data: {
        userId: user.id,
        token: `break-glass-${tag}-${n}-${RUN}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
      select: { id: true },
    });
    await prisma.sessionAccessLog.create({
      data: { sessionId: session.id, userId: user.id, startedAt: new Date() },
    });
  }
  await prisma.verification.create({
    data: {
      identifier: `hashed-challenge-${tag}-${RUN}`,
      value: user.id,
      expiresAt: new Date(Date.now() + 600_000),
    },
  });
  await prisma.verification.createMany({
    data: emailOtpVerificationIdentifiers(email).map((identifier) => ({
      identifier,
      value: "hashed-code:0",
      expiresAt: new Date(Date.now() + 600_000),
    })),
  });
  return user;
}

const pendingOf = (userId: string, email: string) => ({
  OR: [
    { value: userId },
    { identifier: { in: emailOtpVerificationIdentifiers(email) } },
  ],
});

const state = async ({ id: userId, email }: { id: string; email: string }) => ({
  user: await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      twoFactorEnabled: true,
      accounts: { select: { password: true } },
      _count: { select: { sessions: true, passkeys: true } },
    },
  }),
  twoFactor: await prisma.twoFactor.count({ where: { userId } }),
  tokens: await prisma.verification.count({ where: pendingOf(userId, email) }),
  accessLogs: await prisma.sessionAccessLog.findMany({
    where: { userId },
    select: { endedAt: true, endReason: true },
  }),
});

let db: Client;

beforeAll(async () => {
  assertDisposableDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
});
afterAll(async () => {
  await db.end();
  const users = await prisma.user.findMany({
    where: { email: { contains: `-${RUN}@example.test` } },
    select: { id: true, email: true },
  });
  await prisma.verification.deleteMany({
    where: { OR: users.map((u) => pendingOf(u.id, u.email)) },
  });
  await prisma.user.deleteMany({
    where: { id: { in: users.map((u) => u.id) } },
  });
});

describe("the break-glass runbook SQL", () => {
  it("clears the ADMIN's second factor, sessions and pending tokens, keeps the password, audits once, and touches nobody else", async () => {
    const admin = await lockedOutOperator("admin", "ADMIN");
    const bystander = await lockedOutOperator("bystander", "ADMIN");
    const bystanderBefore = await state(bystander);
    expect(bystanderBefore.tokens).toBe(3);

    const check = await db.query(forUser(runbookSql("check"), admin));
    expect(check.rows).toEqual([
      expect.objectContaining({
        id: admin.id,
        twoFactorEnabled: true,
        two_factor_rows: "1",
        passkeys: "1",
        sessions: "2",
        pending_tokens: "3",
      }),
    ]);

    await db.query(forUser(runbookSql("reset"), admin));

    const recheck = await db.query(forUser(runbookSql("check"), admin));
    expect(recheck.rows).toEqual([
      expect.objectContaining({
        twoFactorEnabled: false,
        two_factor_rows: "0",
        passkeys: "0",
        sessions: "0",
        pending_tokens: "0",
      }),
    ]);
    const after = await state(admin);
    expect(after.tokens).toBe(0);
    expect(after.user.accounts).toEqual([{ password: "kept-hash-admin" }]);
    expect(after.accessLogs).toEqual([
      { endedAt: expect.any(Date), endReason: "REVOKED" },
      { endedAt: expect.any(Date), endReason: "REVOKED" },
    ]);
    const audit = await db.query(forUser(runbookSql("audit"), admin));
    expect(audit.rows.map((r) => r.action)).toEqual([
      "team.member.reset-2fa.break-glass",
    ]);
    expect(await state(bystander)).toEqual(bystanderBefore);
  });

  it.each(["staff", "banned"])(
    "refuses a %s account and changes nothing",
    async (tag) => {
      const staff = await lockedOutOperator(
        tag,
        tag === "staff" ? "STAFF" : "ADMIN",
      );
      if (tag === "banned") {
        await prisma.user.update({
          where: { id: staff.id },
          data: { banned: true },
        });
      }
      const before = await state(staff);

      await expect(
        db.query(forUser(runbookSql("reset"), staff)),
      ).rejects.toThrow("not an active ADMIN: nothing changed");
      await db.query("ROLLBACK");

      expect(await state(staff)).toEqual(before);
      expect(
        await prisma.opsActionLog.count({ where: { targetId: staff.id } }),
      ).toBe(0);
    },
  );
});
