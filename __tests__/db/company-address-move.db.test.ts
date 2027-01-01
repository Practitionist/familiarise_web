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
  MOVE_OBJECTED_ACTION,
  addressMovesOf,
} from "../../lib/auth/company-address-record";
import {
  addressCheckOf,
  usableFactsOf,
} from "../../lib/backoffice/identity-check";
import { POST as keepAddress } from "../../app/api/privacy/keep-address/route";
import { moveRequestShown } from "../../lib/auth/company-address-wait";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import prisma from "../../lib/prisma";
import { pruneAuditLogs } from "../../scripts/cleanup/prune-audit-logs";
import { seedHost } from "./booking/harness";
import { seedClassUnderWay } from "./booking/harness-class-series";
import { paidSeat, UNIT } from "./booking/harness-sold-seats";
import { signInAs } from "./harness-operator";
import { seedUser } from "./seed";

const DAY = 86_400_000;
const CHECKED = {
  reason: "Asked in case FAM-1",
  facts: ["last-payment-date", "last-payment-amount"],
  videoCallMade: true,
};
const factsOf = async (id: string) =>
  (
    await usableFactsOf(
      prisma,
      await prisma.user.findUniqueOrThrow({
        where: { id },
        select: { id: true, email: true },
      }),
    )
  ).kinds;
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
const personal = () => `priya@${randomUUID()}.example`;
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
/** A payment of the person; `organisation` funded or sold it, or none did. */
const pay = (
  organisation: { organizationId?: string; hostOrganizationId?: string } = {},
) =>
  prisma.payment.create({
    data: {
      userId,
      amountPaise: BigInt(50_000),
      originalAmountPaise: BigInt(50_000),
      paymentMethod: "CARD",
      paymentIntent: `order_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      legs: { create: { source: "CARD", amountPaise: BigInt(50_000) } },
      ...organisation,
    },
  });
/** Sends the code and moves the account with it. */
async function moveTo(to: string) {
  expect((await call(sendCode, userId, { email: to })).status).toBe(200);
  return call(move, userId, { email: to, code: codeSentTo(to) });
}
/** The mail about the open move left us `days` ago, or never did. */
async function warned(days: number | null, status: "SENT" | "FAILED" = "SENT") {
  const mail = await prisma.emailOutbox.findFirstOrThrow({
    where: {
      emailType: "ADDRESS_MOVE_ASKED",
      recipient: await emailOf(userId),
      htmlBody: { contains: "#token=" },
    },
    orderBy: { createdAt: "desc" },
  });
  await prisma.emailOutbox.update({
    where: { id: mail.id },
    data: {
      status,
      sentAt: days === null ? null : new Date(Date.now() - days * DAY),
      resendId: days === null ? null : `re_${mail.id}`,
    },
  });
  return mail;
}
/** Moves an account that already moved once: asks, waits and then moves. */
async function moveAgainTo(to: string) {
  const asked = await call(sendCode, userId, { email: to });
  expect(await asked.json()).toHaveProperty("waitsUntil");
  await warned(8);
  return moveTo(to);
}
const objectionToken = () =>
  /keep-address#token=([\w-]+)/.exec(mail.at(-1)?.text ?? "")?.[1] ?? "";
const object = (token: string) =>
  keepAddress(
    new NextRequest("http://localhost/api/privacy/keep-address", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  );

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
  await pay();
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
    expect(await addressMovesOf(userId)).toMatchObject([{ kind: "away" }]);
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

  it("counts only facts about bookings and payments without an organisation, at both doors", async () => {
    await call(sendCode, userId, { email: next });
    const code = codeSentTo(next);
    const answers = async (facts: string[]) => [
      await answer(await call(sendCode, userId, { email: next, facts })),
      await answer(await call(move, userId, { email: next, code, facts })),
    ];
    const shared = { status: 400, code: "FACTS_DO_NOT_COUNT" };
    expect(await answers(["last-payment-date", "booked-with"])).toEqual([
      shared,
      shared,
    ]);

    await prisma.payment.updateMany({
      where: { userId },
      data: { organizationId },
    });
    await pay({ hostOrganizationId: organizationId });
    const none = { status: 409, code: "NO_USABLE_FACTS" };
    expect(await answers(CHECKED.facts)).toEqual([none, none]);
    expect(await emailOf(userId)).toBe(oldEmail);
  });

  it("doesn't count a booking an organisation funded or sells", async () => {
    const cls = await seedClassUnderWay(await seedHost(), {
      price: 8 * UNIT,
      sessions: 8,
      delivered: 2,
    });
    const { seatId } = await paidSeat(cls, UNIT, [3], 1, { userId });
    const booked = async () => (await factsOf(userId)).includes("booked-with");
    expect(await booked()).toBe(true);

    const seat = { where: { id: seatId } };
    await prisma.appointmentParticipant.update({
      ...seat,
      data: { organizationId },
    });
    expect(await booked()).toBe(false);
    await prisma.appointmentParticipant.update({
      ...seat,
      data: { organizationId: null },
    });
    await prisma.classPlan.updateMany({
      where: { classes: { some: { appointment: { id: cls.appointmentId } } } },
      data: { organizationId },
    });
    expect(await booked()).toBe(false);
  });

  it("counts an expert's sales and payouts without an organisation", async () => {
    const { userId: hostId, expertProfileId } = await seedHost();
    await prisma.user.update({
      where: { id: hostId },
      data: { email: oldEmail.replace("priya", "host") },
    });
    const sell = async (tag: { hostOrganizationId?: string } = {}) => {
      const { id: paymentId } = await pay(tag);
      await prisma.expertPayout.create({
        data: {
          expertProfileId,
          provider: "RAZORPAY",
          amountPaise: BigInt(40_000),
          status: "COMPLETED",
          method: "BANK_TRANSFER",
          idempotencyKey: `payout_${randomUUID()}`,
          earnings: {
            create: {
              expertProfileId,
              paymentId,
              grossAmountPaise: BigInt(50_000),
              platformFeePaise: BigInt(10_000),
              expertSharePaise: BigInt(40_000),
              status: "PAID",
            },
          },
        },
      });
    };
    await sell({ hostOrganizationId: organizationId });
    expect(await factsOf(hostId)).toEqual([]);
    await sell();
    expect(await factsOf(hostId)).toEqual([
      "last-sale-date",
      "last-sale-amount",
      "last-payout-date",
      "last-payout-amount",
    ]);
  });

  it("takes no reason with an email address in it, at either door", async () => {
    for (const door of [sendCode, move]) {
      const body = { email: next, code: "123456", reason: "Wrote a＠b.co" };
      const { code: _code, ...withoutCode } = body;
      const res = await call(door, userId, door === move ? body : withoutCode);
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain(
        "without an email address",
      );
    }
    expect(mail).toEqual([]);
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
    ).toMatchObject({ code: "NEW_ADDRESS_IS_COMPANY" });

    expect((await moveAgainTo(oldEmail)).status).toBe(200);

    expect(await emailOf(userId)).toBe(oldEmail);
    expect(await addressMovesOf(userId)).toMatchObject([
      { kind: "back" },
      { kind: "away" },
    ]);
    expect(
      await prisma.emailOutbox.count({
        where: { recipient: next, emailType: "EMAIL_REPLACED" },
      }),
    ).toBe(1);
  });

  it("goes on to the right person's address after a move to the wrong one, and can still go back", async () => {
    await moveTo(next);
    const right = personal();
    expect((await moveAgainTo(right)).status).toBe(200);

    expect(await emailOf(userId)).toBe(right);
    expect(await addressMovesOf(userId)).toMatchObject([
      { kind: "onward" },
      { kind: "away" },
    ]);
    expect(
      await prisma.emailOutbox.count({
        where: { recipient: next, emailType: "EMAIL_REPLACED" },
      }),
    ).toBe(1);
    // The organisation hears only about its own address.
    expect(
      await prisma.orgAuditLog.count({
        where: { organizationId, action: "MEMBER_ADDRESS_MOVED" },
      }),
    ).toBe(1);

    await setMembership("ACTIVE");
    expect(
      await answer(await call(sendCode, userId, { email: personal() })),
    ).toMatchObject({ code: "MEMBERSHIP_NOT_ENDED" });
    await setMembership("REMOVED");
    expect((await moveAgainTo(oldEmail)).status).toBe(200);
    expect(await emailOf(userId)).toBe(oldEmail);
  });

  it("says that a newer account on the company address has to be erased first", async () => {
    await moveTo(next);
    await prisma.user.create({
      data: { email: oldEmail, name: "Priya Anderson", emailVerified: true },
    });
    const res = await call(sendCode, userId, { email: oldEmail });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "EMAIL_TAKEN",
      error: expect.stringContaining("has to be erased"),
    });
  });

  it("is refused once the person belongs to the organisation again, at both doors", async () => {
    await moveTo(next);
    const sendBack = () => call(sendCode, userId, { email: oldEmail });
    await sendBack();
    await warned(8);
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
    expect((await moveAgainTo(oldEmail)).status).toBe(200);
  });
});

describe("the 7 days before a second move", () => {
  beforeEach(async () => {
    await moveTo(next);
    mail.length = 0;
  });

  it("gives a caller who knows the facts no code, and tells the current address", async () => {
    for (const to of [oldEmail, personal()]) {
      const res = await call(sendCode, userId, {
        email: to,
        replaceRequest: true,
      });
      expect(await res.json()).toMatchObject({
        waitsUntil: expect.any(String),
      });
      expect(codeSentTo(to)).toBe("");
      const told = mail.at(-1);
      expect(told?.to).toBe(next);
      expect(told?.text).not.toContain(to);
      expect(
        await answer(await call(move, userId, { email: to, code: "123456" })),
      ).toMatchObject({ code: "MOVE_CODE_WRONG" });
    }
    expect(await emailOf(userId)).toBe(next);
  });

  it("refuses the code and the move before the 7 days are over", async () => {
    const ask = () => call(sendCode, userId, { email: oldEmail });
    await ask();
    await warned(6);
    expect(await answer(await ask())).toEqual({
      status: 409,
      code: "MOVE_WAITING",
    });
    await warned(8);
    await ask();
    const code = codeSentTo(oldEmail);
    await warned(6);
    expect(
      await answer(await call(move, userId, { email: oldEmail, code })),
    ).toEqual({ status: 409, code: "MOVE_WAITING" });
    expect(await emailOf(userId)).toBe(next);
  });

  it("does not move while the mail to the current address has not left us, however long ago it was asked for", async () => {
    const ask = () => call(sendCode, userId, { email: oldEmail });
    await ask();
    await warned(8);
    await ask();
    const code = codeSentTo(oldEmail);
    for (const status of ["FAILED", "SENT"] as const) {
      const mailed = await warned(null, "FAILED");
      await prisma.emailOutbox.update({
        where: { id: mailed.id },
        data: {
          createdAt: new Date(Date.now() - 8 * DAY),
          lastError: status === "SENT" ? "suppressed:BOUNCE" : "timeout",
        },
      });
      expect(
        await answer(await call(move, userId, { email: oldEmail, code })),
      ).toEqual({
        status: 409,
        code: status === "SENT" ? "MOVE_HOLDER_UNREACHABLE" : "MOVE_WAITING",
      });
    }
    // An address that can't be reached stays refused; any other mail is sent once more.
    expect(await answer(await ask())).toMatchObject({
      code: "MOVE_HOLDER_UNREACHABLE",
    });
    const mailed = await warned(null, "FAILED");
    await prisma.emailOutbox.update({
      where: { id: mailed.id },
      data: { lastError: "timeout" },
    });
    mail.length = 0;
    expect(await (await ask()).json()).toHaveProperty("waitsUntil");
    expect(mail).toMatchObject([{ to: next }]);
    await warned(6);
    expect(await answer(await ask())).toMatchObject({ code: "MOVE_WAITING" });
    expect(await emailOf(userId)).toBe(next);
  });

  it("keeps an open request when another address is typed, until it is replaced", async () => {
    await call(sendCode, userId, { email: oldEmail });
    await warned(8);
    const other = { email: personal() };
    expect(await answer(await call(sendCode, userId, other))).toEqual({
      status: 409,
      code: "MOVE_OTHER_ADDRESS",
    });
    expect(await moveRequestShown(userId)).toMatchObject({ state: "ready" });

    const firstLink = objectionToken();
    const replaced = await call(sendCode, userId, {
      ...other,
      replaceRequest: true,
    });
    expect(await replaced.json()).toHaveProperty("waitsUntil");
    // The first mail's link stops the second request as well.
    expect((await object(firstLink)).status).toBe(200);
    expect(await moveRequestShown(userId)).toBeNull();
    expect(await answer(await call(sendCode, userId, other))).toMatchObject({
      code: "MOVE_OBJECTED",
    });
  });

  it("ends with the link in the mail, once, also after the code went out", async () => {
    await call(sendCode, userId, { email: oldEmail });
    const token = objectionToken();
    await warned(8);
    await call(sendCode, userId, { email: oldEmail });
    const code = codeSentTo(oldEmail);

    expect((await object(token)).status).toBe(200);
    expect((await object(token)).status).toBe(400);
    expect(await moveRequestShown(userId)).toBeNull();
    const objected = { status: 409, code: "MOVE_OBJECTED" };
    expect(
      await answer(await call(move, userId, { email: oldEmail, code })),
    ).toEqual(objected);

    // For good, also when nothing of the request is left.
    await prisma.verification.deleteMany({
      where: { value: { startsWith: `${userId}:` } },
    });
    const row = { targetId: userId, action: MOVE_OBJECTED_ACTION };
    for (const to of [oldEmail, personal()]) {
      expect(await answer(await call(sendCode, userId, { email: to }))).toEqual(
        objected,
      );
    }
    expect((await addressCheckOf(userId)).moveObjectedAt).toBeInstanceOf(Date);
    expect(await emailOf(userId)).toBe(next);

    const left = await prisma.opsActionLog.findFirstOrThrow({ where: row });
    expect(JSON.stringify(left)).not.toContain("@");
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      "the membership",
      async () => {
        await setMembership("ACTIVE");
        await setMembership("REMOVED");
      },
    ],
    [
      "the account's address",
      () =>
        prisma.user.update({
          where: { id: userId },
          data: { email: personal() },
        }),
    ],
  ])("starts again when %s changes meanwhile", async (_what, change) => {
    const ask = async () =>
      (await call(sendCode, userId, { email: oldEmail })).json();
    await ask();
    await warned(8);
    await change();
    expect(await ask()).toHaveProperty("waitsUntil");
    expect(codeSentTo(oldEmail)).toBe("");
  });

  it("leaves nothing of the request after the move", async () => {
    const right = personal();
    await moveAgainTo(right);
    expect(
      await prisma.verification.count({
        where: { value: { startsWith: `${userId}:` } },
      }),
    ).toBe(0);
  });

  it("goes on when the address became another organisation's the person never joined", async () => {
    await prisma.orgDomainClaim.create({
      data: {
        organizationId: (await organisation()).id,
        domain: next.split("@")[1],
        verificationToken: randomUUID(),
        verifiedAt: new Date(),
      },
    });
    const right = `priya-${randomUUID()}@right.example`;
    expect((await moveAgainTo(right)).status).toBe(200);
    expect(await emailOf(userId)).toBe(right);
  });
});

it.each([
  [
    "a move",
    ADDRESS_MOVE_ACTION,
    "oldAddressHash",
    (organizationId: string) => ({
      kind: "away",
      organizationId,
      oldAddressHash: "abc",
    }),
  ],
  [
    "a stopped move",
    MOVE_OBJECTED_ACTION,
    "standing",
    () => ({ standing: true }),
  ],
])(
  "keeps the log row of %s as long as the account, and clears it at erasure",
  async (_what, action, cleared, after) => {
    const long = new Date(Date.now() - 3 * 365 * DAY);
    const { id } = await prisma.opsActionLog.create({
      data: {
        actorRole: "ADMIN",
        surface: "compliance.manage",
        action,
        targetKind: "User",
        targetId: userId,
        reason: "Moved long ago",
        after: after(organizationId),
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
    ).toMatchObject({ [cleared]: null });
    expect(await pruned()).toBe(true);
  },
);
