import { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { byCodeUnit } from "@/lib/scheduling/code-unit-order";

/** The rows a request or trial insert references, other than the expert's profile. */
export interface RequestParents {
  /** The learner's and the expert's accounts (the participants' foreign keys). */
  userIds: readonly string[];
  consulteeProfileId: string;
  /** The organisation the appointment or trial is tagged with, or null. */
  organizationId: string | null;
  plan: { kind: "CONSULTATION" | "SUBSCRIPTION"; id: string };
}

/**
 * Takes now the key-share locks the request's inserts would otherwise wait for
 * after its lead is decided, so a plan `FOR UPDATE`, an organisation's slug
 * save or a delete in flight is waited out first. Accounts, then the learner's
 * profile, then the tagged organisation, then the plan, each before the expert's
 * standing read: the order the account, organisation and expert deletes lock them in.
 */
export async function lockRequestParentsInTx(
  tx: Pick<Tx, "$executeRaw">,
  parents: RequestParents,
): Promise<void> {
  const userIds = [...new Set(parents.userIds)].sort(byCodeUnit);
  await tx.$executeRaw`SELECT 1 FROM users WHERE "id" IN (${Prisma.join(userIds)}) ORDER BY "id" FOR KEY SHARE`;
  await tx.$executeRaw`SELECT 1 FROM "ConsulteeProfile" WHERE "id" = ${parents.consulteeProfileId} FOR KEY SHARE`;
  if (parents.organizationId) {
    await tx.$executeRaw`SELECT 1 FROM "organizations" WHERE "id" = ${parents.organizationId} FOR KEY SHARE`;
  }
  if (parents.plan.kind === "CONSULTATION") {
    await tx.$executeRaw`SELECT 1 FROM "ConsultationPlan" WHERE "id" = ${parents.plan.id} FOR KEY SHARE`;
  } else {
    await tx.$executeRaw`SELECT 1 FROM "SubscriptionPlan" WHERE "id" = ${parents.plan.id} FOR KEY SHARE`;
  }
}
