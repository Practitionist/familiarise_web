/**
 * @vitest-environment node
 *
 * A change of email and its undo, on Postgres. Stubs: the code and link mail,
 * the bell, and the task runner, which keeps what runs after the answer.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = "test-secret-that-is-at-least-32-characters";
  return {
    tasks: [] as (() => unknown)[],
    mail: [] as { kind: string; email: string; secret: string }[],
    notices: [] as { userId: string; event: SecurityEvent }[],
  };
});
vi.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: (task: () => unknown) => {
    world.tasks.push(task);
    return Promise.resolve();
  },
}));
vi.mock("../../lib/email", () => ({
  stageEmailChangeCodeEmail: async (m: { email: string; code: string }) => {
    world.mail.push({ kind: "code", email: m.email, secret: m.code });
    return null;
  },
  stageEmailChangeUndoEmail: async (m: { email: string; token: string }) => {
    world.mail.push({ kind: "undo", email: m.email, secret: m.token });
    return null;
  },
  attemptStagedEmail: async () => undefined,
}));
vi.mock("../../lib/auth/stage-security-event", async () => {
  const { stageSecurityEvent } = await vi.importActual<
    typeof import("../../lib/auth/stage-security-event")
  >("../../lib/auth/stage-security-event");
  return {
    stageSecurityEvent: (tx: Tx, userId: string, event: SecurityEvent) => {
      world.notices.push({ userId, event });
      return stageSecurityEvent(tx, userId, event);
    },
  };
});
vi.mock("../../lib/novu/service", () => ({
  notifyAccountSecurityNotice: async () => [],
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: async () => undefined,
}));

import type { Prisma } from "@prisma/client";
import type { SecurityEvent } from "../../lib/auth/security-email";
import type { Tx } from "../../lib/prisma";
import "../fixtures/erasure-vendors-succeed";
import {
  confirmEmailChange,
  requestEmailChange,
  requestEmailChangeUndo,
  undoEmailChange,
} from "../../lib/auth/email-change";
import {
  keepAccountByLink,
  openErasureForPerson,
  sendExportLink,
  takeExportLink,
} from "../../lib/compliance/locked-out-rights";
import { scrubMailFootprintTx } from "../../lib/compliance/erasure/mail-footprint";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import prisma from "../../lib/prisma";
import { openDuringErasure } from "./erasure-harness";

const DAY = 86_400_000;
const address = (name: string) => `${name}-${randomUUID()}@example.com`;

async function account(over: Partial<Prisma.UserCreateInput> = {}) {
  const id = randomUUID();
  const user = await prisma.user.create({
    data: {
      id,
      email: address("old"),
      name: "Asha Rao",
      emailVerified: true,
      accounts: {
        create: { accountId: id, providerId: "credential", password: "hash" },
      },
      sessions: {
        create: {
          token: randomUUID(),
          expiresAt: new Date(Date.now() + DAY),
        },
      },
      ...over,
    },
  });
  return { id, email: user.email };
}

const emailOf = async (id: string) =>
  (await prisma.user.findUniqueOrThrow({ where: { id } })).email;
const rowsOf = (id: string) =>
  prisma.verification.count({ where: { value: { startsWith: id } } });
async function runTasks() {
  while (world.tasks.length) await world.tasks.shift()?.();
}
const secret = (kind: string, email: string) =>
  world.mail.findLast((m) => m.kind === kind && m.email === email)?.secret ??
  "";

async function ask(id: string, email: string) {
  const refusal = await requestEmailChange(id, email);
  await runTasks();
  return refusal ?? secret("code", email);
}
async function change(id: string, email: string) {
  expect(await confirmEmailChange(id, await ask(id, email))).toBeNull();
}
async function undoAt(email: string) {
  requestEmailChangeUndo(email);
  await runTasks();
  return undoEmailChange(secret("undo", email));
}

beforeEach(() => {
  world.tasks.length = 0;
  world.mail.length = 0;
  world.notices.length = 0;
});

describe("asking for a change", () => {
  it("answers an address that has an account like any other, and mails it nothing", async () => {
    const { id } = await account();
    const holder = await account();

    expect(await requestEmailChange(id, holder.email)).toBeNull();
    await runTasks();

    expect(world.mail).toEqual([]);
    expect(await rowsOf(id)).toBe(1);
  });

  it("refuses staff, the same address, an SSO account and a domain an organisation has verified", async () => {
    const staff = await account({ role: "STAFF" });
    expect(await ask(staff.id, address("new"))).toBe("STAFF_EMAIL");

    const person = await account();
    expect(await ask(person.id, person.email)).toBe("EMAIL_UNCHANGED");

    const sso = await account({
      accounts: {
        create: { accountId: "sub", providerId: `idp-${randomUUID()}` },
      },
    });
    expect(await ask(sso.id, address("new"))).toBe("SSO_MANAGED_EMAIL");

    const domain = `${randomUUID()}.example`;
    const organization = await prisma.organization.create({
      data: { name: "Claimed", slug: `claimed-${randomUUID()}` },
    });
    await prisma.orgDomainClaim.create({
      data: {
        organizationId: organization.id,
        domain,
        verificationToken: randomUUID(),
        verifiedAt: new Date(),
      },
    });
    expect(await ask(person.id, `asha@${domain}`)).toBe("SSO_MANAGED_EMAIL");
    const member = await account({ email: `ravi@${domain}` });
    expect(await ask(member.id, address("new"))).toBe("SSO_MANAGED_EMAIL");
    expect(world.mail).toEqual([]);
  });

  it("keeps one request when two race: only the last code works", async () => {
    const { id } = await account();
    const [a, b] = [address("a"), address("b")];
    await Promise.all([requestEmailChange(id, a), requestEmailChange(id, b)]);
    await runTasks();
    const pending = await prisma.verification.findMany({
      where: { value: { startsWith: `${id}:` } },
    });
    expect(pending).toHaveLength(1);
    const [kept, dropped] = pending[0].value.endsWith(a) ? [a, b] : [b, a];

    expect(await confirmEmailChange(id, secret("code", dropped))).toBe(
      "INVALID_OTP",
    );
    expect(await confirmEmailChange(id, secret("code", kept))).toBeNull();
    expect(await emailOf(id)).toBe(kept);
  });
});

describe("confirming", () => {
  it("moves the account, ends every session and tells the old address durably", async () => {
    const { id, email } = await account({ emailVerified: true });
    await prisma.verification.create({
      data: {
        identifier: randomUUID(),
        value: id,
        expiresAt: new Date(Date.now() + DAY),
      },
    });
    const next = address("new");
    await change(id, next);

    expect(await emailOf(id)).toBe(next);
    expect(await prisma.session.count({ where: { userId: id } })).toBe(0);
    // An earlier reset link is gone; only the record that allows the undo is left.
    expect(await rowsOf(id)).toBe(1);
    const mail = await prisma.emailOutbox.findMany({
      where: { entityRef: `user:${id}` },
      select: { recipient: true, emailType: true, deliveryUserId: true },
      orderBy: { emailType: "asc" },
    });
    expect(mail).toEqual([
      { recipient: email, emailType: "EMAIL_REPLACED", deliveryUserId: null },
      { recipient: next, emailType: "SECURITY_EVENT", deliveryUserId: id },
    ]);
  });

  it("spends a code once, when two confirmations race", async () => {
    const { id } = await account();
    const code = await ask(id, address("new"));
    const answers = await Promise.all([
      confirmEmailChange(id, code),
      confirmEmailChange(id, code),
    ]);
    expect(answers.sort()).toEqual(["OTP_EXPIRED", null].sort());
    expect(
      await prisma.emailOutbox.count({
        where: { entityRef: `user:${id}`, emailType: "EMAIL_REPLACED" },
      }),
    ).toBe(1);
  });

  it("stops after 5 wrong codes, the right one included", async () => {
    const { id, email } = await account();
    const code = await ask(id, address("new"));
    const wrong = code === "000000" ? "111111" : "000000";
    const answers = [];
    for (let i = 0; i < 5; i++)
      answers.push(await confirmEmailChange(id, wrong));
    expect(answers).toEqual([
      ...Array(4).fill("INVALID_OTP"),
      "TOO_MANY_ATTEMPTS",
    ]);
    expect(await confirmEmailChange(id, code)).toBe("TOO_MANY_ATTEMPTS");
    expect(await emailOf(id)).toBe(email);
  });

  it("refuses an expired code", async () => {
    const { id } = await account();
    const code = await ask(id, address("new"));
    await prisma.verification.updateMany({
      where: { value: { startsWith: `${id}:` } },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    expect(await confirmEmailChange(id, code)).toBe("OTP_EXPIRED");
  });

  it("changes nothing when the address was taken since the request", async () => {
    const { id, email } = await account();
    const next = address("new");
    const code = await ask(id, next);
    await account({ email: next });

    expect(await confirmEmailChange(id, code)).toBe("EMAIL_TAKEN");
    expect(await emailOf(id)).toBe(email);
    expect(await prisma.session.count({ where: { userId: id } })).toBe(1);
    expect(
      await prisma.emailOutbox.count({ where: { entityRef: `user:${id}` } }),
    ).toBe(0);
  });

  it("takes an address held only by a sign-up nobody verified", async () => {
    const { id } = await account();
    const next = address("new");
    const squatter = await account({ email: next, emailVerified: false });
    await change(id, next);
    expect(await prisma.user.count({ where: { id: squatter.id } })).toBe(0);
  });

  it("moves the account's newsletter, unless the new address made its own choice", async () => {
    const subscribed = (email: string, userId: string) =>
      prisma.newsletterMailingListMember.create({
        data: { email, userId, status: "SUBSCRIBED" },
      });
    const mover = await account();
    const row = await subscribed(mover.email, mover.id);
    const next = address("new");
    await change(mover.id, next);
    expect(
      await prisma.newsletterMailingListMember.findUnique({
        where: { id: row.id },
      }),
    ).toMatchObject({ email: next, status: "SUBSCRIBED" });

    const other = await account();
    const old = await subscribed(other.email, other.id);
    const chosen = address("chosen");
    await prisma.newsletterMailingListMember.create({
      data: { email: chosen, status: "UNSUBSCRIBED" },
    });
    await change(other.id, chosen);
    const rows = await prisma.newsletterMailingListMember.findMany({
      where: { email: { in: [other.email, chosen] } },
    });
    expect(rows.map((r) => r.status)).toEqual(["UNSUBSCRIBED", "UNSUBSCRIBED"]);
    expect(rows.some((r) => r.id === old.id)).toBe(true);
  });
});

describe("undoing", () => {
  it("answers an address nothing left by mailing nothing", async () => {
    requestEmailChangeUndo(address("nobody"));
    await runTasks();
    expect(world.mail).toEqual([]);
  });

  it("gives the address back after a second change, and removes every way in", async () => {
    const { id, email } = await account();
    const [second, third] = [address("second"), address("third")];
    await change(id, second);
    await change(id, third);
    await prisma.account.create({
      data: { userId: id, providerId: "google", accountId: randomUUID() },
    });
    await prisma.session.create({
      data: {
        userId: id,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + DAY),
      },
    });

    expect(await undoAt(email)).toBeNull();

    expect(await emailOf(id)).toBe(email);
    expect(await prisma.account.count({ where: { userId: id } })).toBe(0);
    expect(await prisma.session.count({ where: { userId: id } })).toBe(0);
    // The later change went with it, so the address in between can undo nothing.
    expect(await rowsOf(id)).toBe(0);
    expect(await undoAt(second)).toBe("UNDO_LINK_INVALID");
    expect(
      await prisma.emailOutbox.count({
        where: { recipient: third, emailType: "EMAIL_REPLACED" },
      }),
    ).toBe(1);
  });

  it("leaves the first change open when only the second is undone", async () => {
    const { id, email } = await account();
    const second = address("second");
    await change(id, second);
    await change(id, address("third"));

    expect(await undoAt(second)).toBeNull();
    expect(await emailOf(id)).toBe(second);
    expect(await undoAt(email)).toBeNull();
    expect(await emailOf(id)).toBe(email);
  });

  it("keeps a link working as long as the undo, and mails no more past the daily limit", async () => {
    const { id, email } = await account();
    await change(id, address("new"));
    const [record] = await prisma.verification.findMany({
      where: { value: { startsWith: `${id}:` } },
    });
    for (let i = 0; i < 6; i++) requestEmailChangeUndo(email);
    await runTasks();

    const links = await prisma.verification.findMany({
      where: { value: `${id}:${record.id}` },
    });
    expect(links).toHaveLength(5);
    expect(links.map((l) => l.expiresAt)).toEqual(
      Array(5).fill(record.expiresAt),
    );
    expect(await undoEmailChange(secret("undo", email))).toBeNull();
  });

  it("uses a link once and only within the 7 days", async () => {
    const { id, email } = await account();
    await change(id, address("new"));
    requestEmailChangeUndo(email);
    await runTasks();
    const token = secret("undo", email);
    const answers = await Promise.all([
      undoEmailChange(token),
      undoEmailChange(token),
    ]);
    expect(answers.filter((a) => a === null)).toHaveLength(1);

    const late = await account();
    await change(late.id, address("new"));
    await prisma.verification.updateMany({
      where: { value: { startsWith: `${late.id}:` } },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    expect(await undoAt(late.email)).toBe("UNDO_LINK_INVALID");
  });

  it("takes the old address back from a sign-up nobody verified", async () => {
    const { id, email } = await account();
    await change(id, address("new"));
    const squatter = await account({ email, emailVerified: false });

    expect(await undoAt(email)).toBeNull();
    expect(await emailOf(id)).toBe(email);
    expect(await prisma.user.count({ where: { id: squatter.id } })).toBe(0);
  });

  it("changes nothing when another account has the old address", async () => {
    const { id, email } = await account();
    const next = address("new");
    await change(id, next);
    await account({ email });

    expect(await undoAt(email)).toBe("EMAIL_TAKEN");
    expect(await emailOf(id)).toBe(next);
    expect(await prisma.account.count({ where: { userId: id } })).toBe(1);
  });
});

describe("erasure after a change", () => {
  it("removes the earlier address from the codes, links and mail", async () => {
    const { id, email } = await account();
    await change(id, address("new"));
    await scrubUser(prisma, id);

    expect(await rowsOf(id)).toBe(0);
    expect(
      await prisma.emailOutbox.count({ where: { recipient: email } }),
    ).toBe(0);
    expect(await undoAt(email)).toBe("UNDO_LINK_INVALID");
  });

  it.each(["code", "undo"])(
    "stops a %s that was about to be mailed",
    async (kind) => {
      const { id, email } = await account();
      await change(id, address("new"));
      await prisma.session.create({
        data: {
          userId: id,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + DAY),
        },
      });
      if (kind === "undo") requestEmailChangeUndo(email);
      else await requestEmailChange(id, address("next"));
      world.mail.length = 0;

      await openDuringErasure(id, runTasks);

      expect(world.mail).toEqual([]);
      expect(await rowsOf(id)).toBe(0);
    },
  );

  it("scrubs mail an account sent to an address it never took", async () => {
    const { id, email } = await account();
    const typed = address("typed");
    await prisma.emailOutbox.create({
      data: {
        emailType: "EMAIL_CHANGE_CODE",
        recipient: typed,
        fromAddress: "security@example.com",
        subject: "Confirm",
        htmlBody: "x",
        entityRef: `user:${id}`,
      },
    });
    await prisma.$transaction((tx) =>
      scrubMailFootprintTx(tx, { userId: id, email }),
    );
    expect(
      await prisma.emailOutbox.count({ where: { recipient: typed } }),
    ).toBe(0);
  });
});

describe("links mailed for a privacy request", () => {
  const tokenOf = (notice: { message: { text?: string } } | null) =>
    /#token=([\w-]+)/.exec(notice?.message.text ?? "")?.[1] ?? "";
  const exportLink = async (id: string) =>
    tokenOf(await prisma.$transaction((tx) => sendExportLink(tx, id)));

  it("opens no copy of the data once the account has another address", async () => {
    const { id } = await account();
    const [beforeChange, control] = [await exportLink(id), await account()];
    await change(id, address("new"));
    expect(await takeExportLink(beforeChange)).toBeNull();
    expect(await takeExportLink(await exportLink(control.id))).toBe(control.id);
  });

  it("ends the link the replaced address got when the change is undone", async () => {
    const { id, email } = await account();
    await change(id, address("new"));
    const toTheNewAddress = await exportLink(id);
    expect(await undoAt(email)).toBeNull();
    expect(await takeExportLink(toTheNewAddress)).toBeNull();
  });

  it("still keeps the account by the link its first address got, after a change and its undo", async () => {
    const { id: openedById } = await account({ role: "ADMIN" });
    for (const undone of [false, true]) {
      const { id, email } = await account();
      const { notice } = await prisma.$transaction((tx) =>
        openErasureForPerson(tx, {
          userId: id,
          openedById,
          identity: { by: "code" },
        }),
      );
      await change(id, address("new"));
      if (undone) expect(await undoAt(email)).toBeNull();
      expect(await keepAccountByLink(tokenOf(notice))).not.toBeNull();
      expect(
        await prisma.erasureRequest.findMany({ where: { userId: id } }),
      ).toMatchObject([{ status: "WITHDRAWN" }]);
    }
  });
});

describe("an erasure request when the change is undone", () => {
  const toldOwner = (id: string) =>
    world.notices.findLast((n) => n.userId === id)?.event;
  const open = async (id: string) => {
    const { id: openedById } = await account({ role: "ADMIN" });
    return prisma.$transaction((tx) =>
      openErasureForPerson(tx, {
        userId: id,
        openedById,
        identity: { by: "code" },
      }),
    );
  };
  const requests = (id: string) =>
    prisma.erasureRequest.findMany({ where: { userId: id } });

  it("is withdrawn when it was opened since, and the owner is told", async () => {
    const { id, email } = await account();
    await change(id, address("new"));
    const request = await open(id);

    expect(await undoAt(email)).toBeNull();

    expect(await requests(id)).toMatchObject([{ status: "WITHDRAWN" }]);
    const [opening] = await prisma.emailOutbox.findMany({
      where: { entityRef: `erasure:${request.id}` },
    });
    expect(opening.status).toBe("DEAD_LETTER");
    expect(JSON.stringify(opening)).not.toContain("keep-account");
    expect(toldOwner(id)).toEqual({
      kind: "email-change-undone",
      erasure: "stopped",
    });
  });

  it("stays when it was opened before the change", async () => {
    const { id, email } = await account();
    await open(id);
    await change(id, address("new"));

    expect(await undoAt(email)).toBeNull();

    expect(await requests(id)).toMatchObject([{ status: "PENDING" }]);
    expect(toldOwner(id)).toEqual({
      kind: "email-change-undone",
      erasure: "none",
    });
  });

  it("cannot be stopped once started, and the undo says so", async () => {
    const { id, email } = await account();
    await change(id, address("new"));
    const request = await open(id);
    await prisma.erasureRequest.update({
      where: { id: request.id },
      data: { status: "IN_PROGRESS" },
    });

    expect(await undoAt(email)).toEqual({ erasureUnderWay: true });

    expect(await emailOf(id)).toBe(email);
    expect(await requests(id)).toMatchObject([{ status: "IN_PROGRESS" }]);
    expect(toldOwner(id)).toEqual({
      kind: "email-change-undone",
      erasure: "under-way",
    });
  });
});
