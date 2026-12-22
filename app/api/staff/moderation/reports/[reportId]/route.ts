/**
 * Staff Moderation Report Detail API
 */

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import {
  ModerationReportStatus,
  PlatformRole,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";

import { malformedIdResponse } from "@/lib/api/parse";
import { isPrivileged, requireBackofficeSurface } from "@/lib/auth-helpers";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import type { ModerationReportDetailInput } from "@/lib/backoffice/moderation-schemas";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  readExclusionDropsBelowGate,
  readReporterRelation,
  readReviewReportContext,
} from "@/lib/moderation/review-context";
import * as Sentry from "@sentry/nextjs";

import { isId } from "@/schemas/common/id";
import { PatchReportSchema } from "@/schemas/moderation";

const patchReportShape = {
  status: PatchReportSchema.shape.status.optional(),
  assignedToId: z.string().nullable().optional(),
  expectedStatus: z.nativeEnum(ModerationReportStatus),
  expectedAssignedToId: z.string().nullable(),
};
interface RouteParams {
  params: Promise<{ reportId: string }>;
}

/**
 * GET /api/staff/moderation/reports/[reportId]
 * Get report details
 */
export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireBackofficeSurface("moderation.manage");
    if (auth.error) return auth.error;

    const { reportId } = await params;
    const malformed = malformedIdResponse(reportId);
    if (malformed) return malformed;

    const report = await prisma.moderationReport.findUnique({
      relationLoadStrategy: "join",
      where: { id: reportId },
      include: {
        reportedBy: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            role: true,
          },
        },
        targetUser: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            role: true,
            banned: true,
            banExpires: true,
          },
        },
        // The review with its removal state and the actions already taken on
        // it; the reviewer by public identity only, anonymous or not.
        review: {
          select: {
            id: true,
            rating: true,
            reviewDescription: true,
            appointmentId: true,
            createdAt: true,
            deletedAt: true,
            removedBy: true,
            isAnonymous: true,
            replyBody: true,
            replyDeletedAt: true,
            replyRemovedBy: true,
            editedAt: true,
            expertProfileId: true,
            expertProfile: {
              select: { user: { select: { name: true } } },
            },
            learnerProfile: {
              select: { id: true, user: { select: { name: true } } },
            },
            moderationActions: {
              select: {
                actionType: true,
                notes: true,
                createdAt: true,
                takenBy: { select: { id: true, name: true } },
              },
              orderBy: { createdAt: "desc" },
              take: 5,
            },
          },
        },
        actions: {
          include: {
            takenBy: {
              select: { id: true, name: true, email: true },
            },
          },
          orderBy: { createdAt: "asc" },
        },
        supportCase: { select: { id: true, referenceNumber: true } },
      },
    });

    if (!report) {
      return NextResponse.json({ error: "Report not found" }, { status: 404 });
    }

    const [bookingContext, exclusionDropsBelowGate, reporterRelation] =
      await Promise.all([
        report.review?.appointmentId
          ? readReviewReportContext(report.review.appointmentId)
          : null,
        report.review ? readExclusionDropsBelowGate(report.review.id) : false,
        report.review && report.reportedById
          ? readReporterRelation(
              prisma,
              report.reportedById,
              report.review.expertProfileId,
            )
          : null,
      ]);

    const role = z.nativeEnum(PlatformRole).safeParse(auth.session.user.role);
    const body: ModerationReportDetailInput = {
      report: {
        ...report,
        bookingContext,
        exclusionDropsBelowGate,
        reporterRelation,
      },
      // Removing a review, suspending and banning are refused without this grant.
      capabilities: {
        canModerateUsers:
          role.success && hasBackofficePermission(role.data, "users.moderate"),
      },
    };
    return NextResponse.json(body);
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "staff" } },
    );
    console.error("Error fetching moderation report:", error);
    return NextResponse.json(
      { error: "Failed to fetch report" },
      { status: 500 },
    );
  }
}

function buildReportPatchData(
  validatedData: z.infer<z.ZodObject<typeof patchReportShape>>,
): Prisma.ModerationReportUncheckedUpdateManyInput {
  const updateData: Prisma.ModerationReportUncheckedUpdateManyInput = {};
  if (validatedData.status !== undefined) {
    updateData.status = validatedData.status;
    updateData.resolvedAt = null;
    updateData.resolvedBy = null;
  }
  if (validatedData.assignedToId !== undefined) {
    updateData.assignedToId = validatedData.assignedToId || null;
  }
  return updateData;
}

/**
 * PATCH /api/staff/moderation/reports/[reportId]
 * Move an open report's status or assignee: an audited door, compare-and-set
 * on the status and assignee the operator saw. Resolving goes through `action`.
 */
export const PATCH = withOpsAction(
  "moderation.manage",
  "moderation.report.update",
  patchReportShape,
  {
    mode: "tx",
    run: async (tx, { body, params }) => {
      const reportId = params.reportId ?? "";
      if (!isId(reportId)) {
        throw new OpsRefusal("NOT_FOUND", "Report not found", 404);
      }
      if (body.assignedToId) {
        const assignee = await tx.user.findUnique({
          where: { id: body.assignedToId },
          select: { role: true },
        });
        if (!isPrivileged(assignee?.role)) {
          throw new OpsRefusal(
            "INVALID_ASSIGNEE",
            "Assignee must be a staff or admin user",
            400,
          );
        }
      }
      const existing = await tx.moderationReport.findUnique({
        where: { id: reportId },
        select: { status: true, assignedToId: true },
      });
      if (!existing) {
        throw new OpsRefusal("NOT_FOUND", "Report not found", 404);
      }
      if (
        existing.status === "DISMISSED" ||
        existing.status === "ACTION_TAKEN"
      ) {
        throw new OpsRefusal(
          "REPORT_RESOLVED",
          "This report is already resolved",
        );
      }
      const updated = await tx.moderationReport.updateMany({
        where: {
          id: reportId,
          assignedToId: body.expectedAssignedToId,
          AND: [
            { status: body.expectedStatus },
            { status: { notIn: ["DISMISSED", "ACTION_TAKEN"] } },
          ],
        },
        data: buildReportPatchData(body),
      });
      if (updated.count === 0) {
        throw new OpsRefusal(
          "REPORT_CHANGED",
          "Report was modified concurrently",
        );
      }
      const report = await tx.moderationReport.findUnique({
        where: { id: reportId },
        include: {
          reportedBy: { select: { id: true, name: true, email: true } },
          targetUser: {
            select: { id: true, name: true, email: true, role: true },
          },
        },
      });
      return {
        target: { kind: "ModerationReport", id: reportId },
        // The compare-and-set matched exactly these, so they are the row's state before the write.
        before: {
          status: body.expectedStatus,
          assignedToId: body.expectedAssignedToId,
        },
        after: {
          status: report?.status ?? existing.status,
          assignedToId: report?.assignedToId ?? null,
        },
        response: { report },
      };
    },
  },
);
