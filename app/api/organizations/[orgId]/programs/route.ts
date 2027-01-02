/**
 * GET  /api/organizations/[orgId]/programs
 * POST /api/organizations/[orgId]/programs
 *
 * Programs are the commercial primitive — every ProgramAssignment hangs
 * off one. v1 supports LICENSED_SEAT and CREDIT_POOL; PROJECT and
 * RETAINER are reserved in the Prisma enum for v2 but not yet accepted
 * at the create endpoint. See schema.prisma for the full subtype story.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  capabilityOf,
  defaultOverageBehaviorForFunding,
  isReachableOrgFundingPath,
  overageConfigRefusals,
} from "@/lib/enterprise/reachable-paths";
import { splitUse } from "@/lib/enterprise/program-usage";
import { PROGRAM_TYPE_LABEL } from "@/lib/labels/org-labels";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const CoveredPlanTypeSchema = z.enum([
  "CONSULTATION",
  "CLASS",
  "WEBINAR",
  "MENTORSHIP",
]);

const BillingCycleSchema = z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]);
// CHARGE_MEMBER parses so `overageConfigRefusals` can refuse it by name on every rail.
const OverageBehaviorSchema = z.enum(["BLOCK", "CHARGE_MEMBER", "CHARGE_ORG"]);

// #768 #14/#15 — overage-combo guards shared by both config schemas:
//   - CHARGE_* without a positive maxOveragePerCyclePaise = unbounded
//     runaway liability (the breaker is the only hard stop);
//   - surcharge with BLOCK = dead knob (nothing is ever charged).
// `overageBehavior` is optional at the edge: omitted means "apply the
// funding-aware default" (INVOICE → CHARGE_ORG, else BLOCK —
// `defaultOverageBehaviorForFunding`), resolved by the route after it knows
// the contract's funding source. Parse-time validation therefore treats an
// omitted behaviour as BLOCK.
const refineOverageCombo = (
  v: {
    overageBehavior?: "BLOCK" | "CHARGE_MEMBER" | "CHARGE_ORG";
    overageSurchargeBps?: number | null;
    maxOveragePerCyclePaise?: number | null;
  },
  ctx: z.RefinementCtx,
) => {
  const behavior = v.overageBehavior ?? "BLOCK";
  if (behavior !== "BLOCK") {
    if (
      v.maxOveragePerCyclePaise === null ||
      v.maxOveragePerCyclePaise === undefined ||
      v.maxOveragePerCyclePaise < 1
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["maxOveragePerCyclePaise"],
        message: `overageBehavior=${behavior} requires a positive maxOveragePerCyclePaise circuit-breaker ceiling`,
      });
    }
  } else if ((v.overageSurchargeBps ?? 0) > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["overageSurchargeBps"],
      message:
        "overageSurchargeBps has no effect with overageBehavior=BLOCK — remove it or pick CHARGE_MEMBER/CHARGE_ORG",
    });
  }
};

// Create bodies are discriminated by `type` so the nested config schema
// only accepts the right shape for each subtype. A LICENSED_SEAT body
// with creditPoolConfig fails validation at the edge, not at the DB.
const LicensedSeatConfigSchema = z
  .object({
    ratePerSeatPaise: z.coerce.number().int().min(0),
    cycle: BillingCycleSchema,
    coveredEngagementsPerCycle: z.coerce
      .number()
      .int()
      .min(0)
      .nullable()
      .optional(),
    // Omitted → funding-aware default resolved by the route
    // (`defaultOverageBehaviorForFunding`): INVOICE programmes charge the
    // org, every other rail blocks. Never silently BLOCK an INVOICE
    // programme out of its expansion revenue.
    overageBehavior: OverageBehaviorSchema.optional(),
    priceCapPerEngagementPaise: z.coerce
      .number()
      .int()
      .positive()
      .nullable()
      .optional(),
    // #775 — bps markup on the pass-through overage marginal (null = no markup).
    overageSurchargeBps: z.coerce.number().int().min(0).nullable().optional(),
    // #768 #14/#15 — per-cycle overage ceiling (circuit breaker; null = none).
    maxOveragePerCyclePaise: z.coerce
      .number()
      .int()
      .min(0)
      .nullable()
      .optional(),
  })
  .superRefine((v, ctx) => {
    // Unlimited coverage (null cap) never produces an overage — every overage
    // knob is dead config; reject rather than persist a misleading program.
    // An omitted behaviour counts as BLOCK here (the funding-aware default is
    // resolved by the route, which re-checks dead knobs against the effective
    // behaviour for unlimited caps).
    const behavior = v.overageBehavior ?? "BLOCK";
    if (
      v.coveredEngagementsPerCycle === null ||
      v.coveredEngagementsPerCycle === undefined
    ) {
      const deadKnobs: Array<[string, boolean]> = [
        ["overageBehavior", behavior !== "BLOCK"],
        ["overageSurchargeBps", (v.overageSurchargeBps ?? 0) > 0],
        [
          "maxOveragePerCyclePaise",
          v.maxOveragePerCyclePaise !== null &&
            v.maxOveragePerCyclePaise !== undefined,
        ],
        [
          "priceCapPerEngagementPaise",
          v.priceCapPerEngagementPaise !== null &&
            v.priceCapPerEngagementPaise !== undefined,
        ],
      ];
      for (const [field, isDead] of deadKnobs) {
        if (isDead) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} has no effect when coveredEngagementsPerCycle is unlimited (null)`,
          });
        }
      }
      return;
    }
    refineOverageCombo(v, ctx);
  });

// 1 credit = ₹1 = 100 paise (fixed; see schema.prisma). The pool resets
// every `cycle`. Premium-tier multipliers were dropped from v1 — bespoke
// per-expert rates live on a Program rate-card override.
//
// TODO(#715, #716): CREDIT_POOL works end-to-end at the schema + lazy-
// debit + reconcile layer, but the refund-back-to-pool path and the
// consolidated-invoice round-trip have not been acceptance-tested
// against a finance-grade tenant yet. The wizard surfaces a WIP banner
// when CREDIT_POOL is picked so operators see the soak status before
// committing a real customer to it.
const CreditPoolConfigSchema = z
  .object({
    cycle: BillingCycleSchema,
    creditBudgetPaise: z.coerce.number().int().min(100).multipleOf(100),
    creditBudgetPerCycle: z
      .never({
        message: "creditBudgetPerCycle is now creditBudgetPaise, in paise",
      })
      .optional(),
    // #775 — over-budget routing + markup + ceiling (parity with LICENSED_SEAT).
    // Omitted → funding-aware default resolved by the route (see above).
    overageBehavior: OverageBehaviorSchema.optional(),
    priceCapPerEngagementPaise: z.coerce
      .number()
      .int()
      .positive()
      .nullable()
      .optional(),
    overageSurchargeBps: z.coerce.number().int().min(0).nullable().optional(),
    maxOveragePerCyclePaise: z.coerce
      .number()
      .int()
      .min(0)
      .nullable()
      .optional(),
  })
  // Pool budgets are always finite (creditBudgetPaise ≥ 100), so only the shared
  // combo guards apply here.
  .superRefine(refineOverageCombo);

const CreateBodySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("LICENSED_SEAT"),
    contractId: z.string().min(1),
    name: z.string().min(2).max(120),
    coveredPlanTypes: z.array(CoveredPlanTypeSchema).default([]),
    licensedSeatConfig: LicensedSeatConfigSchema,
    // #751 — explicit operator acknowledgement of overlapping coverage.
    forceOverlap: z.boolean().default(false),
  }),
  z.object({
    type: z.literal("CREDIT_POOL"),
    contractId: z.string().min(1),
    name: z.string().min(2).max(120),
    coveredPlanTypes: z.array(CoveredPlanTypeSchema).default([]),
    creditPoolConfig: CreditPoolConfigSchema,
    forceOverlap: z.boolean().default(false),
  }),
]);

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  // Any ACTIVE member may call this, but only `programs.read` sees every
  // program with spend; everyone else sees the programs they hold a seat in,
  // without utilisation (#1527 P0-2).
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) return access.error;
  if (!access.org.canSponsor) {
    // Hosting-only orgs genuinely do not have programs; surface 404 so
    // the nav treats this as "feature off" rather than "forbidden".
    return NextResponse.json(
      { error: "Organization does not sponsor — no programs to list" },
      { status: 404 },
    );
  }

  const url = new URL(req.url);
  const contractId = url.searchParams.get("contractId") ?? undefined;
  // #777 §B — archived programs are hidden from the active list by default;
  // ?includeArchived=true surfaces them (history view).
  const includeArchived = url.searchParams.get("includeArchived") === "true";

  const canReadAll = hasOrgPermission(access.member, "programs.read");

  const programs = await prisma.program.findMany({
    relationLoadStrategy: "join",
    where: {
      contract: { organizationId: orgId },
      ...(contractId && { contractId }),
      ...(!includeArchived && { archivedAt: null }),
      ...(!canReadAll && {
        assignments: { some: { orgMembershipId: access.member.id } },
      }),
    },
    include: {
      licensedSeatConfig: true,
      creditPoolConfig: true,
      _count: { select: { assignments: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  // #777 §H — per-program usage across current-cycle assignments, so the list
  // can show a utilization column without a per-row round-trip. Aggregated.
  if (!canReadAll)
    return NextResponse.json(withAmountCurrency({ data: programs }));

  // ACTIVE + in-window only: a future (not-yet-started) or cancelled/rolled
  // row would inflate the capacity the utilization column derives from it.
  const now = new Date();
  const places = programs.length
    ? await prisma.programAssignment.findMany({
        where: {
          programId: { in: programs.map((p) => p.id) },
          status: "ACTIVE",
          periodStart: { lte: now },
          periodEnd: { gte: now },
        },
        select: {
          programId: true,
          engagementsUsed: true,
          consumedPaise: true,
        },
      })
    : [];

  const data = programs.map((p) => {
    const own = places.filter((a) => a.programId === p.id);
    const pool = p.creditPoolConfig;
    const each = pool
      ? Number(pool.creditBudgetPaise)
      : (p.licensedSeatConfig?.coveredEngagementsPerCycle ?? null);
    const usedBy = (a: (typeof own)[number]) =>
      pool ? Number(a.consumedPaise) : a.engagementsUsed;
    return {
      ...p,
      utilization: {
        activeAssignments: own.length,
        engagementsUsed: own.reduce((n, a) => n + a.engagementsUsed, 0),
        consumedPaise: own.reduce((n, a) => n + Number(a.consumedPaise), 0),
        // What went past each person's allowance: sessions, or paise for a
        // program that gives money.
        extra: own.reduce((n, a) => n + splitUse(usedBy(a), each).extra, 0),
      },
    };
  });

  return NextResponse.json(withAmountCurrency({ data }));
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "programs.manage",
    canSponsor: true,
    requireActive: true,
  });
  if (access.error) return access.error;

  const raw = await req.json().catch(() => null);

  const parsed = CreateBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  // Contract ownership check — same pattern as BillingAccount in
  // /contracts: reject a stolen id from another tenant before we hit
  // the FK layer with a 500. We also pull the parent's billingAccount
  // fundingSource so the reachable-path gate below can reject any
  // (capability x fundingSource x programType) combo the v0 matrix
  // (#768) doesn't sanction before it ever hits the DB.
  const contract = await prisma.contract.findUnique({
    where: { id: body.contractId },
    select: {
      organizationId: true,
      status: true,
      billingAccount: { select: { fundingSource: true } },
    },
  });
  if (!contract || contract.organizationId !== orgId) {
    return NextResponse.json(
      { error: "Contract does not belong to this organization" },
      { status: 400 },
    );
  }
  if (contract.status === "TERMINATED" || contract.status === "EXPIRED") {
    return NextResponse.json(
      { error: `Cannot attach a program to a ${contract.status} contract` },
      { status: 409 },
    );
  }

  // Single gate for every illegal (capability x fundingSource x
  // programType) combo — subsumes the old BOGUS_LICENSE_CREDIT_POOL
  // special-case (the v0 matrix #768 already excludes SPONSOR + LICENSE +
  // CREDIT_POOL). The wizard hides unreachable options; this closes the
  // API loophole so a curious client can't construct one directly.
  const capability = capabilityOf(access.org.canSponsor, access.org.canHost);
  const fundingSource = contract.billingAccount?.fundingSource ?? null;
  if (
    !capability ||
    !isReachableOrgFundingPath(capability, fundingSource, body.type)
  ) {
    return NextResponse.json(
      {
        error: `${body.type} programs are not allowed for a ${capability ?? "non-sponsoring"} organization on a ${fundingSource ?? "unknown"}-funded contract. This combination isn't part of the supported funding matrix.`,
        code: "UNREACHABLE_FUNDING_PATH",
      },
      { status: 400 },
    );
  }

  // #1458 — the matrix above sanctions the funding shape but says nothing about
  // what happens past the cap. CHARGE_MEMBER on a wallet-funded contract only
  // failed at checkout, inside the booking transaction, so the refusal landed on
  // a member who had already picked a slot. Refuse it here instead.
  //
  // Funding-aware default: an omitted behaviour becomes CHARGE_ORG on INVOICE
  // (over-cap accrues to the invoice the org already pays — expansion revenue
  // with no refused booking) and BLOCK everywhere else. An unlimited seat cap
  // can never overage, so it always falls back to BLOCK rather than demanding
  // a breaker for a charge that cannot happen. A defaulted CHARGE_ORG must
  // still satisfy the same guards as an explicit one: positive breaker
  // ceiling (parse already rejects dead knobs on unlimited caps).
  const overageConfig =
    body.type === "LICENSED_SEAT"
      ? body.licensedSeatConfig
      : body.creditPoolConfig;
  const seatCap =
    body.type === "LICENSED_SEAT"
      ? (body.licensedSeatConfig.coveredEngagementsPerCycle ?? null)
      : undefined;
  const canOverage =
    body.type !== "LICENSED_SEAT" ||
    (seatCap !== null && seatCap !== undefined);
  const effectiveOverageBehavior =
    overageConfig.overageBehavior ??
    (canOverage ? defaultOverageBehaviorForFunding(fundingSource) : "BLOCK");
  const effectiveBreaker = overageConfig.maxOveragePerCyclePaise ?? null;
  if (
    effectiveOverageBehavior !== "BLOCK" &&
    (effectiveBreaker === null ||
      effectiveBreaker === undefined ||
      effectiveBreaker < 1)
  ) {
    return NextResponse.json(
      {
        error: `overageBehavior=${effectiveOverageBehavior} requires a positive maxOveragePerCyclePaise circuit-breaker ceiling`,
        code: "OVERAGE_BREAKER_REQUIRED",
      },
      { status: 400 },
    );
  }
  const [overageRefusal] = overageConfigRefusals(
    fundingSource,
    effectiveOverageBehavior,
    overageConfig.overageSurchargeBps,
  );
  if (overageRefusal) {
    return NextResponse.json(
      {
        error: overageRefusal.message,
        code: "INVALID_OVERAGE_CONFIG",
        refusal: overageRefusal.code,
      },
      { status: 400 },
    );
  }

  // #751 — two ACTIVE programs on the same contract with intersecting
  // coveredPlanTypes make checkout's program resolution ambiguous (the
  // booking lands on whichever resolves first) and can double-entitle a
  // member. An empty coveredPlanTypes covers everything, so it intersects
  // any other program. Refuse unless the operator explicitly forces it.
  if (!body.forceOverlap) {
    const siblings = await prisma.program.findMany({
      where: {
        contractId: body.contractId,
        status: "ACTIVE",
        archivedAt: null,
      },
      select: { id: true, name: true, coveredPlanTypes: true },
    });
    const coversAll = body.coveredPlanTypes.length === 0;
    const overlapping = siblings.filter(
      (s) =>
        coversAll ||
        s.coveredPlanTypes.length === 0 ||
        s.coveredPlanTypes.some((t) => body.coveredPlanTypes.includes(t)),
    );
    if (overlapping.length > 0) {
      return NextResponse.json(
        {
          error: `Coverage overlaps ${overlapping.length} active program(s) on this contract: ${overlapping
            .map((p) => p.name)
            .join(
              ", ",
            )}. Bookings matching both resolve unpredictably. Pass forceOverlap: true to create it anyway.`,
          code: "PROGRAM_COVERAGE_OVERLAP",
          overlappingProgramIds: overlapping.map((p) => p.id),
        },
        { status: 409 },
      );
    }
  }

  const program = await prisma.$transaction(async (tx) => {
    const created = await tx.program.create({
      data: {
        contractId: body.contractId,
        type: body.type,
        name: body.name,
        coveredPlanTypes: body.coveredPlanTypes,
        ...(body.type === "LICENSED_SEAT" && {
          licensedSeatConfig: {
            create: {
              ratePerSeatPaise: body.licensedSeatConfig.ratePerSeatPaise,
              cycle: body.licensedSeatConfig.cycle,
              coveredEngagementsPerCycle:
                body.licensedSeatConfig.coveredEngagementsPerCycle ?? null,
              overageBehavior: effectiveOverageBehavior,
              priceCapPerEngagementPaise:
                body.licensedSeatConfig.priceCapPerEngagementPaise ?? null,
              overageSurchargeBps:
                body.licensedSeatConfig.overageSurchargeBps ?? null,
              maxOveragePerCyclePaise:
                body.licensedSeatConfig.maxOveragePerCyclePaise ?? null,
            },
          },
        }),
        ...(body.type === "CREDIT_POOL" && {
          creditPoolConfig: {
            create: {
              cycle: body.creditPoolConfig.cycle,
              creditBudgetPaise: body.creditPoolConfig.creditBudgetPaise,
              overageBehavior: effectiveOverageBehavior,
              ...(body.creditPoolConfig.priceCapPerEngagementPaise !==
                undefined && {
                priceCapPerEngagementPaise:
                  body.creditPoolConfig.priceCapPerEngagementPaise,
              }),
              overageSurchargeBps:
                body.creditPoolConfig.overageSurchargeBps ?? null,
              maxOveragePerCyclePaise:
                body.creditPoolConfig.maxOveragePerCyclePaise ?? null,
            },
          },
        }),
      },
      include: {
        licensedSeatConfig: true,
        creditPoolConfig: true,
      },
    });

    await tx.orgAuditLog.create({
      data: {
        organizationId: orgId,
        actorOrgMembershipId: access.member.id,
        category: "PROGRAM",
        action: AUDIT_ACTIONS.PROGRAM.PROGRAM_CREATED,
        description: `Program "${created.name}" (${PROGRAM_TYPE_LABEL[created.type]}) created`,
        details: {
          programId: created.id,
          contractId: body.contractId,
          type: body.type,
        },
      },
    });

    return created;
  });

  return NextResponse.json(withAmountCurrency({ program }), { status: 201 });
}
