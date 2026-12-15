/** @jest-environment node */

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/auth-server", () => ({
  getSession: jest.fn(async () => null),
}));
jest.mock("../../lib/email", () => ({
  sendContactInquiryEmail: jest.fn(async () => ({ success: true })),
}));
jest.mock("../../lib/rate-limit", () => ({
  getClientIp: () => "127.0.0.1",
  spamLimiter: {},
  applyRateLimit: jest.fn(async () => null),
}));
jest.mock("../../lib/email/recipient-cap", () => ({
  overRecipientCap: jest.fn(async () => false),
}));
jest.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: jest.fn(),
}));
jest.mock("../../lib/turnstile", () => ({
  ...jest.requireActual("../../lib/turnstile"),
  verifyTurnstileToken: jest.fn(),
}));
jest.mock("../../lib/support/reference", () => ({
  allocateTicketReference: jest.fn(async () => "SUP-000001"),
}));
jest.mock("../../lib/support/case-service", () => ({
  stageSupportCaseIntakeTx: jest.fn(async () => undefined),
}));
jest.mock("../../lib/support/external-requester", () => ({
  INTAKE_RECEIPT_EMAIL_TYPE: "GRIEVANCE_RECEIPT",
  resolvePublicIntakeUserId: jest.fn(
    async () => "system-public-grievance-intake",
  ),
  stageExternalIntakeReceiptTx: jest.fn(async () => null),
}));
jest.mock("../../lib/prisma", () => {
  const db = {
    user: { findUnique: jest.fn(async () => null) },
    lead: { create: jest.fn(async () => ({})) },
    supportCase: {
      create: jest.fn(async ({ data }) => ({ ...data, id: "case" })),
    },
  };
  return {
    __esModule: true,
    default: { ...db, $transaction: jest.fn(async (fn) => fn(db)) },
  };
});

import { NextRequest, NextResponse } from "next/server";
import prisma from "../../lib/prisma";
import { applyRateLimit } from "../../lib/rate-limit";
import { sendContactInquiryEmail } from "../../lib/email";
import { captureThrottled } from "../../lib/observability/throttled-capture";
import { verifyTurnstileToken } from "../../lib/turnstile";
import { POST } from "../../app/api/contact/route";

const verify = verifyTurnstileToken as jest.Mock;
const SECRET = "1x0000000000000000000000000000000AA";
const SITE = "1x00000000000000000000AA";
const ENV_KEYS = ["TURNSTILE_SECRET_KEY", "NEXT_PUBLIC_TURNSTILE_SITE_KEY"];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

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

function expectNothingWritten() {
  expect(prisma.supportCase.create).not.toHaveBeenCalled();
  expect(prisma.lead.create).not.toHaveBeenCalled();
  expect(sendContactInquiryEmail).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.TURNSTILE_SECRET_KEY = SECRET;
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = SITE;
  verify.mockImplementation(
    jest.requireActual("../../lib/turnstile").verifyTurnstileToken,
  );
});
afterAll(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("POST /api/contact Turnstile", () => {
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

  it("lets the grievance through when siteverify is down, with one throttled warning", async () => {
    const outage = new Error("Turnstile siteverify: 503");
    verify.mockResolvedValueOnce({ outcome: "UNAVAILABLE", error: outage });
    const res = await post(grievance, "good-token");
    expect(res.status).toBe(202);
    expect(prisma.supportCase.create).toHaveBeenCalledTimes(1);
    expect(captureThrottled).toHaveBeenCalledWith("contact:turnstile", outage, {
      subsystem: "contact",
      op: "turnstile-siteverify",
      level: "warning",
    });
  });

  it("checks nothing when either key is unset", async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    const res = await post(grievance);
    expect(res.status).toBe(202);
    expect(verify).not.toHaveBeenCalled();
  });

  it("answers a honeypot hit and a rate-limited caller before the check", async () => {
    expect((await post({ ...grievance, website: "spam" })).status).toBe(202);
    (applyRateLimit as jest.Mock).mockResolvedValueOnce(
      NextResponse.json({ error: "slow down" }, { status: 429 }),
    );
    expect((await post(grievance)).status).toBe(429);
    expect(verify).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});
