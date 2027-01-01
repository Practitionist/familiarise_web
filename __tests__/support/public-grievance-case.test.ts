/** @vitest-environment node */

import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(async () => null),
}));
vi.mock("../../lib/email", () => ({
  sendContactInquiryEmail: vi.fn(async function () {
    return { success: true };
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  getClientIp: () => "127.0.0.1",
  spamLimiter: {},
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("../../lib/email/recipient-cap", () => ({
  overRecipientCap: vi.fn(async () => false),
}));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));
vi.mock("../../lib/turnstile", async () => ({
  ...(await vi.importActual<typeof import("../../lib/turnstile")>(
    "../../lib/turnstile",
  )),
  verifyTurnstileToken: vi.fn(),
}));
vi.mock("../../lib/support/reference", () => ({
  allocateTicketReference: vi.fn(async () => "SUP-000001"),
}));
vi.mock("../../lib/support/case-service", () => ({
  stageSupportCaseIntakeTx: vi.fn(async () => undefined),
}));
vi.mock("../../lib/support/external-requester", () => ({
  INTAKE_RECEIPT_EMAIL_TYPE: "GRIEVANCE_RECEIPT",
  resolvePublicIntakeUserId: vi.fn(
    async () => "system-public-grievance-intake",
  ),
  stageExternalIntakeReceiptTx: vi.fn(async () => null),
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    user: {
      findUnique: vi.fn(async function () {
        return {
          id: "member-1",
          email: "member@account.example",
          name: "Account Holder",
        };
      }),
    },
    lead: {
      create: vi.fn(async function () {
        return {};
      }),
    },
    supportCase: {
      create: vi.fn(async function ({ data }) {
        return { ...data, id: "case" };
      }),
    },
  };
  return {
    __esModule: true,
    default: { ...db, $transaction: vi.fn(async (fn) => fn(db)) },
  };
});

import { NextRequest, NextResponse } from "next/server";
import prisma from "../../lib/prisma";
import { getSession } from "../../lib/auth-server";
import { applyRateLimit } from "../../lib/rate-limit";
import { captureThrottled } from "../../lib/observability/throttled-capture";
import { verifyTurnstileToken } from "../../lib/turnstile";
import { sendContactInquiryEmail } from "../../lib/email";
import { overRecipientCap } from "../../lib/email/recipient-cap";
import { stageSupportCaseIntakeTx } from "../../lib/support/case-service";
import { stageExternalIntakeReceiptTx } from "../../lib/support/external-requester";
import { POST } from "../../app/api/contact/route";

const grievance = {
  firstName: "Outside",
  lastName: "Customer",
  email: "outside@example.com",
  subject: "Complaint",
  message: "Please investigate",
  category: "grievance",
};

const post = (body: Record<string, unknown>, token?: string) =>
  POST(
    new NextRequest("https://test/api/contact", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { "x-captcha-response": token } : {}),
      },
      body: JSON.stringify(body),
    }),
  );

const file = (email = "outside@example.com") => post({ ...grievance, email });

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
});

it("holds an anonymous grievance on the system intake account and sends only a confirmation receipt", async () => {
  const response = await file();
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({
    referenceNumber: "SUP-000001",
  });
  expect(prisma.supportCase.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      externalRequesterEmail: "outside@example.com",
      externalRequesterName: "Outside Customer",
      requesterUserId: "system-public-grievance-intake",
      submitterUserId: "system-public-grievance-intake",
      scopeKey: expect.stringMatching(/^GRIEVANCE:[0-9a-f-]{36}$/),
      messages: {
        create: expect.objectContaining({
          authorUserId: null,
          body: "Please investigate",
          metadata: expect.objectContaining({ origin: "public-grievance" }),
        }),
      },
    }),
  });
  expect(stageExternalIntakeReceiptTx).toHaveBeenCalledWith(expect.anything(), {
    caseId: "case",
    reference: "SUP-000001",
    to: "outside@example.com",
  });
  expect(overRecipientCap).toHaveBeenCalledWith(
    "outside@example.com",
    "GRIEVANCE_RECEIPT",
  );
  expect((overRecipientCap as Mock).mock.invocationCallOrder[0]).toBeLessThan(
    (prisma.$transaction as Mock).mock.invocationCallOrder[0],
  );
  expect(sendContactInquiryEmail).toHaveBeenCalledWith(
    expect.objectContaining({
      email: "outside@example.com",
      referenceNumber: "SUP-000001",
    }),
  );
});

it("files a signed-in grievance on the account, ignoring the typed address", async () => {
  (getSession as Mock).mockResolvedValueOnce({
    user: { id: "member-1" },
  });

  const response = await file("typo@stranger.example");

  expect(response.status).toBe(202);
  const { data } = (prisma.supportCase.create as Mock).mock.calls[0][0];
  expect(data).toMatchObject({
    externalRequesterEmail: null,
    externalRequesterName: null,
    requesterUserId: "member-1",
    submitterUserId: "member-1",
  });
  expect(data.description).not.toContain("typo@stranger.example");
  expect(data.messages.create.authorUserId).toBe("member-1");
  expect(stageSupportCaseIntakeTx).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ id: "case", externalRequesterEmail: null }),
    "USER",
  );
  expect(stageExternalIntakeReceiptTx).not.toHaveBeenCalled();
  expect(overRecipientCap).not.toHaveBeenCalled();
});

it("still files a capped address's grievance and shows the reference, without the receipt", async () => {
  (overRecipientCap as Mock).mockResolvedValueOnce(true);

  const response = await file();

  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({
    referenceNumber: "SUP-000001",
  });
  expect(prisma.supportCase.create).toHaveBeenCalledTimes(1);
  expect(stageExternalIntakeReceiptTx).not.toHaveBeenCalled();
  expect(sendContactInquiryEmail).toHaveBeenCalledTimes(1);
});

it("gives a message that opens no case a reference our inbox can find", async () => {
  const response = await post({ ...grievance, category: "general" });

  expect(response.status).toBe(202);
  const { referenceNumber } = await response.json();
  expect(referenceNumber).toMatch(/^MSG-[0-9A-F]{8}$/);
  expect(prisma.supportCase.create).not.toHaveBeenCalled();
  expect(sendContactInquiryEmail).toHaveBeenCalledWith(
    expect.objectContaining({ referenceNumber }),
  );
});

it("answers a filled honeypot like a sent message, and sends nothing", async () => {
  const response = await post({
    ...grievance,
    category: "general",
    website: "https://bot.example",
  });

  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({
    ok: true,
    referenceNumber: expect.stringMatching(/^MSG-[0-9A-F]{8}$/),
  });
  expect(sendContactInquiryEmail).not.toHaveBeenCalled();
});

describe("Turnstile on POST /api/contact", () => {
  const verify = verifyTurnstileToken as Mock;
  const SECRET = "1x0000000000000000000000000000000AA";

  const expectNothingWritten = () => {
    expect(prisma.supportCase.create).not.toHaveBeenCalled();
    expect(prisma.lead.create).not.toHaveBeenCalled();
    expect(sendContactInquiryEmail).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    process.env.TURNSTILE_SECRET_KEY = SECRET;
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
    verify.mockImplementation(
      (
        await vi.importActual<typeof import("../../lib/turnstile")>(
          "../../lib/turnstile",
        )
      ).verifyTurnstileToken,
    );
  });
  afterAll(() => {
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  });

  it("refuses a grievance with no token and writes nothing", async () => {
    const res = await post(grievance);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "MISSING_RESPONSE" });
    expectNothingWritten();
  });

  it("refuses an enterprise lead with no token", async () => {
    const res = await post({ ...grievance, category: "enterprise" });
    expect(res.status).toBe(400);
    expectNothingWritten();
  });

  it("refuses a rejected token with 403 and writes nothing", async () => {
    verify.mockResolvedValueOnce({
      outcome: "REJECTED",
      errorCodes: ["invalid-input-response"],
    });
    const res = await post(grievance, "bad-token");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "VERIFICATION_FAILED" });
    expectNothingWritten();
  });

  it("files the grievance when the token passes, verifying it with the client IP", async () => {
    verify.mockResolvedValueOnce({ outcome: "PASS" });
    const res = await post(grievance, "good-token");
    expect(res.status).toBe(202);
    expect(verify).toHaveBeenCalledWith("good-token", {
      secretKey: SECRET,
      allowedHostnames: undefined,
      remoteIp: "127.0.0.1",
    });
    expect(prisma.supportCase.create).toHaveBeenCalledTimes(1);
  });

  it("refuses with a retry message when siteverify is down, with one throttled warning", async () => {
    const outage = new Error("Turnstile siteverify: 503");
    verify.mockResolvedValueOnce({ outcome: "UNAVAILABLE", error: outage });
    const res = await post(grievance, "good-token");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      code: "VERIFICATION_UNAVAILABLE",
      error: expect.stringContaining("try again"),
    });
    expectNothingWritten();
    expect(captureThrottled).toHaveBeenCalledWith("contact:turnstile", outage, {
      subsystem: "contact",
      op: "turnstile-siteverify",
      level: "warning",
    });
  });

  it("checks nothing when either key is unset outside production", async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    const res = await post(grievance);
    expect(res.status).toBe(202);
    expect(verify).not.toHaveBeenCalled();
  });

  it("refuses on a deployed build when either key is unset, whatever its environment label", async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
    vi.stubEnv("NODE_ENV", "production");
    try {
      const res = await post(grievance);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({
        code: "VERIFICATION_UNAVAILABLE",
      });
      expectNothingWritten();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("answers a honeypot hit and a rate-limited caller before the check", async () => {
    expect((await post({ ...grievance, website: "spam" })).status).toBe(202);
    (applyRateLimit as Mock).mockResolvedValueOnce(
      NextResponse.json({ error: "slow down" }, { status: 429 }),
    );
    expect((await post(grievance)).status).toBe(429);
    expect(verify).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});
