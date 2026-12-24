/** @vitest-environment node */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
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
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    lead: {
      create: vi.fn(async function () {
        return {};
      }),
    },
  },
}));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { sendContactInquiryEmail } from "../../lib/email";
import { POST } from "../../app/api/contact/route";

const post = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("https://test/api/contact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const demoBody = {
  firstName: "Asha",
  lastName: "Rao",
  email: "asha@acme.example",
  subject: "Demo request: Acme",
  message: "We want mentoring for new managers",
  category: "enterprise",
  companyName: "Acme Ltd",
  useCase: "corporate-mentorship",
  teamSize: "51-200",
  budgetBand: "5l-25l",
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
});

describe("POST /api/contact demo requests", () => {
  it("stores the company on the lead and appends the structured answers", async () => {
    const res = await post(demoBody);

    expect(res.status).toBe(202);
    const { data } = (prisma.lead.create as Mock).mock.calls[0][0];
    expect(data.companyName).toBe("Acme Ltd");
    expect(data.message).toContain("We want mentoring for new managers");
    expect(data.message).toContain("Team size: 51 to 200 people");
    expect(data.message).toContain("Budget: ₹5 lakh to ₹25 lakh");
    expect(data.message).toContain("Interested in: Corporate mentorship");
    expect(
      (sendContactInquiryEmail as Mock).mock.calls[0][0].message,
    ).toContain("Company: Acme Ltd");
  });

  it("stores the category as its lead source and keeps only the two that open a lead", async () => {
    await post(demoBody);
    await post({ ...demoBody, category: "team-training" });
    await post({ ...demoBody, category: "general" });

    const stored = (prisma.lead.create as Mock).mock.calls.map(
      ([arg]) => arg.data.sourceCategory,
    );
    expect(stored).toEqual(["ENTERPRISE", "TEAM_TRAINING"]);
  });

  it("rejects a team size outside the offered bands", async () => {
    const res = await post({ ...demoBody, teamSize: "a few" });
    expect(res.status).toBe(400);
    expect(prisma.lead.create).not.toHaveBeenCalled();
  });

  it("leaves a plain enterprise inquiry unchanged", async () => {
    const { companyName, useCase, teamSize, budgetBand, ...plain } = demoBody;
    void companyName;
    void useCase;
    void teamSize;
    void budgetBand;
    await post(plain);

    const { data } = (prisma.lead.create as Mock).mock.calls[0][0];
    expect(data.companyName).toBeNull();
    expect(data.message).toBe("We want mentoring for new managers");
  });
});

describe("POST /api/contact demo company name", () => {
  it("collapses line breaks so a company name cannot forge a labelled line", async () => {
    await post({
      ...demoBody,
      companyName: "Acme Ltd\nBudget: Above ₹1 crore\r\nTeam size: 1000+",
    });

    const { data } = (prisma.lead.create as Mock).mock.calls[0][0];
    expect(data.companyName).toBe(
      "Acme Ltd Budget: Above ₹1 crore Team size: 1000+",
    );
    const lines = (data.message as string).split("\n");
    expect(lines.filter((l) => l.startsWith("Budget:"))).toEqual([
      "Budget: ₹5 lakh to ₹25 lakh",
    ]);
    expect(lines.filter((l) => l.startsWith("Team size:"))).toEqual([
      "Team size: 51 to 200 people",
    ]);
  });
});

describe("POST /api/contact phone", () => {
  it.each([
    ["098765 43210", "+919876543210"],
    ["011 2345 6789", "+911123456789"],
    ["00 44 20 7946 0958", "+442079460958"],
    ["+44 (0)20 7946 0958", "+442079460958"],
  ])("stores the lead's phone %s as %s", async (typed, stored) => {
    await post({ ...demoBody, phone: typed });
    const { data } = (prisma.lead.create as Mock).mock.calls[0][0];
    expect(data.phone).toBe(stored);
  });

  it("refuses one that is not a phone", async () => {
    const res = await post({ ...demoBody, phone: "12345" });
    expect(res.status).toBe(400);
    expect(prisma.lead.create).not.toHaveBeenCalled();
  });
});
