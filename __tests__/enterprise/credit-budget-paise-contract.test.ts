/**
 * @vitest-environment node
 */

/**
 * The credit-pool budget is paise on the wire and in the database. The
 * programs form takes credits (rupees) from an admin and sends paise; the
 * create and edit routes parse that body with their own Zod schemas and write
 * `creditBudgetPaise`; the old key and a sub-rupee value are refused.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    contract: { findUnique: vi.fn() },
    program: { create: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    orgAuditLog: { create: vi.fn().mockResolvedValue({}) },
    $transaction: vi.fn(),
    $disconnect: vi.fn(),
  },
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(),
  orgRoleSatisfies: () => true,
}));

vi.mock("../../lib/enterprise/config-lock", () => ({
  getProgramLockState: vi.fn().mockResolvedValue({ locked: false }),
  PROGRAM_CONFIG_LOCKED_MESSAGE: "locked",
}));

import { NextRequest } from "next/server";
import { getProgramLockState } from "@/lib/enterprise/config-lock";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { validateProgramCommercialFields } from "@/lib/enterprise/program-commercial-fields";
import { CreditPoolConfigSchema } from "@/schemas/organizations";
import { POST as programsPOST } from "@/app/api/organizations/[orgId]/programs/route";
import { PATCH as programPATCH } from "@/app/api/organizations/[orgId]/programs/[programId]/route";
import { POST as supersedePOST } from "@/app/api/organizations/[orgId]/programs/[programId]/supersede/route";

const db = prisma as unknown as {
  contract: { findUnique: Mock };
  program: { create: Mock };
  $transaction: Mock;
};

const form = (creditsPerCycle: string) =>
  validateProgramCommercialFields({
    programType: "CREDIT_POOL",
    overageBehavior: "BLOCK",
    priceCapPerEngagementRupees: "",
    maxOveragePerCycleRupees: "",
    overageSurchargePct: "",
    ratePerSeatRupees: "",
    coveredEngagementsPerCycle: "",
    creditsPerCycle,
  });

beforeEach(() => {
  vi.clearAllMocks();
  (requireOrgAccess as Mock).mockResolvedValue({
    error: null,
    session: { user: { id: "u-m", email: "m@test.com" } },
    member: { id: "m-actor", role: "MAINTAINER" },
    org: { id: "org-1", name: "Acme", status: "ACTIVE", canSponsor: true },
  });
  db.contract.findUnique.mockResolvedValue({
    organizationId: "org-1",
    status: "ACTIVE",
    billingAccount: { fundingSource: "WALLET" },
  });
  db.program.create.mockResolvedValue({ id: "p-1" });
  db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn(db),
  );
});

describe("the form's budget", () => {
  it("turns the credits an admin types into paise", () => {
    expect(form("1000")).toMatchObject({
      ok: true,
      value: { creditBudgetPaise: 100_000 },
    });
  });

  it("refuses a fractional session cap instead of truncating it", () => {
    expect(
      validateProgramCommercialFields({
        programType: "LICENSED_SEAT",
        overageBehavior: "BLOCK",
        priceCapPerEngagementRupees: "",
        maxOveragePerCycleRupees: "",
        overageSurchargePct: "",
        ratePerSeatRupees: "500",
        coveredEngagementsPerCycle: "1.5",
        creditsPerCycle: "",
      }),
    ).toMatchObject({ ok: false });
  });

  it("refuses a fractional or empty number of credits", () => {
    expect(form("0.5")).toMatchObject({ ok: false });
    expect(form("")).toMatchObject({ ok: false });
  });
});

describe("POST /api/organizations/[orgId]/programs", () => {
  const post = (creditPoolConfig: Record<string, unknown>) =>
    programsPOST(
      new Request("http://localhost/api/organizations/org-1/programs", {
        method: "POST",
        body: JSON.stringify({
          type: "CREDIT_POOL",
          contractId: "c-1",
          name: "Pool",
          coveredPlanTypes: ["CONSULTATION"],
          creditPoolConfig,
        }),
        headers: { "Content-Type": "application/json" },
      }) as never,
      { params: Promise.resolve({ orgId: "org-1" }) } as never,
    );

  it("takes what the form sends and stores creditBudgetPaise", async () => {
    const sent = form("1000");
    if (!sent.ok) throw new Error("form refused");
    const res = await post({
      cycle: "MONTHLY",
      creditBudgetPaise: sent.value.creditBudgetPaise,
    });
    expect(res.status).toBe(201);
    expect(
      db.program.create.mock.calls[0][0].data.creditPoolConfig.create,
    ).toMatchObject({ creditBudgetPaise: 100_000 });
  });

  it("refuses the old key and a budget under one rupee", async () => {
    expect(
      (await post({ cycle: "MONTHLY", creditBudgetPerCycle: 1000 })).status,
    ).toBe(400);
    expect(
      (await post({ cycle: "MONTHLY", creditBudgetPaise: 99 })).status,
    ).toBe(400);
    expect(
      (await post({ cycle: "MONTHLY", creditBudgetPaise: 150 })).status,
    ).toBe(400);
  });
});

describe("PATCH /api/organizations/[orgId]/programs/[programId]", () => {
  const tx = {
    program: {
      findFirst: vi.fn(),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "p-1" }),
      update: vi.fn(),
    },
    creditPoolConfig: { update: vi.fn() },
    orgAuditLog: { create: vi.fn() },
  };
  const patch = (body: Record<string, unknown>) =>
    programPATCH(
      new NextRequest("http://localhost/api/organizations/org-1/programs/p-1", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ orgId: "org-1", programId: "p-1" }) },
    );

  beforeEach(() => {
    tx.program.findFirst.mockResolvedValue({
      id: "p-1",
      type: "CREDIT_POOL",
      name: "Pool",
      status: "ACTIVE",
      archivedAt: null,
      licensedSeatConfig: null,
      creditPoolConfig: {
        overageBehavior: "BLOCK",
        creditBudgetPaise: 100_000,
      },
      contract: { billingAccount: { fundingSource: "WALLET" } },
    });
    db.$transaction.mockImplementation(async (fn: (t: unknown) => unknown) =>
      fn(tx),
    );
  });

  it("writes creditBudgetPaise to the pool config", async () => {
    const res = await patch({ creditBudgetPaise: 250_000 });
    expect(res.status).toBe(200);
    expect(tx.creditPoolConfig.update).toHaveBeenCalledWith({
      where: { programId: "p-1" },
      data: { creditBudgetPaise: 250_000 },
    });
  });

  it("locks the budget once the program is in use", async () => {
    (getProgramLockState as Mock).mockResolvedValueOnce({ locked: true });
    expect((await patch({ creditBudgetPaise: 250_000 })).status).toBe(409);
    expect(tx.creditPoolConfig.update).not.toHaveBeenCalled();
  });

  it("refuses the old key next to a valid field instead of dropping the budget", async () => {
    expect(
      (await patch({ name: "Renamed", creditBudgetPerCycle: 2500 })).status,
    ).toBe(400);
    expect(tx.creditPoolConfig.update).not.toHaveBeenCalled();
  });

  it("refuses a budget that is not whole credits, which the editor could not load back", async () => {
    expect((await patch({ creditBudgetPaise: 150 })).status).toBe(400);
  });

  it("refuses the old key and a budget under one rupee", async () => {
    expect((await patch({ creditBudgetPerCycle: 2500 })).status).toBe(400);
    expect((await patch({ creditBudgetPaise: 50 })).status).toBe(400);
  });
});

describe("POST /api/organizations/[orgId]/programs/[programId]/supersede", () => {
  const supersede = (body: Record<string, unknown>) =>
    supersedePOST(
      new NextRequest(
        "http://localhost/api/organizations/org-1/programs/p-1/supersede",
        { method: "POST", body: JSON.stringify(body) },
      ),
      { params: Promise.resolve({ orgId: "org-1", programId: "p-1" }) },
    );

  it("refuses the old key before it can supersede the program without the amendment", async () => {
    expect((await supersede({ creditBudgetPerCycle: 2500 })).status).toBe(400);
    expect(
      (await supersede({ name: "Next", creditBudgetPerCycle: 2500 })).status,
    ).toBe(400);
    expect((await supersede({ creditBudgetPaise: 150 })).status).toBe(400);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe("CreditPoolConfigSchema", () => {
  it("takes paise and refuses the old key", () => {
    expect(
      CreditPoolConfigSchema.safeParse({
        cycle: "MONTHLY",
        creditBudgetPaise: 100_000,
      }).success,
    ).toBe(true);
    expect(
      CreditPoolConfigSchema.safeParse({
        cycle: "MONTHLY",
        creditBudgetPerCycle: 1000,
      }).success,
    ).toBe(false);
    expect(
      CreditPoolConfigSchema.safeParse({
        cycle: "MONTHLY",
        creditBudgetPaise: 150,
      }).success,
    ).toBe(false);
  });
});
