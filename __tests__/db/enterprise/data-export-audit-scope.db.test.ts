/**
 * The people export on real Postgres: its audit log holds the rows the
 * requester's role reads anywhere else, sanitised the same way.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { OrgRole } from "@prisma/client";

import prisma from "../../../lib/prisma";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { processDataExports } from "../../../scripts/cleanup/process-data-exports";
import { addMember, seedSponsorOrg } from "./harness-sponsor";

const uploads = vi.hoisted((): string[] => []);
vi.mock("../../../lib/supabase-storage-core", () => ({
  __esModule: true,
  supabaseAdmin: null,
  ensureBucketExists: async () => true,
  removeObjects: async () => true,
  adminStorage: () => ({
    from: () => ({
      upload: async (_path: string, body: string) => {
        uploads.push(body);
        return { error: null };
      },
    }),
  }),
}));

const { INVOICE } = AUDIT_ACTIONS;
const marker = randomUUID().slice(0, 8);
const DRAFT = `INV-DRAFT-${marker}`;
const ISSUED = `INV-ISSUED-${marker}`;
const INTERNAL = `internal-${marker}`;

let orgId = "";
const requesters: Partial<Record<OrgRole, string>> = {};

beforeAll(async () => {
  const org = await seedSponsorOrg();
  orgId = org.orgId;
  requesters.OWNER = org.owner.membershipId;
  requesters.MAINTAINER = (await addMember(orgId, "MAINTAINER")).membershipId;
  const invoice = (number: string, status: string) => ({
    organizationId: orgId,
    category: "INVOICE" as const,
    action: INVOICE.INVOICE_GENERATED,
    description: `Invoice ${number}`,
    details: { invoiceNumber: number, status },
  });
  await prisma.orgAuditLog.createMany({
    data: [
      invoice(DRAFT, "DRAFT"),
      invoice(ISSUED, "ISSUED"),
      {
        organizationId: orgId,
        category: "SYSTEM",
        action: AUDIT_ACTIONS.SYSTEM.DATA_EXPORT_FAILED,
        description: `Export failed: Invalid \`prisma.payment.findMany()\` invocation ${INTERNAL}`,
        details: { exportId: marker, error: INTERNAL, stack: INTERNAL },
      },
    ],
  });
});

async function peopleExport(role: OrgRole) {
  await prisma.orgDataExportJob.create({
    data: {
      organizationId: orgId,
      requestedByOrgMembershipId: requesters[role]!,
      kind: "PEOPLE",
    },
  });
  uploads.length = 0;
  expect(await processDataExports()).toMatchObject({ succeeded: 1 });
  return uploads[0]!;
}

describe("the people export's audit log", () => {
  it.each<[OrgRole, boolean]>([
    ["MAINTAINER", false],
    ["OWNER", true],
  ])("follows the rows a %s reads", async (role, seesDraft) => {
    const bundle = await peopleExport(role);
    expect(bundle).toContain(ISSUED);
    expect(bundle.includes(DRAFT)).toBe(seesDraft);
    expect(bundle).not.toContain(INTERNAL);
    expect(bundle).toContain(`"exportId": "${marker}"`);
  });
});
