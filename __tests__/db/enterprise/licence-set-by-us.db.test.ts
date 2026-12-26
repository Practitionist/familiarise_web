/**
 * Only the platform sets up a licence and its fee. Every door an organisation
 * has refuses, and the back office's door writes the contract, the licence and
 * the organisation's activity log.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PATCH as platformAccount } from "../../../app/api/admin/organizations/[orgId]/billing-account/route";
import { PATCH as changeAccount } from "../../../app/api/organizations/[orgId]/billing-account/route";
import { PATCH as changeContract } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/route";
import { POST as supersede } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/supersede/route";
import { POST as createContract } from "../../../app/api/organizations/[orgId]/contracts/route";
import { POST as createOrganisation } from "../../../app/api/organizations/route";
import { readOrgDetail } from "../../../lib/backoffice/org-detail";
import { istDayStart } from "../../../lib/compliance/ist-period";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import {
  jsonRequest,
  seedSponsorOrg,
  type SponsorOrg,
} from "./harness-sponsor";

const access: { member: { id: string; role: "OWNER" }; org: object } =
  vi.hoisted(() => ({ member: { id: "", role: "OWNER" }, org: {} }));
const operator = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async () => ({
    session: { user: { id: "owner", role: "ORG_OPERATOR" } },
  })),
  requireOrgAccess: vi.fn(async () => ({
    error: null,
    session: { user: { id: "owner", timezone: "Asia/Kolkata" } },
    ...access,
  })),
  requireBackofficeSurface: vi.fn(async () => ({
    session: {
      user: { id: operator.id, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  })),
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/novu/stage-then-attempt")
  >("../../../lib/novu/stage-then-attempt")),
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

let org: SponsorOrg;

beforeEach(async () => {
  org = await seedSponsorOrg();
  operator.id = (await seedUser()).userId;
  access.member = { id: org.owner.membershipId, role: "OWNER" };
  access.org = await prisma.organization.findUniqueOrThrow({
    where: { id: org.orgId },
  });
});

const orgParams = () => ({ params: Promise.resolve({ orgId: org.orgId }) });
const contractParams = (contractId: string) => ({
  params: Promise.resolve({ orgId: org.orgId, contractId }),
});
const payBy = (fundingSource: "PERSONAL" | "LICENSE") =>
  prisma.billingAccount.update({
    where: { id: org.billingAccountId },
    data: { fundingSource },
  });
const licence = () =>
  prisma.billingSubscription.findUnique({
    where: { billingAccountId: org.billingAccountId },
  });
const platform = async (body: object) => {
  const res = await platformAccount(
    jsonRequest("PATCH", { reason: "Agreed with the organisation", ...body }),
    orgParams(),
  );
  return { status: res.status, body: await res.json() };
};
const YEARLY = { model: "FLAT_FEE", cycle: "ANNUAL", feePaise: 120_000_000 };
const refusedByUs = async (res: Response) => {
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({
    code: "LICENCE_SET_BY_US",
    error: expect.stringContaining("Only Familiarise"),
  });
};

describe("an organisation's own doors", () => {
  it("won't create an organisation on a licence", async () => {
    const slug = `licence-${randomUUID()}`;
    await refusedByUs(
      await createOrganisation(
        jsonRequest("POST", {
          name: "Licence seeker",
          slug,
          billingEmail: "billing@example.invalid",
          fundingSource: "LICENSE",
        }),
      ),
    );
    expect(await prisma.organization.count({ where: { slug } })).toBe(0);
  });

  it("won't move onto a licence, or add a contract on a licence account", async () => {
    await payBy("PERSONAL");
    await refusedByUs(
      await changeAccount(
        jsonRequest("PATCH", { fundingSource: "LICENSE" }),
        orgParams(),
      ),
    );
    const fee = {
      licenseModel: "FLAT_FEE",
      licenseCycle: "ANNUAL",
      licenseFeePaise: 1,
    };
    const body = {
      billingAccountId: org.billingAccountId,
      status: "ACTIVE",
    };
    await refusedByUs(
      await createContract(
        jsonRequest("POST", { ...body, ...fee }),
        orgParams(),
      ),
    );
    await payBy("LICENSE");
    await refusedByUs(
      await createContract(jsonRequest("POST", body), orgParams()),
    );
    expect(
      await prisma.contract.count({
        where: { billingAccountId: org.billingAccountId },
      }),
    ).toBe(0);
    expect(await licence()).toBeNull();
  });

  it("won't start a licence draft written before", async () => {
    await payBy("LICENSE");
    const draft = await prisma.contract.create({
      data: {
        organizationId: org.orgId,
        billingAccountId: org.billingAccountId,
        effectiveFrom: istDayStart(),
      },
    });
    await refusedByUs(
      await changeContract(
        jsonRequest("PATCH", { status: "ACTIVE" }),
        contractParams(draft.id),
      ),
    );
    expect(
      await prisma.contract.findUniqueOrThrow({ where: { id: draft.id } }),
    ).toMatchObject({ status: "DRAFT" });
  });

  it("renews on the same fee, and on no other", async () => {
    await payBy("PERSONAL");
    const { body } = await platform({
      licence: { ...YEARLY, effectiveTo: "2099-01-01T00:00:00.000Z" },
    });
    const same = {
      licenseModel: "FLAT_FEE",
      licenseCycle: "ANNUAL",
      licenseFeePaise: YEARLY.feePaise,
    };
    for (const change of [
      { ...same, licenseFeePaise: 1 },
      { ...same, licenseCycle: "MONTHLY" },
      {
        licenseModel: "PER_SEAT",
        licenseCycle: "ANNUAL",
        licenseRatePerSeatPaise: 1,
      },
    ]) {
      await refusedByUs(
        await supersede(
          jsonRequest("POST", { reason: "RENEWAL", ...change }),
          contractParams(body.contractId),
        ),
      );
    }
    const res = await supersede(
      jsonRequest("POST", { reason: "RENEWAL", ...same }),
      contractParams(body.contractId),
    );
    expect(res.status).toBe(201);
    expect(await licence()).toMatchObject({
      contractId: (await res.json()).contract.id,
      flatFeePaise: YEARLY.feePaise,
    });
  });
});

describe("the back office's door", () => {
  it("moves the organisation to a licence, with its contract and its log", async () => {
    const { status, body } = await platform({ licence: YEARLY });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(
      await prisma.billingAccount.findUniqueOrThrow({
        where: { id: org.billingAccountId },
      }),
    ).toMatchObject({ fundingSource: "LICENSE" });
    expect(await licence()).toMatchObject({
      contractId: body.contractId,
      flatFeePaise: YEARLY.feePaise,
      currentCycleStart: istDayStart(),
    });
    const log = await prisma.orgAuditLog.findMany({
      where: { organizationId: org.orgId },
      select: { action: true, actorOrgMembershipId: true },
    });
    for (const action of ["FUNDING_SOURCE_CHANGED", "CONTRACT_CREATED"]) {
      expect(log).toContainEqual({
        action,
        actorOrgMembershipId: `__admin_stub_${operator.id}`,
      });
    }
    expect(
      await prisma.opsActionLog.count({ where: { actorUserId: operator.id } }),
    ).toBe(1);
    // What the organisation page shows and builds its licence form from.
    const page = await readOrgDetail(org.orgId);
    expect(page?.billingAccount?.subscription).toEqual({
      contractId: body.contractId,
      model: "FLAT_FEE",
      cycle: "ANNUAL",
      flatFeePaise: YEARLY.feePaise,
      ratePerSeatPaise: null,
      contract: { status: "ACTIVE", effectiveTo: null },
    });
  });

  it("waits for what the organisation still owes", async () => {
    await prisma.organizationInvoice.create({
      data: {
        organizationId: org.orgId,
        billingAccountId: org.billingAccountId,
        invoiceNumber: "OWED-1",
        status: "ISSUED",
        subtotalPaise: 100,
        totalPaise: 100,
        dueDate: new Date(),
      },
    });
    const { status, body } = await platform({ licence: YEARLY });
    expect(status).toBe(409);
    expect(body.code).toBe("INVOICE_UNPAID");
    expect(await licence()).toBeNull();
  });

  it("changes the fee of a licence in force once, to a fee for each person", async () => {
    await payBy("PERSONAL");
    await platform({ licence: YEARLY });
    const perPerson = {
      model: "PER_SEAT",
      cycle: "MONTHLY",
      feePaise: 50_000,
    };
    expect((await platform({ licence: perPerson })).status).toBe(200);
    expect(await licence()).toMatchObject({
      model: "PER_SEAT",
      cycle: "MONTHLY",
      ratePerSeatPaise: 50_000,
      flatFeePaise: null,
    });
    expect(await platform({ licence: perPerson })).toMatchObject({
      status: 409,
      body: { code: "LICENCE_UNCHANGED" },
    });
  });

  it("asks for a purchase order where the organisation needs one", async () => {
    await prisma.organization.update({
      where: { id: org.orgId },
      data: { requiresPO: true },
    });
    expect(await platform({ licence: YEARLY })).toMatchObject({
      status: 409,
      body: { code: "PO_REQUIRED" },
    });
  });
});
