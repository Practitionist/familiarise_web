import { NextResponse } from "next/server";
import { z } from "zod";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type Tx } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { getSession } from "@/lib/auth-server";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { isActiveOrgExpert } from "@/lib/enterprise/membership-guards";
import {
  applyRateLimit,
  documentCommitLimiter,
  documentUploadLimiter,
} from "@/lib/rate-limit";
import { deletePlanMaterial, type PlanType } from "@/lib/supabase";
import { generateStorageFileName } from "@/lib/supabase-storage-core";
import {
  discardStaged,
  grantKeyPrefix,
  isGrantKey,
  isKeyOfGrant,
  settlePublishedWrite,
  signStagedUpload,
  withStagedClaim,
} from "@/lib/storage/upload-staging";
import {
  FileRouteError,
  answerFileRoute,
  fileApiError,
  parseJsonBody,
} from "@/lib/documents/api-error";
import { validateUploadFile } from "@/lib/documents/file-policy";
import {
  MaterialCommitSchema,
  MaterialFileSchema,
  MaterialListQuerySchema,
  MaterialOrderSchema,
  MaterialReplaceSchema,
  MaterialUpdateSchema,
  MaterialUploadUrlSchema,
} from "@/schemas/plan-materials";
import {
  MaterialScopeSchema,
  WEBINAR_SESSION_COUNT,
  batchLabel,
  curriculumTitle,
  scopeColumns,
  scopeLimit,
  sessionLabel,
  type MaterialScope,
  type SessionPlanKind,
} from "@/lib/plans/material-scope";
import { planMaterialFolder } from "@/lib/plans/material-folder";
import {
  isUnerasedUser,
  lockUnerasedUserTx,
} from "@/lib/compliance/erasure/live-owner";
import { newId } from "@/lib/ids/new-id";
import { isId } from "@/schemas/common/id";

// Type definitions
export interface PlanMaterialsConfig {
  planType: PlanType;
  planIdField: string;
  planModel:
    "consultationPlan" | "mentorshipPlan" | "webinarPlan" | "classPlan";
}

/**
 * Audit metadata when an organization operator manages a plan's materials.
 * Null when the plan's own consultant manages materials directly.
 */
interface OrgMaterialActor {
  organizationId: string;
  orgMembershipId: string;
  expertProfileId: string;
  planType: PlanType;
  planId: string;
}

type MaterialAccess =
  | { allowed: false; error: string }
  | {
      allowed: true;
      organizationId: string | null;
      orgActor: OrgMaterialActor | null;
    };

interface MaterialPlan {
  id: string;
  expertProfile: { id: string; userId: string } | null;
  organizationId: string | null;
}

/**
 * Grants access to either the owning consultant (on an org-owned plan, only
 * while an ACTIVE EXPERT member) or an organization operator holding
 * `materials.manage.orgPlan` over an org-owned plan.
 */
async function resolvePlanAccess(
  userId: string,
  plan: MaterialPlan | null,
  planType: PlanType,
): Promise<MaterialAccess> {
  if (!plan?.expertProfile) {
    return { allowed: false, error: "Plan not found" };
  }
  if (
    plan.expertProfile.userId === userId &&
    (!plan.organizationId ||
      (await isActiveOrgExpert(
        prisma,
        plan.organizationId,
        plan.expertProfile.id,
      )))
  ) {
    return {
      allowed: true,
      organizationId: plan.organizationId,
      orgActor: null,
    };
  }
  if (plan.organizationId) {
    const access = await requireOrgAccess(plan.organizationId, {
      permission: "materials.manage.orgPlan",
    });
    if (!access.error) {
      return {
        allowed: true,
        organizationId: plan.organizationId,
        orgActor: {
          organizationId: plan.organizationId,
          orgMembershipId: access.member.id,
          expertProfileId: plan.expertProfile.id,
          planType,
          planId: plan.id,
        },
      };
    }
  }
  return {
    allowed: false,
    error: "You don't have permission to manage this plan's materials",
  };
}

const PLAN_SELECT = {
  id: true,
  expertProfile: { select: { id: true, userId: true } },
  organizationId: true,
} as const;

/**
 * Verify the user may manage this plan's materials. Returns the plan's
 * organizationId so uploads can mirror the denormalized
 * `PlanMaterial.organizationId` tag.
 */
async function verifyMaterialManageAccess(
  userId: string,
  planId: string,
  config: PlanMaterialsConfig,
): Promise<MaterialAccess> {
  try {
    let plan: MaterialPlan | null = null;
    switch (config.planModel) {
      case "consultationPlan":
        plan = await prisma.consultationPlan.findFirst({
          where: { id: planId },
          select: PLAN_SELECT,
        });
        break;
      case "mentorshipPlan":
        plan = await prisma.mentorshipPlan.findFirst({
          where: { id: planId },
          select: PLAN_SELECT,
        });
        break;
      case "webinarPlan":
        plan = await prisma.webinarPlan.findFirst({
          where: { id: planId },
          select: PLAN_SELECT,
        });
        break;
      case "classPlan":
        plan = await prisma.classPlan.findFirst({
          where: { id: planId },
          select: PLAN_SELECT,
        });
        break;
    }
    return await resolvePlanAccess(userId, plan, config.planType);
  } catch (error) {
    console.error("Error verifying material access:", error);
    return { allowed: false, error: "Failed to verify access" };
  }
}

/** Row-level variant for delete/update: resolves via the material's plan FKs. */
async function resolveMaterialRowAccess(
  userId: string,
  materialId: string,
): Promise<
  | { status: "not_found" }
  | { status: "denied" }
  | {
      status: "allowed";
      storagePath: string;
      fileName: string;
      planType: PlanType;
      planId: string;
      orgActor: OrgMaterialActor | null;
    }
> {
  const material = await prisma.planMaterial.findUnique({
    relationLoadStrategy: "join",
    where: { id: materialId },
    select: {
      storagePath: true,
      originalName: true,
      consultationPlan: { select: PLAN_SELECT },
      mentorshipPlan: { select: PLAN_SELECT },
      webinarPlan: { select: PLAN_SELECT },
      classPlan: { select: PLAN_SELECT },
    },
  });
  if (!material) return { status: "not_found" };

  const candidates: Array<[PlanType, MaterialPlan | null]> = [
    ["consultation", material.consultationPlan],
    ["subscription", material.mentorshipPlan],
    ["webinar", material.webinarPlan],
    ["class", material.classPlan],
  ];
  const [planType, plan] = candidates.find(([, p]) => p !== null) ?? [
    "class",
    null,
  ];
  if (!plan) return { status: "not_found" };

  const access = await resolvePlanAccess(userId, plan, planType);
  if (!access.allowed) return { status: "denied" };
  return {
    status: "allowed",
    storagePath: material.storagePath,
    fileName: material.originalName,
    planType,
    planId: plan.id,
    orgActor: access.orgActor,
  };
}

const MATERIAL_AUDIT_ACTIONS = [
  AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_ADDED,
  AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_UPDATED,
  AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_REMOVED,
];

/**
 * Records an organization operator's material change against the owning
 * consultant's membership so the consultant's dashboard surfaces `orgChanges`.
 */
async function auditOrgMaterialChange(
  tx: Pick<Tx, "orgAuditLog" | "orgMembership">,
  actor: OrgMaterialActor,
  change: {
    action: (typeof MATERIAL_AUDIT_ACTIONS)[number];
    materialId: string;
    fileName: string;
  },
): Promise<void> {
  const expert = await tx.orgMembership.findFirst({
    where: {
      organizationId: actor.organizationId,
      expertProfileId: actor.expertProfileId,
    },
    select: { id: true },
  });
  await tx.orgAuditLog.create({
    data: {
      organizationId: actor.organizationId,
      actorOrgMembershipId: actor.orgMembershipId,
      targetOrgMembershipId: expert?.id ?? null,
      category: "CATALOG",
      action: change.action,
      description: `Plan material ${change.fileName} ${CHANGE_KIND[change.action]}`,
      details: {
        planType: actor.planType,
        planId: actor.planId,
        materialId: change.materialId,
        fileName: change.fileName,
      },
    },
  });
}

/** One org change to a plan material, as the plan's consultant sees it. */
export interface OrgMaterialChange {
  action: "added" | "updated" | "removed";
  materialId: string | null;
  fileName: string | null;
  orgName: string;
  actorName: string | null;
  at: Date;
}

const CHANGE_KIND: Record<string, OrgMaterialChange["action"]> = {
  [AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_ADDED]: "added",
  [AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_UPDATED]: "updated",
  [AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_REMOVED]: "removed",
};

function detailString(details: unknown, key: string): string | null {
  if (!details || typeof details !== "object") return null;
  const value = (details as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

/** Recent organization-operated changes to this plan's materials. */
async function orgChangesForPlan(
  organizationId: string,
  planId: string,
): Promise<OrgMaterialChange[]> {
  const rows = await prisma.orgAuditLog.findMany({
    where: {
      organizationId,
      category: "CATALOG",
      action: { in: MATERIAL_AUDIT_ACTIONS },
      details: { path: ["planId"], equals: planId },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: {
      action: true,
      createdAt: true,
      details: true,
      actorOrgMembershipId: true,
      organization: { select: { name: true } },
    },
  });
  if (rows.length === 0) return [];

  const actorIds = [
    ...new Set(
      rows
        .map((r) => r.actorOrgMembershipId)
        // A platform admin's stub id is a label, not a membership.
        .filter((id): id is string => id !== null && isId(id)),
    ),
  ];
  const actors = await prisma.orgMembership.findMany({
    where: { id: { in: actorIds } },
    select: { id: true, user: { select: { name: true } } },
  });
  const actorName = new Map(actors.map((a) => [a.id, a.user.name]));

  return rows.map((r) => ({
    action: CHANGE_KIND[r.action] ?? "updated",
    materialId: detailString(r.details, "materialId"),
    fileName: detailString(r.details, "fileName"),
    orgName: r.organization.name,
    actorName: r.actorOrgMembershipId
      ? (actorName.get(r.actorOrgMembershipId) ?? null)
      : null,
    at: r.createdAt,
  }));
}

async function lockPlanRowForUpdate(
  tx: Tx,
  planModel: PlanMaterialsConfig["planModel"],
  planId: string,
): Promise<void> {
  if (planModel === "consultationPlan") {
    await tx.$executeRaw`SELECT 1 FROM "ConsultationPlan" WHERE id = ${planId} FOR UPDATE`;
  } else if (planModel === "mentorshipPlan") {
    await tx.$executeRaw`SELECT 1 FROM "MentorshipPlan" WHERE id = ${planId} FOR UPDATE`;
  } else if (planModel === "webinarPlan") {
    await tx.$executeRaw`SELECT 1 FROM "WebinarPlan" WHERE id = ${planId} FOR UPDATE`;
  } else {
    await tx.$executeRaw`SELECT 1 FROM "ClassPlan" WHERE id = ${planId} FOR UPDATE`;
  }
}

/** What list and mutation responses carry: never the storage path or a stored link. */
const MATERIAL_PUBLIC_SELECT = {
  id: true,
  originalName: true,
  fileSize: true,
  mimeType: true,
  description: true,
  order: true,
  sessionOrdinal: true,
  classId: true,
  webinarId: true,
  isStorageMissing: true,
  uploadedAt: true,
  updatedAt: true,
} as const satisfies Prisma.PlanMaterialSelect;

const PLAN_MODEL: Record<
  PlanType,
  Pick<PlanMaterialsConfig, "planIdField" | "planModel">
> = {
  consultation: {
    planIdField: "consultationPlanId",
    planModel: "consultationPlan",
  },
  subscription: {
    planIdField: "mentorshipPlanId",
    planModel: "mentorshipPlan",
  },
  webinar: { planIdField: "webinarPlanId", planModel: "webinarPlan" },
  class: { planIdField: "classPlanId", planModel: "classPlan" },
};

function sessionPlanKind(
  planModel: PlanMaterialsConfig["planModel"],
): SessionPlanKind | null {
  if (planModel === "classPlan") return "class";
  if (planModel === "webinarPlan") return "webinar";
  return null;
}

/** Only class and webinar plans have sessions to scope a file to. */
function refuseScopeOnSessionlessPlan(
  planModel: PlanMaterialsConfig["planModel"],
  scope: MaterialScope | null | undefined,
): void {
  if (scope && !sessionPlanKind(planModel)) {
    throw new FileRouteError("MATERIAL_SCOPE_UNSUPPORTED");
  }
}

/** A class plan's scope names a batch, never a webinar run, and the reverse. */
function refuseBatchOfOtherPlanKind(
  planModel: PlanMaterialsConfig["planModel"],
  scope: MaterialScope,
): void {
  const kind = sessionPlanKind(planModel);
  if (
    (kind === "class" && scope.webinarId) ||
    (kind === "webinar" && scope.classId)
  ) {
    throw new FileRouteError("MATERIAL_SCOPE_INVALID");
  }
}

/** The rows of one scope of one plan. */
function scopeWhere(
  planIdField: string,
  planId: string,
  scope: MaterialScope | null,
): Prisma.PlanMaterialWhereInput {
  return { [planIdField]: planId, ...scopeColumns(scope) };
}

type ScopeReader = Pick<Tx, "classPlan" | "class" | "webinar">;

/**
 * A scope's session is within the plan's session count and its batch is one
 * of this plan's live batches. Called under the plan row lock on commit and edit.
 */
async function assertScopeOnPlan(
  db: ScopeReader,
  planModel: PlanMaterialsConfig["planModel"],
  planId: string,
  scope: MaterialScope | null,
): Promise<void> {
  if (!scope) return;
  const kind = sessionPlanKind(planModel);
  if (!kind) throw new FileRouteError("MATERIAL_SCOPE_UNSUPPORTED");
  refuseBatchOfOtherPlanKind(planModel, scope);
  let sessionCount = WEBINAR_SESSION_COUNT;
  if (kind === "class") {
    const plan = await db.classPlan.findUnique({
      where: { id: planId },
      select: { totalSessions: true },
    });
    if (!plan) throw new FileRouteError("NOT_FOUND");
    sessionCount = plan.totalSessions;
    if (scope.classId) {
      const batches = await db.class.count({
        where: { id: scope.classId, classPlanId: planId, deletedAt: null },
      });
      if (batches !== 1) throw new FileRouteError("MATERIAL_SCOPE_INVALID");
    }
  } else if (scope.webinarId) {
    const runs = await db.webinar.count({
      where: { id: scope.webinarId, webinarPlanId: planId, deletedAt: null },
    });
    if (runs !== 1) throw new FileRouteError("MATERIAL_SCOPE_INVALID");
  }
  if (scope.sessionOrdinal > sessionCount) {
    throw new FileRouteError("MATERIAL_SCOPE_INVALID");
  }
}

/** A batch of another plan fails the composite batch key (P2003); the answer stays the typed scope refusal. */
function scopeKeyRefusal(error: unknown): unknown {
  return error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2003"
    ? new FileRouteError("MATERIAL_SCOPE_INVALID")
    : error;
}

function limitReached(scope: MaterialScope | null): FileRouteError {
  return new FileRouteError(
    scope ? "SESSION_MATERIAL_LIMIT_REACHED" : "MATERIAL_LIMIT_REACHED",
  );
}

/** A session-plan's sessions and batches, so the editor can name every scope. */
interface MaterialScopeOptions {
  kind: SessionPlanKind;
  sessionCount: number;
  sessions: { ordinal: number; label: string }[];
  batches: { id: string; label: string; cancelled: boolean }[];
}

async function readScopeOptions(
  planModel: PlanMaterialsConfig["planModel"],
  planId: string,
): Promise<MaterialScopeOptions | null> {
  const now = new Date();
  if (planModel === "classPlan") {
    const plan = await prisma.classPlan.findUnique({
      where: { id: planId },
      select: {
        totalSessions: true,
        classContents: {
          select: { order: true, title: true },
          orderBy: { order: "asc" },
        },
        classes: {
          where: { deletedAt: null },
          select: { id: true, status: true, schedulingPeriodStartsAt: true },
          orderBy: [{ schedulingPeriodStartsAt: "asc" }, { createdAt: "asc" }],
        },
      },
    });
    if (!plan) return null;
    return {
      kind: "class",
      sessionCount: plan.totalSessions,
      sessions: Array.from({ length: plan.totalSessions }, (_, i) => ({
        ordinal: i + 1,
        label: sessionLabel(i + 1, curriculumTitle(i + 1, plan.classContents)),
      })),
      batches: plan.classes.map((c) => ({
        id: c.id,
        label: batchLabel("class", c.schedulingPeriodStartsAt, now),
        cancelled: c.status === "CANCELLED",
      })),
    };
  }
  if (planModel === "webinarPlan") {
    const plan = await prisma.webinarPlan.findUnique({
      relationLoadStrategy: "join",
      where: { id: planId },
      select: {
        webinars: {
          where: { deletedAt: null },
          select: {
            id: true,
            status: true,
            appointment: {
              select: {
                occurrences: {
                  where: { deletedAt: null },
                  orderBy: { ordinal: "asc" },
                  take: 1,
                  select: { startsAt: true },
                },
              },
            },
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (!plan) return null;
    const startOf = (w: (typeof plan.webinars)[number]) =>
      w.appointment?.occurrences[0]?.startsAt ?? null;
    const runs = [...plan.webinars].sort(
      (a, b) =>
        (startOf(a)?.getTime() ?? Number.MAX_SAFE_INTEGER) -
        (startOf(b)?.getTime() ?? Number.MAX_SAFE_INTEGER),
    );
    return {
      kind: "webinar",
      sessionCount: WEBINAR_SESSION_COUNT,
      sessions: [{ ordinal: 1, label: sessionLabel(1) }],
      batches: runs.map((w) => ({
        id: w.id,
        label: batchLabel("webinar", startOf(w), now),
        cancelled: w.status === "CANCELLED",
      })),
    };
  }
  return null;
}

function policyMimeType(file: {
  originalName: string;
  mimeType: string;
  fileSize: number;
}): string {
  const policy = validateUploadFile({
    size: file.fileSize,
    type: file.mimeType,
    name: file.originalName,
  });
  if (!policy.ok) throw new FileRouteError(policy.code);
  return policy.mimeType;
}

/** Commits take only a grant key minted for this plan's folder, never a published key. */
function requireGrantKey(planType: PlanType, planId: string, path: string) {
  if (!isGrantKey(planMaterialFolder(planType, planId), path)) {
    throw new FileRouteError("INVALID_INPUT");
  }
}

/**
 * Checks a claim copy of the plan's staged grant (a refused one is deleted
 * from staging) and copies the claim to a fresh key; the caller writes that
 * key or discards it.
 */
async function publishMaterialObject(
  planType: PlanType,
  planId: string,
  file: z.infer<typeof MaterialFileSchema>,
) {
  const claimedMimeType = policyMimeType(file);
  requireGrantKey(planType, planId, file.storagePath);
  return withStagedClaim(
    "documents",
    file.storagePath,
    "plan-material-commit",
    async (claim) => {
      const verified = await claim.verify(claimedMimeType);
      if (!verified.ok) throw new FileRouteError(verified.code);
      const copy = await claim.publish();
      if (!copy) throw new FileRouteError("STORAGE_UNAVAILABLE");
      return {
        fileSize: verified.fileSize,
        mimeType: verified.mimeType,
        fileName: copy.key.slice(copy.key.lastIndexOf("/") + 1),
        copy,
      };
    },
  );
}

async function requireSessionUser(): Promise<string> {
  const session = await getSession();
  if (!session?.user?.id) throw new FileRouteError("UNAUTHORIZED");
  return session.user.id;
}

async function requirePlanManager(
  userId: string,
  planId: string,
  config: PlanMaterialsConfig,
) {
  const access = await verifyMaterialManageAccess(userId, planId, config);
  if (!access.allowed) throw new FileRouteError("FORBIDDEN");
  return access;
}

async function requireMaterialManager(userId: string, materialId: string) {
  const access = await resolveMaterialRowAccess(userId, materialId);
  if (access.status === "not_found") throw new FileRouteError("NOT_FOUND");
  if (access.status === "denied") throw new FileRouteError("FORBIDDEN");
  return access;
}

/**
 * GET: the plan's materials in display order, for people who manage them, with
 * the plan's sessions and batches on a class or webinar plan. Query
 * `sessionOrdinal` (plus `classId` or `webinarId`) narrows it to one scope.
 */
export function handleGetMaterials(
  request: Request,
  planId: string,
  config: PlanMaterialsConfig,
): Promise<Response> {
  return answerFileRoute(async () => {
    const userId = await requireSessionUser();
    const access = await requirePlanManager(userId, planId, config);
    const query = MaterialListQuerySchema.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (!query.success) throw new FileRouteError("INVALID_INPUT");
    const { sessionOrdinal, classId, webinarId } = query.data;
    let filter: Prisma.PlanMaterialWhereInput = {
      [config.planIdField]: planId,
    };
    if (sessionOrdinal !== undefined || classId || webinarId) {
      const scope = MaterialScopeSchema.safeParse({
        sessionOrdinal,
        ...(classId ? { classId } : {}),
        ...(webinarId ? { webinarId } : {}),
      });
      if (!scope.success) throw new FileRouteError("INVALID_INPUT");
      refuseScopeOnSessionlessPlan(config.planModel, scope.data);
      refuseBatchOfOtherPlanKind(config.planModel, scope.data);
      filter = scopeWhere(config.planIdField, planId, scope.data);
    }
    const [data, scopeOptions] = await Promise.all([
      prisma.planMaterial.findMany({
        where: filter,
        orderBy: [{ order: "asc" }, { uploadedAt: "asc" }],
        select: MATERIAL_PUBLIC_SELECT,
      }),
      readScopeOptions(config.planModel, planId),
    ]);
    const orgChanges =
      access.orgActor === null && access.organizationId
        ? await orgChangesForPlan(access.organizationId, planId)
        : undefined;
    return NextResponse.json({
      data,
      orgChanges,
      ...(scopeOptions ? { scopeOptions } : {}),
    });
  }, "plans");
}

/** POST upload-url: a staging upload slot under the plan's folder; its link cannot replace an existing object. */
export function handleMaterialUploadUrl(
  request: Request,
  planId: string,
  config: PlanMaterialsConfig,
): Promise<Response> {
  return answerFileRoute(async () => {
    const userId = await requireSessionUser();
    const limited = await applyRateLimit(documentUploadLimiter, userId);
    if (limited) return limited;
    await requirePlanManager(userId, planId, config);
    const body = await parseJsonBody(request, MaterialUploadUrlSchema);
    const mimeType = policyMimeType(body);
    // An early answer before the upload; the commit repeats it under the plan lock.
    await assertScopeOnPlan(
      prisma,
      config.planModel,
      planId,
      body.scope ?? null,
    );
    const storagePath = `${planMaterialFolder(config.planType, planId)}/${generateStorageFileName(mimeType)}`;
    const signed = await signStagedUpload(
      "documents",
      storagePath,
      "plan-material-upload-url",
    );
    if (!signed) throw new FileRouteError("STORAGE_UNAVAILABLE");
    return NextResponse.json(
      { uploadUrl: signed.signedUrl, storagePath, mimeType },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }, "plans");
}

/**
 * A personal plan's only manager is its owner, and erasure deletes that plan's
 * materials, so an erased committer writes nothing and its staged object goes.
 */
async function refuseErasedCommitter(
  userId: string,
  stagedPath: string,
): Promise<void> {
  if (await isUnerasedUser(userId)) return;
  await discardStaged("documents", stagedPath);
  throw new FileRouteError("FORBIDDEN");
}

/** First in a commit's transaction: the write lands only while the committer is not erased. */
async function lockUnerasedCommitterTx(tx: Tx, userId: string): Promise<void> {
  if (!(await lockUnerasedUserTx(tx, userId))) {
    throw new FileRouteError("FORBIDDEN");
  }
}

/** A scope refusal proves nothing about the uploaded bytes: a corrected retry may commit the same grant. */
function isScopeRefusal(error: unknown): error is FileRouteError {
  return (
    error instanceof FileRouteError &&
    (error.code === "MATERIAL_SCOPE_INVALID" ||
      error.code === "MATERIAL_SCOPE_UNSUPPORTED")
  );
}

/** Runs a commit's transaction; a scope refusal it threw rolled it back and is answered, not thrown. */
async function scopeRefusalAsResult<T>(
  run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; refusal: FileRouteError }> {
  try {
    return { ok: true, value: await run() };
  } catch (caught) {
    const error = scopeKeyRefusal(caught);
    if (isScopeRefusal(error)) return { ok: false, refusal: error };
    throw error;
  }
}

/** POST: commits an uploaded object as the plan's next material. */
export function handleUploadMaterial(
  request: Request,
  planId: string,
  config: PlanMaterialsConfig,
): Promise<Response> {
  return answerFileRoute(async () => {
    const userId = await requireSessionUser();
    const limited = await applyRateLimit(documentCommitLimiter, userId);
    // A rate-limited commit keeps its object: the client retries the same path.
    if (limited) return limited;
    const access = await requirePlanManager(userId, planId, config);
    const body = await parseJsonBody(request, MaterialCommitSchema);
    const whereClause: Prisma.PlanMaterialWhereInput = {
      [config.planIdField]: planId,
    };

    // A corrected retry may commit this same upload; preflight refusal preserves it.
    policyMimeType(body);
    const scope = body.scope ?? null;
    refuseScopeOnSessionlessPlan(config.planModel, scope);
    requireGrantKey(config.planType, planId, body.storagePath);
    await refuseErasedCommitter(userId, body.storagePath);
    const ofGrant: Prisma.PlanMaterialWhereInput = {
      ...whereClause,
      storagePath: { startsWith: grantKeyPrefix(body.storagePath) },
    };
    // A lookup failure is ambiguous; keep the staged object for a retry.
    const committed = await prisma.planMaterial.findFirst({
      where: ofGrant,
      select: MATERIAL_PUBLIC_SELECT,
    });
    if (committed) return NextResponse.json({ data: committed });

    const stored = await publishMaterialObject(config.planType, planId, body);
    // Erasure and limit refusals are thrown inside the transaction and delete the copy and the staged
    // object; a scope refusal deletes only the copy, so a corrected retry can commit the same grant.
    const outcome = await settlePublishedWrite(
      stored.copy,
      [FileRouteError],
      () =>
        scopeRefusalAsResult(() =>
          prisma.$transaction(async (tx) => {
            await lockUnerasedCommitterTx(tx, userId);
            await lockPlanRowForUpdate(tx, config.planModel, planId);
            // A replay of a commit whose response was lost returns the row the
            // first attempt wrote, instead of a duplicate.
            const replayed = await tx.planMaterial.findFirst({
              where: ofGrant,
              select: MATERIAL_PUBLIC_SELECT,
            });
            if (replayed) return { row: replayed, created: false };
            await assertScopeOnPlan(tx, config.planModel, planId, scope);
            const inScope = scopeWhere(config.planIdField, planId, scope);
            const existing = await tx.planMaterial.count({ where: inScope });
            if (existing >= scopeLimit(scope)) throw limitReached(scope);
            const maxOrder = await tx.planMaterial.aggregate({
              where: inScope,
              _max: { order: true },
            });
            const id = newId();
            const row = await tx.planMaterial.create({
              data: {
                id,
                fileName: stored.fileName,
                originalName: body.originalName,
                fileSize: stored.fileSize,
                mimeType: stored.mimeType,
                storagePath: stored.copy.key,
                description: body.description || null,
                order: (maxOrder._max.order ?? -1) + 1,
                organizationId: access.organizationId,
                ...scopeColumns(scope),
                [config.planIdField]: planId,
              } as Prisma.PlanMaterialUncheckedCreateInput,
              select: MATERIAL_PUBLIC_SELECT,
            });
            if (access.orgActor) {
              await auditOrgMaterialChange(tx, access.orgActor, {
                action: AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_ADDED,
                materialId: row.id,
                fileName: row.originalName,
              });
            }
            return { row, created: true };
          }),
        ),
      (result) => {
        if (!result.ok) return "lost";
        return result.value.created ? "written" : "replayed";
      },
    );
    if (!outcome.ok) throw outcome.refusal;
    return NextResponse.json(
      { data: outcome.value.row },
      { status: outcome.value.created ? 201 : 200 },
    );
  }, "plans");
}

/** PUT order: sets one scope's order; the ids must be exactly that scope's materials. */
export function handleReorderMaterials(
  request: Request,
  planId: string,
  config: PlanMaterialsConfig,
): Promise<Response> {
  return answerFileRoute(async () => {
    const userId = await requireSessionUser();
    const access = await requirePlanManager(userId, planId, config);
    const body = await parseJsonBody(request, MaterialOrderSchema);
    const { orderedIds } = body;
    const scope = body.scope ?? null;
    refuseScopeOnSessionlessPlan(config.planModel, scope);
    const whereClause = scopeWhere(config.planIdField, planId, scope);
    await prisma.$transaction(async (tx) => {
      await lockPlanRowForUpdate(tx, config.planModel, planId);
      const current = await tx.planMaterial.findMany({
        where: whereClause,
        select: { id: true },
      });
      const ids = new Set(current.map((m) => m.id));
      if (
        current.length !== orderedIds.length ||
        !orderedIds.every((id) => ids.has(id))
      ) {
        throw new FileRouteError("INVALID_INPUT");
      }
      for (const [order, id] of orderedIds.entries()) {
        await tx.planMaterial.updateMany({
          where: { id, ...whereClause },
          data: { order },
        });
      }
      if (access.orgActor) {
        await auditOrgMaterialChange(tx, access.orgActor, {
          action: AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_UPDATED,
          materialId: orderedIds[0]!,
          fileName: "Order of files",
        });
      }
    });
    return NextResponse.json({ data: { orderedIds } });
  }, "plans");
}

/** DELETE: row and audit first, then the object; the orphan sweep catches a failed object delete. */
export function handleDeleteMaterial(materialId: string): Promise<Response> {
  return answerFileRoute(async () => {
    const userId = await requireSessionUser();
    const access = await requireMaterialManager(userId, materialId);
    const { orgActor, fileName } = access;
    await prisma.$transaction(async (tx) => {
      await tx.planMaterial.delete({ where: { id: materialId } });
      if (orgActor) {
        await auditOrgMaterialChange(tx, orgActor, {
          action: AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_REMOVED,
          materialId,
          fileName,
        });
      }
    });
    const storageDeleted = await deletePlanMaterial(access.storagePath).catch(
      () => false,
    );
    if (!storageDeleted) {
      reportSentryError(new Error("Plan material storage delete failed"), {
        subsystem: "storage",
        op: "plan-material-delete",
        extra: { materialId },
      });
    }
    return NextResponse.json({ success: true });
  }, "plans");
}

type ManagedMaterial = Extract<
  Awaited<ReturnType<typeof requireMaterialManager>>,
  { status: "allowed" }
>;

/**
 * The columns that move a material into `scope`, checked under the plan row
 * lock: the scope belongs to the plan and has room. Empty when nothing moves.
 */
async function scopeMove(
  tx: Tx,
  material: ManagedMaterial,
  materialId: string,
  scope: MaterialScope | null,
): Promise<Prisma.PlanMaterialUncheckedUpdateManyInput> {
  const { planModel, planIdField } = PLAN_MODEL[material.planType];
  refuseScopeOnSessionlessPlan(planModel, scope);
  await lockPlanRowForUpdate(tx, planModel, material.planId);
  const current = await tx.planMaterial.findFirst({
    where: { id: materialId, [planIdField]: material.planId },
    select: { sessionOrdinal: true, classId: true, webinarId: true },
  });
  if (!current) throw new FileRouteError("NOT_FOUND");
  const target = scopeColumns(scope);
  if (
    current.sessionOrdinal === target.sessionOrdinal &&
    current.classId === target.classId &&
    current.webinarId === target.webinarId
  ) {
    return {};
  }
  await assertScopeOnPlan(tx, planModel, material.planId, scope);
  const inScope = scopeWhere(planIdField, material.planId, scope);
  const others = await tx.planMaterial.count({
    where: { ...inScope, id: { not: materialId } },
  });
  if (others >= scopeLimit(scope)) throw limitReached(scope);
  const maxOrder = await tx.planMaterial.aggregate({
    where: inScope,
    _max: { order: true },
  });
  return { ...target, order: (maxOrder._max.order ?? -1) + 1 };
}

/** PATCH: rename a material, edit its description or move it to another scope. */
export function handleUpdateMaterial(
  request: Request,
  materialId: string,
): Promise<Response> {
  return answerFileRoute(async () => {
    const userId = await requireSessionUser();
    const access = await requireMaterialManager(userId, materialId);
    const body = await parseJsonBody(request, MaterialUpdateSchema);
    const { planIdField } = PLAN_MODEL[access.planType];
    const updated = await prisma
      .$transaction(async (tx) => {
        const moved =
          body.scope === undefined
            ? {}
            : await scopeMove(tx, access, materialId, body.scope);
        const data: Prisma.PlanMaterialUncheckedUpdateManyInput = {
          ...(body.originalName !== undefined && {
            originalName: body.originalName,
          }),
          ...(body.description !== undefined && {
            description: body.description || null,
          }),
          ...moved,
        };
        // A move to the scope the file already has changes nothing.
        if (Object.keys(data).length > 0) {
          const result = await tx.planMaterial.updateMany({
            where: { id: materialId, [planIdField]: access.planId },
            data,
          });
          if (result.count !== 1) throw new FileRouteError("NOT_FOUND");
        }
        const row = await tx.planMaterial.findUniqueOrThrow({
          where: { id: materialId },
          select: MATERIAL_PUBLIC_SELECT,
        });
        if (access.orgActor) {
          await auditOrgMaterialChange(tx, access.orgActor, {
            action: AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_UPDATED,
            materialId,
            fileName: row.originalName,
          });
        }
        return row;
      })
      .catch((error: unknown) => {
        throw scopeKeyRefusal(error);
      });
    return NextResponse.json({ data: updated });
  }, "plans");
}

/**
 * PUT: replaces a material's file and keeps its name, description and order.
 * The swap is conditional on the old key, so of two overlapping replaces one
 * wins; the loser deletes its own fresh copy and answers 409, and only the
 * winner deletes the previous key.
 */
export function handleReplaceMaterial(
  request: Request,
  materialId: string,
): Promise<Response> {
  return answerFileRoute(async () => {
    const userId = await requireSessionUser();
    const access = await requireMaterialManager(userId, materialId);
    const body = await parseJsonBody(request, MaterialReplaceSchema);
    refuseScopeOnSessionlessPlan(
      PLAN_MODEL[access.planType].planModel,
      body.scope,
    );
    requireGrantKey(access.planType, access.planId, body.storagePath);
    await refuseErasedCommitter(userId, body.storagePath);
    const publicRow = () =>
      prisma.planMaterial.findUniqueOrThrow({
        where: { id: materialId },
        select: MATERIAL_PUBLIC_SELECT,
      });
    // A retry of a replace whose response was lost names the grant the row
    // now holds. It is already the live object, so this is a no-op, not a swap.
    if (isKeyOfGrant(access.storagePath, body.storagePath)) {
      return NextResponse.json({ data: await publicRow() });
    }
    const stored = await publishMaterialObject(
      access.planType,
      access.planId,
      body,
    );
    // A refusal thrown inside the transaction deletes the copy and the staged object;
    // a lost swap deletes only the copy and keeps the staged object for a retry.
    const swapped = await settlePublishedWrite(
      stored.copy,
      [FileRouteError],
      () =>
        prisma.$transaction(async (tx) => {
          await lockUnerasedCommitterTx(tx, userId);
          const moved =
            body.scope === undefined
              ? {}
              : await scopeMove(tx, access, materialId, body.scope);
          // A verified new object also clears a missing-file flag.
          const result = await tx.planMaterial.updateMany({
            where: { id: materialId, storagePath: access.storagePath },
            data: {
              storagePath: stored.copy.key,
              fileName: stored.fileName,
              fileSize: stored.fileSize,
              mimeType: stored.mimeType,
              isStorageMissing: false,
              ...moved,
            },
          });
          if (result.count === 1 && access.orgActor) {
            await auditOrgMaterialChange(tx, access.orgActor, {
              action: AUDIT_ACTIONS.CATALOG.PLAN_MATERIAL_UPDATED,
              materialId,
              fileName: access.fileName,
            });
          }
          return result.count === 1;
        }),
      (won) => (won ? "written" : "lost"),
    );
    if (!swapped) {
      const now = await prisma.planMaterial.findUnique({
        where: { id: materialId },
        select: { storagePath: true },
      });
      if (now && isKeyOfGrant(now.storagePath, body.storagePath)) {
        return NextResponse.json({ data: await publicRow() });
      }
      return fileApiError("SUPERSEDED");
    }
    const oldDeleted = await deletePlanMaterial(access.storagePath).catch(
      () => false,
    );
    if (!oldDeleted) {
      reportSentryError(
        new Error("Replaced plan material object not deleted"),
        {
          subsystem: "storage",
          op: "plan-material-replace",
          extra: { materialId },
        },
      );
    }
    return NextResponse.json({ data: await publicRow() });
  }, "plans");
}
