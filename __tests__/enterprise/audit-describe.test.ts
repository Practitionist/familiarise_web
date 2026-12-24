/**
 * @vitest-environment node
 */

/**
 * Every org audit reader prints rows in words: names for ids, rupees for paise,
 * viewer-zone dates for timestamps and labels for enum codes, for rows written
 * before the writers used prose as well as for current ones.
 */

import { describe, expect, it, vi } from "vitest";
const ORG = vi.hoisted(() => "org-wipro");
const MEMBER_A = vi.hoisted(() => "3a3ed839-6cc2-4117-a63a-d4ffe954a284");
const MEMBER_B = vi.hoisted(() => "71580fce-2672-4e88-95e0-3258bb75170b");
const CONTRACT = vi.hoisted(() => "af7844b6-4d8d-4b45-9e58-35f28e19f361");
const PROGRAM = vi.hoisted(() => "90dbcbd0-553a-43d6-a225-2800cc5c7cdb");
const SEAT = vi.hoisted(() => "4b2b90f1-d5c7-4ddd-b83a-bfc192f11668");
const INVOICE_PAID = vi.hoisted(() => "02c5e4ca-5f1c-429a-b90e-30f30949de4a");
const INVOICE_VOID = vi.hoisted(() => "42515ad7-7a00-4406-abaf-efc3944dfec6");
const MEMBER_GONE = vi.hoisted(() => "23cf0e23-76ed-4576-8150-2aacc4788e7c");
const USER_KAREN = vi.hoisted(() => "0193b2c4-cd57-743f-8b56-355ff02750a4");
const USER_ERASED = vi.hoisted(() => "0193b2c4-0f42-7d4c-803d-df9f6de4c7dc");

const at = vi.hoisted(() => new Date("2026-11-01T10:00:00Z"));
const row = vi.hoisted(
  () =>
    (
      id: string,
      category: string,
      action: string,
      description: string,
      details: unknown,
      targetOrgMembershipId: string | null = null,
    ) => ({
      id,
      organizationId: ORG,
      actorOrgMembershipId: null,
      targetOrgMembershipId,
      category,
      action,
      description,
      details,
      createdAt: at,
    }),
);

/** A billing snapshot pair; rows written before the paise rename name the limit `creditLimit`. */
const billingRow = vi.hoisted(
  () =>
    (
      id: string,
      key: "creditLimitPaise" | "creditLimit",
      from: number | null,
      to: number | null,
    ) => {
      const snapshot = (limit: number | null) => ({
        currency: "INR",
        [key]: limit,
        fundingSource: "INVOICE",
        minBalancePaise: null,
      });
      return row(
        id,
        "INVOICE",
        "BILLING_ACCOUNT_UPDATED",
        "BillingAccount updated",
        {
          from: snapshot(from),
          to: snapshot(to),
        },
      );
    },
);

/** Stored rows as the shared database holds them. */
const AUDIT_ROWS = vi.hoisted(() => [
  row(
    "r1",
    "CONSENT",
    "CONSENT_GRANTED",
    `Consent granted for member ${MEMBER_A}`,
    { orgMembershipId: MEMBER_A, version: 1 },
    MEMBER_A,
  ),
  row(
    "r2",
    "CONTRACT",
    "CONTRACT_EXPIRED",
    `Contract ${CONTRACT} auto-expired (effectiveTo=2026-10-19T20:08:36.260Z)`,
    { contractId: CONTRACT, effectiveTo: "2026-10-19T20:08:36.260Z" },
  ),
  row(
    "r3",
    "PROGRAM",
    "ASSIGNMENT_CLOSED_BY_CONTRACT",
    `Seat ${SEAT} closed: contract ${CONTRACT} expired`,
    {
      programId: PROGRAM,
      contractId: CONTRACT,
      assignmentId: SEAT,
      orgMembershipId: MEMBER_B,
      contractStatus: "EXPIRED",
    },
  ),
  row(
    "r4",
    "INVOICE",
    "INVOICE_RECEIPT_RECORDED",
    "Bank transfer QA2240UTR2 of 70800 paise recorded against invoice WIPRO-2026-0005",
    { utr: "QA2240UTR2", invoiceId: INVOICE_PAID, amountPaise: 70800 },
  ),
  row(
    "r5",
    "INVOICE",
    "INVOICE_VOIDED",
    "Invoice WIPRO-2026-0007: ISSUED → VOID (FORGIVE)",
    { to: "VOID", from: "ISSUED", mode: "FORGIVE", invoiceId: INVOICE_VOID },
  ),
  billingRow("r6", "creditLimitPaise", 1030000000, 1000000000),
  billingRow("r6-legacy", "creditLimit", 100000, 200000),
  billingRow("r6-legacy-unlimited", "creditLimit", null, 200000),
  row("r7", "SETTINGS", "SETTINGS_CHANGED", "Organization record updated", {
    patch: { expectedVersion: 9, streamRecordingRetentionDays: null },
  }),
  row(
    "r8",
    "MEMBER",
    "ROLE_CHANGE",
    "Role: Manager → Billing admin",
    { from: { role: "MANAGER" }, to: { role: "BILLING_ADMIN" } },
    MEMBER_A,
  ),
  row(
    "r9",
    "MEMBER",
    "MEMBER_REMOVED",
    `Removed member ${MEMBER_GONE} (soft delete)`,
    { role: "MEMBER", persona: "LEARNER", previousStatus: "ACTIVE" },
    MEMBER_GONE,
  ),
  row(
    "r10",
    "MEMBER",
    "MEMBER_ADDED",
    `Added ${USER_KAREN} as LEARNER`,
    { role: "MEMBER", persona: "LEARNER", departmentLabel: null },
    MEMBER_GONE,
  ),
  row(
    "r11",
    "MEMBER",
    "MEMBER_ADDED",
    `Added ${USER_ERASED} as LEARNER`,
    { role: "MEMBER", persona: "LEARNER", departmentLabel: null },
    MEMBER_GONE,
  ),
]);

const EXPECTED = [
  "Consent granted for Aarav Anderson",
  "The contract starting 1 Oct 2026 expired on 20 Oct 2026",
  `Ravi Kumar's seat on program "Engineer Leadership" closed: the contract expired`,
  "Bank transfer QA2240UTR2 of ₹708.00 recorded against invoice WIPRO-2026-0005",
  "Invoice WIPRO-2026-0007 for ₹1,180.00 voided and written off",
  "Billing settings changed: credit limit ₹1,03,00,000.00 → ₹1,00,00,000.00",
  "Billing settings changed: credit limit ₹1,000.00 → ₹2,000.00",
  "Billing settings changed: credit limit unlimited → ₹2,000.00",
  "Organisation settings changed: recording retention",
  "Aarav Anderson's role changed: Manager → Billing admin",
  "A member (Learner) was removed from the organisation",
  "Added Karen Anderson as Learner",
  "Added a removed member as Learner",
];

const RAW = [
  /[0-9a-f]{8}-[0-9a-f]{4}-/,
  /\bc[a-z0-9]{24}\b/,
  /\d{4}-\d{2}-\d{2}T/,
  /\bpaise\b/,
  /\b[A-Z]{2,}_[A-Z]+\b/,
  /\b(ISSUED|VOID|FORGIVE|EXPIRED)\b/,
  /BillingAccount|Organization record/,
];

type Where = { where?: Record<string, unknown> };
const idsIn = vi.hoisted(() => (args: Where): string[] => {
  const id = args.where?.id;
  if (id && typeof id === "object" && "in" in id && Array.isArray(id.in)) {
    return id.in.filter((v): v is string => typeof v === "string");
  }
  return [];
});

const PEOPLE = vi.hoisted(
  () =>
    new Map([
      [MEMBER_A, "Aarav Anderson"],
      [MEMBER_B, "Ravi Kumar"],
    ]),
);

/** Users still in the organisation; an erased user is not returned. */
const USERS = vi.hoisted(() => new Map([[USER_KAREN, "Karen Anderson"]]));

const mockAuditFindMany = vi.hoisted(() =>
  vi.fn(async (_args: unknown) => AUDIT_ROWS),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgAuditLog: { findMany: (args: unknown) => mockAuditFindMany(args) },
    orgMembership: {
      findMany: async (args: Where) => {
        if (args.where?.role === "OWNER") {
          return [
            {
              organizationId: ORG,
              organization: { id: ORG, name: "Wipro Limited", slug: "wipro" },
            },
          ];
        }
        return idsIn(args)
          .filter((id) => PEOPLE.has(id))
          .map((id) => ({
            id,
            role: "MEMBER",
            persona: "LEARNER",
            user: { name: PEOPLE.get(id), email: `${id}@x.test` },
          }));
      },
    },
    user: {
      findMany: async (args: Where) =>
        idsIn(args)
          .filter((id) => USERS.has(id))
          .map((id) => ({ id, name: USERS.get(id), email: `${id}@x.test` })),
    },
    contract: {
      findMany: async (args: Where) =>
        idsIn(args).includes(CONTRACT)
          ? [{ id: CONTRACT, effectiveFrom: new Date("2026-10-01T00:00:00Z") }]
          : [],
    },
    program: {
      findMany: async (args: Where) =>
        idsIn(args).includes(PROGRAM)
          ? [
              {
                id: PROGRAM,
                name: "Engineer Leadership",
                type: "LICENSED_SEAT",
              },
            ]
          : [],
    },
    organizationInvoice: {
      findMany: async (args: Where) =>
        [
          {
            id: INVOICE_PAID,
            invoiceNumber: "WIPRO-2026-0005",
            totalPaise: BigInt(118000),
          },
          {
            id: INVOICE_VOID,
            invoiceNumber: "WIPRO-2026-0007",
            totalPaise: BigInt(118000),
          },
        ].filter((i) => idsIn(args).includes(i.id)),
    },
  },
}));

const access = vi.hoisted(() => ({
  session: { user: { id: "u-owner", timezone: "Asia/Kolkata" } },
  member: { id: "m-owner", role: "OWNER" },
  org: { id: ORG },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: async () => access,
}));

import { NextRequest } from "next/server";
import { getWorkspaceActivity } from "../../lib/data/org-workspace";
import { getOrgActivityFeed } from "../../lib/data/org-activity";
import { GET as auditGET } from "../../app/api/organizations/[orgId]/audit/route";
import { GET as activityGET } from "../../app/api/organizations/[orgId]/activity/route";

const params = { params: Promise.resolve({ orgId: ORG }) };

/** Every raw shape a stored description can carry that a printed one must not. */
const rawCodesIn = (descriptions: string[]) =>
  descriptions.flatMap((text) =>
    RAW.filter((raw) => raw.test(text)).map((raw) => `${raw}: ${text}`),
  );

describe("org audit readers describe rows in words", () => {
  it("workspace Activity", async () => {
    const page = await getWorkspaceActivity("u-owner", "Asia/Kolkata", null);
    const printed = page.data.map((r) => r.description);
    expect(printed).toEqual(EXPECTED);
    expect(rawCodesIn(printed)).toEqual([]);
  });

  it("operator Audit page", async () => {
    const res = await auditGET(
      new NextRequest(`http://x.test/api/organizations/${ORG}/audit`),
      params,
    );
    const body = (await res.json()) as { rows: { description: string }[] };
    const printed = body.rows.map((r) => r.description);
    expect(printed).toEqual(EXPECTED);
    expect(rawCodesIn(printed)).toEqual([]);
  });

  it("operator Home activity, SSR seed and client fetch alike", async () => {
    const seeded = await getOrgActivityFeed(ORG, "OWNER", "Asia/Kolkata", 50);
    expect(seeded.map((r) => r.description)).toEqual(EXPECTED);

    const res = await activityGET(
      new NextRequest(`http://x.test/api/organizations/${ORG}/activity`),
      params,
    );
    const body = (await res.json()) as { data: { description: string }[] };
    const printed = body.data.map((r) => r.description);
    expect(printed).toEqual(EXPECTED);
    expect(rawCodesIn(printed)).toEqual([]);
  });

  it("prints dates in the viewer's zone", async () => {
    const page = await getWorkspaceActivity(
      "u-owner",
      "America/New_York",
      null,
    );
    expect(page.data[1]?.description).toBe(
      "The contract starting 30 Sep 2026 expired on 19 Oct 2026",
    );
  });
});
