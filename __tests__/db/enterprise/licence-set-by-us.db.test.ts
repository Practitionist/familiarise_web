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
import {
  istDayStart,
  istDayStartOfKey,
} from "../../../lib/compliance/ist-period";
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

const day = (key: string) => istDayStartOfKey(key)!;
const orgParams = () => ({ params: Promise.resolve({ orgId: org.orgId }) });
const contractParams = (contractId: string) => ({
  params: Promise.resolve({ orgId: org.orgId, contractId }),
});
const payBy = (fundingSource: "PERSONAL" | "LICENSE" | "WALLET") =>
  prisma.billingAccount.update({
    where: { id: org.billingAccountId },
    data: { fundingSource },
  });
const licence = () =>
  prisma.billingSubscription.findUnique({
    where: { billingAccountId: org.billingAccountId },
  });
/** The licence a form opened now would be looking at. */
const licensed = async () =>
  (
    await prisma.contract.findFirst({
      where: {
        billingAccountId: org.billingAccountId,
        status: "ACTIVE",
        subscription: { isNot: null },
        billingAccount: { fundingSource: "LICENSE" },
      },
      select: { id: true },
    })
  )?.id ?? null;
const platform = async (body: object) => {
  const res = await platformAccount(
    jsonRequest("PATCH", {
      reason: "Agreed with the organisation",
      expectedContractId: await licensed(),
      ...body,
    }),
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

  /** A licence set up, then ended with its days left uninvoiced or billed. */
  async function endedLicence({ billed }: { billed: boolean }) {
    await payBy("PERSONAL");
    const { body } = await platform({
      licence: { ...YEARLY, effectiveFrom: day("2027-01-01") },
    });
    await prisma.contract.update({
      where: { id: body.contractId },
      data: { status: "TERMINATED", effectiveTo: day("2027-03-01") },
    });
    const sub = await prisma.billingSubscription.update({
      where: { contractId: body.contractId },
      data: {
        endsAt: day("2027-03-01"),
        activeSeatCount: 4,
        renewalReminderSentAt: day("2027-02-01"),
        // Billed to the end, as the invoice that ended it leaves the clock.
        ...(billed && { currentCycleStart: day("2027-03-01") }),
      },
    });
    if (billed) {
      await prisma.organizationInvoice.create({
        data: {
          organizationId: org.orgId,
          billingAccountId: org.billingAccountId,
          contractId: body.contractId,
          invoiceNumber: `OLD-${randomUUID().slice(0, 8)}`,
          status: "PAID",
          subtotalPaise: 100,
          totalPaise: 100,
          dueDate: day("2027-04-01"),
          billingCycleStart: day("2027-01-01"),
          billingCycleEnd: day("2027-03-01"),
        },
      });
    }
    return { oldContractId: body.contractId as string, subscriptionId: sub.id };
  }
  const NEXT = { model: "PER_SEAT", cycle: "MONTHLY", feePaise: 70_000 };

  it.each(["LICENSE", "WALLET"] as const)(
    "sets up a new licence on the account's row after one ended, paying by %s",
    async (funding) => {
      const old = await endedLicence({ billed: true });
      await payBy(funding);

      const next = {
        licence: {
          ...NEXT,
          effectiveFrom: day("2027-03-01"),
          effectiveTo: day("2028-03-01"),
        },
      };

      // Sent twice at once, one takes the row.
      const answers = await Promise.all([platform(next), platform(next)]);

      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const { body } = answers.find((a) => a.status === 200)!;
      expect(body.contractId).not.toBe(old.oldContractId);
      expect(await licence()).toMatchObject({
        id: old.subscriptionId,
        contractId: body.contractId,
        model: "PER_SEAT",
        cycle: "MONTHLY",
        ratePerSeatPaise: 70_000,
        flatFeePaise: null,
        activeSeatCount: 0,
        startsAt: day("2027-03-01"),
        endsAt: day("2028-03-01"),
        currentCycleStart: day("2027-03-01"),
        currentCycleEnd: day("2027-04-01"),
        nextInvoiceAt: day("2027-04-01"),
        renewalReminderSentAt: null,
      });
      expect(
        await prisma.billingAccount.findUniqueOrThrow({
          where: { id: org.billingAccountId },
        }),
      ).toMatchObject({ fundingSource: "LICENSE" });
    },
  );

  it("names the old days not yet invoiced, and keeps them", async () => {
    const old = await endedLicence({ billed: false });
    const { status, body } = await platform({
      licence: { ...NEXT, effectiveFrom: day("2027-03-01") },
    });
    expect(status).toBe(409);
    expect(body.code).toBe("LICENCE_DAYS_NOT_INVOICED");
    expect(body.error).toContain("1 Jan 2027 to 28 Feb 2027");
    expect(await licence()).toMatchObject({
      contractId: old.oldContractId,
      currentCycleStart: day("2027-01-01"),
    });
  });

  it("won't start the new licence on days already invoiced", async () => {
    await endedLicence({ billed: true });
    const { status, body } = await platform({
      licence: { ...NEXT, effectiveFrom: day("2027-02-28") },
    });
    expect(status).toBe(409);
    expect(body.code).toBe("LICENCE_DAYS_ALREADY_INVOICED");
  });

  it("won't replace a licence on a contract that isn't over", async () => {
    await payBy("PERSONAL");
    const { body } = await platform({ licence: YEARLY });
    await prisma.contract.update({
      where: { id: body.contractId },
      data: { status: "DRAFT" },
    });
    expect(await platform({ licence: NEXT })).toMatchObject({
      status: 409,
      body: { code: "LICENCE_ALREADY_SET_UP" },
    });
    expect(await licence()).toMatchObject({ contractId: body.contractId });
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

  it("won't act on a licence that changed while the form was open", async () => {
    await payBy("PERSONAL");
    const opened = (await platform({ licence: YEARLY })).body.contractId;
    const perPerson = { model: "PER_SEAT", cycle: "MONTHLY", feePaise: 50_000 };
    await platform({ licence: perPerson });

    // A second person's form still shows the first fee, or no licence at all.
    for (const expectedContractId of [opened, null]) {
      const answer = await platform({
        licence: { ...perPerson, feePaise: 60_000 },
        expectedContractId,
      });
      expect(answer).toMatchObject({
        status: 409,
        body: { code: "LICENCE_CHANGED" },
      });
    }
    expect(await licence()).toMatchObject({ ratePerSeatPaise: 50_000 });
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
