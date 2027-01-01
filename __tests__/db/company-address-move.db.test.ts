/**
 * @vitest-environment node
 *
 * Moving the account of somebody who left an organisation off its address, on
 * Postgres, through the real doors.
 */
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import type { MemberStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/erasure-vendors-succeed";

const mail = vi.hoisted(() => [] as { to: string; text: string }[]);
/** Run after a sign-in has checked its password and before it writes its session. */
const signIn = vi.hoisted(() => ({
  meanwhile: null as (() => Promise<unknown>) | null,
}));
// In a request of its own: the library would otherwise count it as part of the sign-in's.
const outside = AsyncResource.bind((run: () => Promise<unknown>) => run());
vi.mock("../../lib/sso/enforce-session", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/sso/enforce-session")
  >("../../lib/sso/enforce-session");
  return {
    ...actual,
    assertSsoSessionAllowed: async (
      ...args: Parameters<typeof actual.assertSsoSessionAllowed>
    ) => {
      const run = signIn.meanwhile;
      signIn.meanwhile = null;
      if (run) await outside(run);
      return actual.assertSsoSessionAllowed(...args);
    },
  };
});
vi.mock("../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("./harness-signed-in")>(
      "./harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("./harness-signed-in")>(
      "./harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../lib/compliance/erasure/notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/compliance/erasure/notices")
  >("../../lib/compliance/erasure/notices")),
  sendNotice: async (
    notice: { message: { to: string; subject: string; text?: string } } | null,
  ) => {
    if (!notice) return;
    const { to, subject, text } = notice.message;
    mail.push({ to, text: `${subject}\n${text ?? ""}` });
  },
}));
vi.mock("../../lib/novu/service", () => ({
  notifyAccountSecurityNotice: async () => [],
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: async () => undefined,
}));

import { NextRequest } from "next/server";
import { POST as sendCode } from "../../app/api/admin/users/[userId]/company-address/code/route";
import { POST as move } from "../../app/api/admin/users/[userId]/company-address/move/route";
import {
  ADDRESS_MOVE_ACTION,
  addressMovesOf,
} from "../../lib/auth/company-address-record";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import prisma from "../../lib/prisma";
import { pruneAuditLogs } from "../../scripts/cleanup/prune-audit-logs";
import { signInAs } from "./harness-operator";
import { seedUser } from "./seed";

const DAY = 86_400_000;
const CHECKED = {
  reason: "Asked in case FAM-1",
  facts: ["last-booking-date", "invoice-number"],
  videoCallMade: true,
};
const call = (door: typeof sendCode, userId: string, body: object) =>
  door(
    new NextRequest("http://localhost/api", {
      method: "POST",
      body: JSON.stringify({ ...CHECKED, ...body }),
    }),
    { params: Promise.resolve({ userId }) },
  );
const answer = async (res: Response) => ({
  status: res.status,
  code: (await res.json()).code,
});
const codeSentTo = (to: string) =>
  /code is (\d{6})/.exec(mail.findLast((m) => m.to === to)?.text ?? "")?.[1] ??
  "";
const personal = () => `priya-${randomUUID()}@home.example`;
const emailOf = async (id: string) =>
  (await prisma.user.findUniqueOrThrow({ where: { id } })).email;
const moveRows = (userId: string) =>
  prisma.opsActionLog.findMany({
    where: { targetId: userId, action: ADDRESS_MOVE_ACTION },
  });

let organizationId: string;
let userId: string;
let oldEmail: string;
let next: string;

async function organisation() {
  const domain = `${randomUUID()}.example`;
  const { id } = await prisma.organization.create({
    data: { name: "Acme", slug: `acme-${randomUUID()}` },
  });
  await prisma.orgDomainClaim.create({
    data: {
      organizationId: id,
      domain,
      verificationToken: randomUUID(),
      verifiedAt: new Date(),
    },
  });
  return { id, domain };
}
const setMembership = (status: MemberStatus) =>
  prisma.orgMembership.updateMany({
    where: { userId, organizationId },
    data: { status },
  });
/** Sends the code and moves the account with it. */
async function moveTo(to: string) {
  expect((await call(sendCode, userId, { email: to })).status).toBe(200);
  return call(move, userId, { email: to, code: codeSentTo(to) });
}

beforeEach(async () => {
  mail.length = 0;
  await signInAs("ADMIN");
  const acme = await organisation();
  organizationId = acme.id;
  oldEmail = `priya@${acme.domain}`;
  next = personal();
  userId = randomUUID();
  await prisma.user.create({
    data: {
      id: userId,
      email: oldEmail,
      name: "Priya Anderson",
      emailVerified: true,
      onboardingCompleted: true,
      accounts: {
        create: ["credential", "google", `idp-${randomUUID()}`].map(
          (providerId) => ({ providerId, accountId: randomUUID() }),
        ),
      },
      sessions: {
        create: {
          token: randomUUID(),
          expiresAt: new Date(Date.now() + DAY),
        },
      },
      orgMemberships: {
        create: { organizationId, role: "MANAGER", status: "REMOVED" },
      },
    },
  });
});

describe("moving away", () => {
  it("moves the account, removes every way in and older links, and offers no undo", async () => {
    await prisma.verification.create({
      data: {
        identifier: randomUUID(),
        value: `${userId}:earlier@old.example`,
        expiresAt: new Date(Date.now() + DAY),
      },
    });

    expect((await moveTo(next)).status).toBe(200);

    expect(await emailOf(userId)).toBe(next);
    const where = { userId };
    expect(await prisma.session.count({ where })).toBe(0);
    expect(await prisma.account.count({ where })).toBe(0);
    expect(
      await prisma.verification.count({
        where: { value: { startsWith: userId } },
      }),
    ).toBe(0);
  });

  it("ends a sign-in with the old password that is under way", async () => {
    const password = "correct-horse-battery-1";
    await prisma.account.updateMany({
      where: { userId, providerId: "credential" },
      data: {
        accountId: userId,
        password: await bcrypt.hash(password, 4),
      },
    });
    const { auth } = await import("../../lib/auth");
    const logIn = () =>
      auth.handler(
        new Request("http://localhost:3000/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
          },
          body: JSON.stringify({ email: oldEmail, password }),
        }),
      );
    expect((await logIn()).status).toBe(200);

    let moved: number | undefined;
    signIn.meanwhile = async () => {
      moved = (await moveTo(next)).status;
    };
    expect(await answer(await logIn())).toEqual({
      status: 401,
      code: "SIGN_IN_ENDED",
    });
    expect(moved).toBe(200);
    expect(await emailOf(userId)).toBe(next);
    expect(await prisma.session.count({ where: { userId } })).toBe(0);
  });

  it("names neither the account nor its person in the code mail, and no address in either log", async () => {
    await moveTo(next);

    const [code] = mail;
    expect(code.to).toBe(next);
    expect(code.text).not.toMatch(/priya anderson/i);
    expect(code.text).not.toContain(oldEmail);

    const old = await prisma.emailOutbox.findMany({
      where: { recipient: oldEmail },
    });
    expect(old).toMatchObject([{ emailType: "EMAIL_REPLACED" }]);
    expect(JSON.stringify(old)).not.toContain(next);

    const logs = JSON.stringify([
      await prisma.opsActionLog.findMany({ where: { targetId: userId } }),
      await prisma.orgAuditLog.findMany({ where: { organizationId } }),
    ]);
    expect(logs).toContain("MEMBER_ADDRESS_MOVED");
    expect(logs).not.toContain(oldEmail);
    expect(logs).not.toContain(next);
    expect(await addressMovesOf(userId)).toMatchObject([{ back: false }]);
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["an active member", () => setMembership("ACTIVE"), "MEMBERSHIP_NOT_ENDED"],
    [
      "a suspended member",
      () => setMembership("SUSPENDED"),
      "MEMBERSHIP_NOT_ENDED",
    ],
    [
      "somebody never a member",
      () => prisma.orgMembership.deleteMany({ where: { userId } }),
      "MEMBERSHIP_NOT_ENDED",
    ],
    [
      "an address no organisation owns",
      () => prisma.orgDomainClaim.deleteMany({ where: { organizationId } }),
      "NOT_A_COMPANY_ADDRESS",
    ],
    [
      "a new address of another organisation",
      async () => {
        next = `priya@${(await organisation()).domain}`;
      },
      "NEW_ADDRESS_IS_COMPANY",
    ],
    [
      "a new address somebody verified",
      async () => {
        const other = await seedUser();
        await prisma.user.update({
          where: { id: other.userId },
          data: { emailVerified: true },
        });
        next = await emailOf(other.userId);
      },
      "EMAIL_TAKEN",
    ],
    [
      "an open erasure request",
      () => prisma.erasureRequest.create({ data: { userId } }),
      "ERASURE_ALREADY_OPEN",
    ],
    [
      "a colleague",
      () =>
        prisma.user.update({ where: { id: userId }, data: { role: "STAFF" } }),
      "STAFF_ACCOUNT",
    ],
  ])("is refused for %s, with no mail", async (_who, arrange, code) => {
    await arrange();
    const res = await call(sendCode, userId, { email: next });
    expect(await answer(res)).toMatchObject({ code });
    expect(mail).toEqual([]);
    expect(await emailOf(userId)).toBe(oldEmail);
  });

  it("needs two facts and a video call at both doors, and an admin", async () => {
    await call(sendCode, userId, { email: next });
    const code = codeSentTo(next);
    for (const unchecked of [
      { facts: ["booked-with", "booked-with"] },
      { videoCallMade: false },
    ]) {
      for (const door of [sendCode, move]) {
        const body = { email: next, ...unchecked };
        const res = await call(door, userId, {
          ...body,
          ...(door === move ? { code } : {}),
        });
        expect(await answer(res)).toEqual({
          status: 400,
          code: "IDENTITY_NOT_CHECKED",
        });
      }
    }
    await signInAs("STAFF");
    expect((await call(sendCode, userId, { email: next })).status).toBe(403);
    expect((await call(move, userId, { email: next, code })).status).toBe(403);
    expect(await emailOf(userId)).toBe(oldEmail);
  });
});

describe("the code", () => {
  const refused = { status: 400, code: "MOVE_CODE_WRONG" };

  it("stops after five wrong tries, and works for the address it was sent to only", async () => {
    await call(sendCode, userId, { email: next });
    const code = codeSentTo(next);
    const wrong = code === "000000" ? "111111" : "000000";
    const tries = [
      { email: personal(), code },
      ...Array.from({ length: 4 }, () => ({ email: next, code: wrong })),
      { email: next, code },
    ];
    for (const body of tries) {
      expect(await answer(await call(move, userId, body))).toEqual(refused);
    }
    expect(await emailOf(userId)).toBe(oldEmail);
  });

  it("moves the account once when it is entered twice at the same moment", async () => {
    await call(sendCode, userId, { email: next });
    const body = { email: next, code: codeSentTo(next) };
    const answers = await Promise.all([
      call(move, userId, body),
      call(move, userId, body),
    ]);
    expect(answers.filter((a) => a.ok)).toHaveLength(1);
    expect(await moveRows(userId)).toHaveLength(1);
  });

  it("ends when the membership comes back, also when it ends again", async () => {
    await call(sendCode, userId, { email: next });
    const body = { email: next, code: codeSentTo(next) };
    await setMembership("ACTIVE");
    expect(await answer(await call(move, userId, body))).toMatchObject({
      code: "MEMBERSHIP_NOT_ENDED",
    });
    await setMembership("REMOVED");
    expect(await answer(await call(move, userId, body))).toEqual(refused);
  });

  it("ends when the account's address changes meanwhile", async () => {
    await call(sendCode, userId, { email: next });
    const changed = oldEmail.replace("priya", "p.anderson");
    await prisma.user.update({
      where: { id: userId },
      data: { email: changed },
    });
    const body = { email: next, code: codeSentTo(next) };
    expect(await answer(await call(move, userId, body))).toEqual(refused);
    expect(await emailOf(userId)).toBe(changed);
  });
});

describe("moving back", () => {
  it("goes to exactly the old address, once, and tells the address it leaves", async () => {
    await moveTo(next);
    const colleague = oldEmail.replace("priya", "ravi");
    expect(
      await answer(await call(sendCode, userId, { email: colleague })),
    ).toMatchObject({ code: "NOT_A_COMPANY_ADDRESS" });

    expect((await moveTo(oldEmail)).status).toBe(200);

    expect(await emailOf(userId)).toBe(oldEmail);
    expect(await addressMovesOf(userId)).toMatchObject([
      { back: true },
      { back: false },
    ]);
    expect(
      await prisma.emailOutbox.count({
        where: { recipient: next, emailType: "EMAIL_REPLACED" },
      }),
    ).toBe(1);
  });

  it("is refused once the person belongs to the organisation again, at both doors", async () => {
    await moveTo(next);
    const sendBack = () => call(sendCode, userId, { email: oldEmail });
    expect((await sendBack()).status).toBe(200);
    const code = codeSentTo(oldEmail);
    const moveBack = () => call(move, userId, { email: oldEmail, code });

    for (const status of ["ACTIVE", "SUSPENDED"] as const) {
      await setMembership(status);
      for (const door of [sendBack, moveBack]) {
        expect(await answer(await door())).toMatchObject({
          code: "MEMBERSHIP_NOT_ENDED",
        });
      }
    }
    // The code was for the membership as it had ended before.
    await setMembership("REMOVED");
    expect(await answer(await moveBack())).toMatchObject({
      code: "MOVE_CODE_WRONG",
    });
    expect(await emailOf(userId)).toBe(next);
    expect((await moveTo(oldEmail)).status).toBe(200);
  });
});

it("keeps the log row as long as the account, and forgets the address at erasure", async () => {
  const long = new Date(Date.now() - 3 * 365 * DAY);
  const { id } = await prisma.opsActionLog.create({
    data: {
      actorRole: "ADMIN",
      surface: "compliance.manage",
      action: ADDRESS_MOVE_ACTION,
      targetKind: "User",
      targetId: userId,
      reason: "Moved long ago",
      after: { kind: "away", organizationId, oldAddressHash: "abc" },
      createdAt: long,
    },
  });
  const pruned = async () => {
    await pruneAuditLogs({ limit: 500 });
    return (await prisma.opsActionLog.count({ where: { id } })) === 0;
  };
  expect(await pruned()).toBe(false);

  await scrubUser(prisma, userId);
  expect(
    (await prisma.opsActionLog.findUniqueOrThrow({ where: { id } })).after,
  ).toMatchObject({ oldAddressHash: null });
  expect(await pruned()).toBe(true);
});
