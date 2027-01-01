/**
 * @vitest-environment node
 *
 * Privacy requests staff open for a person who cannot sign in, on Postgres,
 * through the real doors.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/erasure-vendors-succeed";

const mail = vi.hoisted(() => [] as { emailType: string; text: string }[]);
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
    notice: { emailType: string; message: { text?: string } } | null,
  ) => {
    if (notice) {
      mail.push({
        emailType: notice.emailType,
        text: notice.message.text ?? "",
      });
    }
  },
}));

import { NextRequest } from "next/server";
import { POST as sendCode } from "../../app/api/admin/users/[userId]/privacy/identity-code/route";
import { POST as openErasure } from "../../app/api/admin/users/[userId]/privacy/erasure-request/route";
import { POST as sendExport } from "../../app/api/admin/users/[userId]/privacy/export-link/route";
import { POST as download } from "../../app/api/privacy/export-link/route";
import { POST as keep } from "../../app/api/privacy/keep-account/route";
import { POST as process } from "../../app/api/admin/erasure-requests/[id]/process/route";
import { POST as reject } from "../../app/api/admin/erasure-requests/[id]/reject/route";
import { GET as listErasures } from "../../app/api/admin/erasure-requests/route";
import { eraseDueDormantAccount } from "../../lib/auth/dormant-accounts";
import { POST as decide } from "../../app/api/admin/users/[userId]/privacy/erasure-agreement/route";
import { POST as warnAgain } from "../../app/api/admin/users/[userId]/privacy/erasure-warning/route";
import { ErasureRequestClosedError } from "../../lib/compliance/erasure/request-completion";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import { ERASURE_WAIT_MS } from "../../lib/compliance/erasure/second-check";
import { openErasureForPerson } from "../../lib/compliance/locked-out-rights";
import { ADDRESS_MOVE_ACTION } from "../../lib/auth/company-address-record";
import prisma from "../../lib/prisma";
import { eraseRequest } from "../fixtures/erasure-door";
import { signInAs } from "./harness-operator";
import { seedUser } from "./seed";

const FACTS = ["last-payment-date", "last-payment-amount"];
const REASON = "Asked by phone, case FAM-1";
const post = (body: object) =>
  new NextRequest("http://localhost/api", {
    method: "POST",
    body: JSON.stringify(body),
  });
const call = (door: typeof sendCode, userId: string, body: object = {}) =>
  door(post({ reason: REASON, ...body }), {
    params: Promise.resolve({ userId }),
  });
const lastMail = (type: string) =>
  mail.findLast((m) => m.emailType === type)?.text ?? "";
const codeSent = () =>
  /code is (\d{6})/.exec(lastMail("PRIVACY_IDENTITY_CODE"))?.[1] ?? "";
const requestsOf = (userId: string) =>
  prisma.erasureRequest.findMany({ where: { userId } });

/** A payment of the person, which gives them two facts to name. */
const pay = (tag: { organizationId?: string } = {}) =>
  prisma.payment.create({
    data: {
      userId,
      ...tag,
      amountPaise: BigInt(50_000),
      originalAmountPaise: BigInt(50_000),
      paymentMethod: "CARD",
      paymentIntent: `order_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      legs: { create: { source: "CARD", amountPaise: BigInt(50_000) } },
    },
  });
const DAY = 86_400_000;
/** What became of the newest mail about the request: sent 8 days ago, returned, or stuck on our side. */
async function mailed(
  requestId: string,
  outcome: "sent" | "returned" | "failed",
) {
  const row = await prisma.emailOutbox.findFirstOrThrow({
    where: {
      entityRef: `erasure:${requestId}`,
      emailType: "ERASURE_REQUEST_RECEIVED",
    },
    orderBy: { createdAt: "desc" },
  });
  const sent = outcome === "sent";
  await prisma.emailOutbox.update({
    where: { id: row.id },
    data: {
      status: sent ? "SENT" : "FAILED",
      sentAt: sent ? new Date(Date.now() - 8 * DAY) : null,
      resendId: sent ? `re_${row.id}` : null,
      lastError: outcome === "returned" ? "suppressed:BOUNCE" : "timeout",
    },
  });
}
/** The 7 days are over and the mail had this outcome. */
async function afterWait(
  requestId: string,
  outcome: "sent" | "returned" | "failed" = "sent",
) {
  await prisma.erasureRequest.update({
    where: { id: requestId },
    data: { processAfter: new Date(Date.now() - 1) },
  });
  await mailed(requestId, outcome);
}
const erase = async (id: string) => {
  const res = await process(eraseRequest(id), {
    params: Promise.resolve({ id }),
  });
  return res.ok ? "erased" : (await res.json()).code;
};

let adminId: string;
let userId: string;
beforeEach(async () => {
  mail.length = 0;
  adminId = await signInAs("ADMIN");
  ({ userId } = await seedUser());
  await pay();
});

describe("opening an erasure", () => {
  it("takes the emailed code, waits 7 days, tells the account and records ids only", async () => {
    expect((await call(sendCode, userId)).status).toBe(200);
    const res = await call(openErasure, userId, {
      identity: "EMAIL_CODE",
      code: codeSent(),
    });
    expect(res.status).toBe(200);

    const [request] = await requestsOf(userId);
    expect(request).toMatchObject({
      status: "PENDING",
      openedById: adminId,
      openedByCleanUp: false,
    });
    expect(
      request.processAfter!.getTime() - request.requestedAt.getTime(),
    ).toBeGreaterThan(ERASURE_WAIT_MS - 60_000);
    expect(lastMail("ERASURE_REQUEST_RECEIVED")).toContain(
      "/auth/keep-account#token=",
    );

    const { email } = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const log = await prisma.opsActionLog.findMany({
      where: { targetId: request.id },
    });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: "erasure.open", reason: REASON });
    expect(JSON.stringify(log)).not.toContain(email);
  });

  it("cannot be processed before the 7 days are over, then can", async () => {
    await call(openErasure, userId, {
      identity: "FACTS_AND_CALL",
      facts: FACTS,
      videoCallMade: true,
    });
    const [{ id }] = await requestsOf(userId);
    const [logged] = await prisma.opsActionLog.findMany({
      where: { targetId: id },
    });
    expect(logged.after).toMatchObject({ facts: FACTS });
    const params = { params: Promise.resolve({ id }) };
    await mailed(id, "sent");

    const early = await process(eraseRequest(id), params);
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ code: "ERASURE_WAITING" });
    expect((await requestsOf(userId))[0].status).toBe("PENDING");

    await afterWait(id);
    expect((await process(eraseRequest(id), params)).ok).toBe(true);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).erasedAt,
    ).not.toBeNull();
  });

  it("refuses a wrong code five times, then the right one too", async () => {
    await call(sendCode, userId);
    const right = codeSent();
    const wrong = right === "000000" ? "111111" : "000000";
    for (const code of [...Array(5).fill(wrong), right]) {
      const res = await call(openErasure, userId, {
        identity: "EMAIL_CODE",
        code,
      });
      expect(res.status).toBe(400);
    }
    expect(await requestsOf(userId)).toEqual([]);
  });

  it("needs both the facts and the call without the mailbox", async () => {
    for (const checks of [
      {},
      { facts: FACTS },
      { facts: [FACTS[0], FACTS[0]], videoCallMade: true },
      { videoCallMade: true },
    ]) {
      const res = await call(openErasure, userId, {
        identity: "FACTS_AND_CALL",
        ...checks,
      });
      expect(await res.json()).toMatchObject({ code: "IDENTITY_NOT_CHECKED" });
    }
    expect(await requestsOf(userId)).toEqual([]);
  });

  it("counts only facts the company can't know for an account on a company's address", async () => {
    const domain = `${randomUUID()}.example`;
    const { id: organizationId } = await prisma.organization.create({
      data: { name: "Acme", slug: `acme-${randomUUID()}` },
    });
    await prisma.orgDomainClaim.create({
      data: {
        organizationId,
        domain,
        verificationToken: randomUUID(),
        verifiedAt: new Date(),
      },
    });
    await prisma.user.update({
      where: { id: userId },
      data: { email: `priya@${domain}` },
    });
    const open = () =>
      call(openErasure, userId, {
        identity: "FACTS_AND_CALL",
        facts: ["last-payment-date", "last-payment-amount"],
        videoCallMade: true,
      });

    await prisma.payment.updateMany({
      where: { userId },
      data: { organizationId },
    });
    const refused = await open();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "NO_USABLE_FACTS",
    });
    // Moved off that address, the account is still held to them.
    await prisma.opsActionLog.create({
      data: {
        actorRole: "ADMIN",
        surface: "compliance.manage",
        action: ADDRESS_MOVE_ACTION,
        targetKind: "User",
        targetId: userId,
        reason: "Left the company",
        after: { kind: "away", organizationId, oldAddressHash: "abc" },
      },
    });
    await prisma.user.update({
      where: { id: userId },
      data: { email: `${randomUUID()}@home.example` },
    });
    expect((await open()).status).toBe(409);

    await pay({});
    expect((await open()).status).toBe(200);
  });

  it("takes no reason with an email address in it", async () => {
    for (const door of [sendCode, openErasure]) {
      const res = await call(door, userId, {
        reason: "Wrote from priya@home.example",
        ...(door === openErasure
          ? { identity: "FACTS_AND_CALL", facts: FACTS, videoCallMade: true }
          : {}),
      });
      expect(res.status).toBe(400);
    }
    expect(await requestsOf(userId)).toEqual([]);
  });

  it("stays the person's own request when the row of the admin who opened it is removed", async () => {
    const { userId: opener } = await seedUser("ADMIN");
    const { id } = await prisma.$transaction((tx) =>
      openErasureForPerson(tx, {
        userId,
        openedById: opener,
        identity: { by: "code" },
      }),
    );
    await prisma.user.delete({ where: { id: opener } });
    const due = new Date(Date.now() - 1);
    await prisma.erasureRequest.update({
      where: { id },
      data: { processAfter: due },
    });

    // The clean-up may carry out a request of its own meanwhile, never this one.
    await eraseDueDormantAccount(new Date());
    expect(await requestsOf(userId)).toMatchObject([
      { status: "PENDING", openedById: null, processAfter: due },
    ]);
    const list = await listErasures(
      new NextRequest("http://localhost/api?status=PENDING&limit=100"),
    );
    expect(
      (await list.json()).data.find((r: { id: string }) => r.id === id),
    ).toMatchObject({ openedFor: "locked-out" });
    await mailed(id, "sent");
    expect(await erase(id)).toBe("erased");
  });

  it("leaves the clean-up's request to the clean-up, until an erasure has started", async () => {
    const { id } = await prisma.erasureRequest.create({
      data: {
        userId,
        openedByCleanUp: true,
        processAfter: new Date(Date.now() + ERASURE_WAIT_MS),
      },
    });
    const params = { params: Promise.resolve({ id }) };
    const refused = await process(eraseRequest(id), params);
    expect(await refused.json()).toMatchObject({ code: "ERASURE_BY_CLEAN_UP" });

    await prisma.erasureRequest.update({
      where: { id },
      data: { status: "IN_PROGRESS" },
    });
    expect((await process(eraseRequest(id), params)).ok).toBe(true);
  });

  it("opens one request at a time, and none for a colleague or by staff", async () => {
    const checked = {
      identity: "FACTS_AND_CALL",
      facts: FACTS,
      videoCallMade: true,
    };
    await call(openErasure, userId, checked);
    expect((await call(openErasure, userId, checked)).status).toBe(409);
    expect(await requestsOf(userId)).toHaveLength(1);

    const { userId: colleague } = await seedUser("STAFF");
    expect((await call(openErasure, colleague, checked)).status).toBe(403);

    await signInAs("STAFF");
    const { userId: other } = await seedUser();
    for (const door of [sendCode, openErasure, sendExport]) {
      expect((await call(door, other, checked)).status).toBe(403);
    }
    expect(await requestsOf(other)).toEqual([]);
  });
});

describe("a staff-opened deletion the holder could not be told about", () => {
  const open = async () => {
    await call(openErasure, userId, {
      identity: "FACTS_AND_CALL",
      facts: FACTS,
      videoCallMade: true,
    });
    const [{ id }] = await requestsOf(userId);
    return id;
  };

  it("does not start while our mail has not left us, and waits again once it is sent once more", async () => {
    const id = await open();
    await afterWait(id, "failed");
    expect(await erase(id)).toBe("ERASURE_NOT_WARNED");

    const again = () => call(warnAgain, userId, { requestId: id });
    mail.length = 0;
    expect((await again()).status).toBe(200);
    expect(mail).toHaveLength(1);
    expect((await again()).status).toBe(409);
    expect(mail).toHaveLength(1);
    const [{ processAfter }] = await requestsOf(userId);
    expect(processAfter!.getTime()).toBeGreaterThan(
      Date.now() + ERASURE_WAIT_MS - 60_000,
    );
    await mailed(id, "sent");
    expect(await erase(id)).toBe("ERASURE_WAITING");
  });

  it("counts the 7 days from the mail, not from the request", async () => {
    const id = await open();
    await afterWait(id);
    await prisma.emailOutbox.updateMany({
      where: { entityRef: `erasure:${id}` },
      data: { sentAt: new Date(Date.now() - 6 * DAY) },
    });
    expect(await erase(id)).toBe("ERASURE_WAITING");
  });

  it("needs a colleague who knows it when the mail came back, also when it came back later", async () => {
    const id = await open();
    await afterWait(id, "returned");
    expect(await erase(id)).toBe("ERASURE_NEEDS_SECOND_CHECK");

    const agree = (holderUnreachable: boolean) =>
      call(decide, userId, { requestId: id, agrees: true, holderUnreachable });
    await signInAs("STAFF");
    expect(await (await agree(false)).json()).toMatchObject({
      code: "ERASURE_CHANGED",
    });
    // Agreed while the mail still counted as sent.
    await prisma.erasureRequest.update({
      where: { id },
      data: { secondCheckedAt: new Date() },
    });
    await signInAs("ADMIN");
    expect(await erase(id)).toBe("ERASURE_NEEDS_SECOND_CHECK");
    await signInAs("STAFF");
    expect((await agree(true)).status).toBe(200);
    await signInAs("ADMIN");
    expect(await erase(id)).toBe("erased");
  });
});

describe("a deletion opened with a video call alone", () => {
  const byCall = (reason = "Same face as on the profile photo") =>
    call(openErasure, userId, {
      identity: "CALL_ONLY",
      videoCallMade: true,
      reason,
    });
  const decision = (requestId: string, agrees = true) =>
    call(decide, userId, { requestId, agrees, holderUnreachable: false });
  /** Opened by this admin for an account that holds nothing to name. */
  const open = async () => {
    ({ userId } = await seedUser());
    expect((await byCall()).status).toBe(200);
    const [{ id }] = await requestsOf(userId);
    return id;
  };

  it("needs a call and a fuller reason, and is closed while the account holds facts", async () => {
    expect(await (await byCall()).json()).toMatchObject({
      code: "ERASURE_FACTS_AVAILABLE",
    });
    ({ userId } = await seedUser());
    expect((await byCall("It is them")).status).toBe(400);
    expect(
      (
        await call(openErasure, userId, {
          identity: "CALL_ONLY",
          reason: "Same face as on the profile photo",
        })
      ).status,
    ).toBe(400);
    expect(await requestsOf(userId)).toEqual([]);
  });

  it("starts only after a colleague agreed, never the admin who opened it", async () => {
    const id = await open();
    await afterWait(id);
    expect(await erase(id)).toBe("ERASURE_NEEDS_SECOND_CHECK");
    expect((await decision(id)).status).toBe(403);

    const colleague = await signInAs("STAFF");
    expect((await decision(id)).status).toBe(200);
    expect(await requestsOf(userId)).toMatchObject([
      { status: "PENDING", secondCheckedById: colleague },
    ]);
    await signInAs("ADMIN");
    expect(await erase(id)).toBe("erased");
  });

  it("still waits its 7 days after a colleague agreed", async () => {
    const id = await open();
    await mailed(id, "sent");
    await signInAs("STAFF");
    expect((await decision(id)).status).toBe(200);
    await signInAs("ADMIN");
    expect(await erase(id)).toBe("ERASURE_WAITING");
  });

  it("is decided once when two colleagues answer at the same moment", async () => {
    const id = await open();
    await mailed(id, "sent");
    await signInAs("STAFF");
    const answers = await Promise.all([decision(id), decision(id, false)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
  });

  it("ends when the colleague refuses", async () => {
    const id = await open();
    await signInAs("STAFF");
    expect((await decision(id, false)).status).toBe(200);
    expect(await requestsOf(userId)).toMatchObject([{ status: "REJECTED" }]);
    await signInAs("ADMIN");
    expect(await erase(id)).toBe("ERASURE_REQUEST_CLOSED");
  });

  it("stops when the account shows new life, at the agreement and at the erasure", async () => {
    const id = await open();
    await afterWait(id);
    await signInAs("STAFF");
    expect((await decision(id)).status).toBe(200);
    await pay();
    await signInAs("ADMIN");
    expect(await erase(id)).toBe("ERASURE_ACCOUNT_ACTIVE");

    await prisma.erasureRequest.update({
      where: { id },
      data: { secondCheckedAt: null },
    });
    await signInAs("STAFF");
    expect(await (await decision(id)).json()).toMatchObject({
      code: "ERASURE_ACCOUNT_ACTIVE",
    });
  });

  it("still needs a colleague when the opener's row is gone", async () => {
    const id = await open();
    await afterWait(id);
    await prisma.erasureRequest.update({
      where: { id },
      data: { openedById: null },
    });
    expect(await erase(id)).toBe("ERASURE_NEEDS_SECOND_CHECK");
  });

  it("is not erased by any other way in, except the person's own deletion", async () => {
    const id = await open();
    await afterWait(id);
    await expect(
      scrubUser(prisma, userId, { requestId: id }),
    ).rejects.toBeInstanceOf(ErasureRequestClosedError);
    // The clean-up of unused accounts carries out only its own requests.
    await eraseDueDormantAccount(new Date());
    expect(await requestsOf(userId)).toMatchObject([{ status: "PENDING" }]);

    await scrubUser(prisma, userId, { selfService: true });
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).erasedAt,
    ).not.toBeNull();
  });
});

describe("keeping the account by the mailed link", () => {
  const token = () =>
    /#token=([\w-]+)/.exec(lastMail("ERASURE_REQUEST_RECEIVED"))?.[1] ?? "";
  const open = () =>
    call(openErasure, userId, {
      identity: "FACTS_AND_CALL",
      facts: FACTS,
      videoCallMade: true,
    });

  it("stops the request signed out, once", async () => {
    await open();
    const answers = await Promise.all([
      keep(post({ token: token() })),
      keep(post({ token: token() })),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 400]);
    expect(await requestsOf(userId)).toMatchObject([{ status: "WITHDRAWN" }]);
    expect(lastMail("ERASURE_REQUEST_WITHDRAWN")).not.toBe("");
  });

  it("stops only the request it was mailed for", async () => {
    await open();
    const earlier = token();
    await prisma.erasureRequest.updateMany({
      where: { userId },
      data: { status: "REJECTED" },
    });
    await open();

    expect((await keep(post({ token: earlier }))).status).toBe(400);
    const states = (await requestsOf(userId)).map((r) => r.status);
    expect(states.sort()).toEqual(["PENDING", "REJECTED"]);
    expect((await keep(post({ token: token() }))).status).toBe(200);
  });

  it.each(["kept", "refused", "erased"])(
    "keeps the mail whole while the request waits, and clears it once %s",
    async (end) => {
      await open();
      const [{ id }] = await requestsOf(userId);
      const stored = async () =>
        JSON.stringify(
          await prisma.emailOutbox.findMany({
            where: {
              entityRef: `erasure:${id}`,
              emailType: "ERASURE_REQUEST_RECEIVED",
            },
          }),
        );
      const secret = token();
      expect(await stored()).toContain(secret);

      const params = { params: Promise.resolve({ id }) };
      if (end === "kept") await keep(post({ token: secret }));
      if (end === "refused") {
        expect((await reject(post({ reason: REASON }), params)).ok).toBe(true);
      }
      if (end === "erased") {
        await afterWait(id);
        expect((await process(eraseRequest(id), params)).ok).toBe(true);
      }

      const left = await stored();
      expect(left).not.toContain(secret);
      expect(left).not.toMatch(/"status":"(PENDING|RETRY)"/);
    },
  );

  it("changes nothing once the link has expired", async () => {
    await open();
    await prisma.verification.updateMany({
      where: { value: { startsWith: `${userId}:` } },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    expect((await keep(post({ token: token() }))).status).toBe(400);
    expect(await requestsOf(userId)).toMatchObject([{ status: "PENDING" }]);
  });
});

describe("a copy of the data", () => {
  const token = () =>
    /#token=([\w-]+)/.exec(lastMail("PRIVACY_EXPORT_LINK"))?.[1] ?? "";

  it("goes by a link that works once", async () => {
    expect((await call(sendExport, userId)).status).toBe(200);
    const [stored] = await prisma.emailOutbox.findMany({
      where: { entityRef: `user:${userId}`, emailType: "PRIVACY_EXPORT_LINK" },
    });
    expect(JSON.stringify(stored)).not.toContain(token());

    const answers = await Promise.all([
      download(post({ token: token() })),
      download(post({ token: token() })),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 400]);
    const file = await answers.find((a) => a.ok)!.json();
    expect(file.personalDataSummary.profile.id).toBe(userId);
  });

  it("is refused after 72 hours, for an unknown link and once the person is erased", async () => {
    await call(sendExport, userId);
    await prisma.verification.updateMany({
      where: { value: { startsWith: `${userId}:` } },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    expect((await download(post({ token: token() }))).status).toBe(400);
    expect((await download(post({ token: randomUUID() }))).status).toBe(400);

    await call(sendExport, userId);
    await prisma.user.update({
      where: { id: userId },
      data: { erasedAt: new Date() },
    });
    expect((await download(post({ token: token() }))).status).toBe(400);
  });
});
