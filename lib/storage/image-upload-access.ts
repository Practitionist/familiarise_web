import "server-only";

import type { Ratelimit } from "@upstash/ratelimit";
import { NextResponse } from "next/server";
import type { z } from "zod";

import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { applyRateLimit } from "@/lib/rate-limit";
import { managesOrgProducts } from "@/lib/digital-products/creator";
import type { ImageOwner } from "./image-upload";
import {
  IMAGE_UPLOAD_ERROR_STATUS,
  imageUploadErrorMessage,
  type ImageSubject,
  type ImageUploadErrorCode,
  type ImageUploadTarget,
  type PlanImageType,
} from "./image-upload-policy";

/** The one refusal body the image routes answer with: `{ code, error }`. */
export function imageUploadError(
  code: ImageUploadErrorCode,
  target?: ImageUploadTarget,
): NextResponse {
  return NextResponse.json(
    { code, error: imageUploadErrorMessage(code, target) },
    {
      status: IMAGE_UPLOAD_ERROR_STATUS[code],
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}

/**
 * True when `userId` owns the plan or product, or manages an organisation's
 * product; exhaustive so a new plan type needs a check.
 */
export async function canManagePlanImage(
  planType: PlanImageType,
  planId: string,
  userId: string,
): Promise<boolean> {
  const ownerSelect = {
    where: { id: planId },
    select: { expertProfile: { select: { userId: true } } },
  } as const;
  switch (planType) {
    case "class-plans":
      return (
        (await prisma.classPlan.findUnique(ownerSelect))?.expertProfile
          ?.userId === userId
      );
    case "webinar-plans":
      return (
        (await prisma.webinarPlan.findUnique(ownerSelect))?.expertProfile
          ?.userId === userId
      );
    case "consultation-plans":
      return (
        (await prisma.consultationPlan.findUnique(ownerSelect))?.expertProfile
          ?.userId === userId
      );
    case "subscription-plans":
      return (
        (await prisma.mentorshipPlan.findUnique(ownerSelect))?.expertProfile
          ?.userId === userId
      );
    case "digital-products": {
      const product = await prisma.digitalProduct.findUnique({
        where: { id: planId },
        select: {
          organizationId: true,
          expertProfile: { select: { userId: true } },
        },
      });
      if (product?.expertProfile) {
        return product.expertProfile.userId === userId;
      }
      // An organisation's product: a catalog manager, as every other product write.
      return product?.organizationId
        ? managesOrgProducts(product.organizationId, "write")
        : false;
    }
  }
}

/**
 * Branding writes: `settings.manage` on the organisation. An org awaiting
 * verification may still brand itself (requireActive: true is omitted), a
 * suspended one may not.
 */
export async function requireOrgImageAccess(
  orgId: string,
  options: { permission: "settings.manage" },
): Promise<
  { ok: true; memberId: string } | { ok: false; response: NextResponse }
> {
  const access = await requireOrgAccess(orgId, {
    permission: options.permission,
  });
  if (access.error) return { ok: false, response: access.error };
  if (access.org.status === "SUSPENDED") {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Organization branding cannot be modified while suspended.",
          code: "ORG_NOT_ACTIVE",
          status: access.org.status,
        },
        { status: 409 },
      ),
    };
  }
  return { ok: true, memberId: access.member.id };
}

type Authorized =
  { ok: true; owner: ImageOwner } | { ok: false; response: NextResponse };

/**
 * One authoriser per target: the signed-in user for their own avatar, display
 * image and consultant cover, the plan's owner for its cover, `settings.manage`
 * for branding.
 */
export async function authorizeImageSubject(
  subject: ImageSubject,
  userId: string,
): Promise<Authorized> {
  switch (subject.target) {
    case "AVATAR":
    case "DISPLAY_IMAGE":
      return { ok: true, owner: { target: subject.target, userId } };
    case "CONSULTANT_COVER": {
      const { expertProfileId: consultantProfileId } = subject;
      const owned = await prisma.expertProfile.findFirst({
        where: { id: consultantProfileId, userId, deletedAt: null },
        select: { id: true },
      });
      if (!owned) {
        return {
          ok: false,
          response: imageUploadError("FORBIDDEN", subject.target),
        };
      }
      return {
        ok: true,
        owner: {
          target: subject.target,
          expertProfileId: consultantProfileId,
          userId,
        },
      };
    }
    case "PLAN_COVER": {
      const { planType, planId } = subject;
      if (!(await canManagePlanImage(planType, planId, userId))) {
        return {
          ok: false,
          response: imageUploadError("FORBIDDEN", subject.target),
        };
      }
      return {
        ok: true,
        owner: { target: subject.target, planType, planId, userId },
      };
    }
    case "ORG_LOGO":
    case "ORG_BANNER": {
      const access = await requireOrgImageAccess(subject.orgId, {
        permission: "settings.manage",
      });
      if (!access.ok) return access;
      return {
        ok: true,
        owner: {
          target: subject.target,
          orgId: subject.orgId,
          memberId: access.memberId,
        },
      };
    }
  }
}

/**
 * The shared front of both image routes: a session, the caller's rate limit,
 * a body that parses under `schema`, and the target's authoriser.
 */
export async function readImageRequest<
  S extends z.ZodType<ImageSubject, z.ZodTypeDef, unknown>,
>(
  request: Request,
  schema: S,
  limiter: Ratelimit,
): Promise<
  | { ok: true; body: z.infer<S>; owner: ImageOwner }
  | { ok: false; response: NextResponse }
> {
  const session = await getSession();
  if (!session?.user?.id) {
    return { ok: false, response: imageUploadError("UNAUTHORIZED") };
  }
  const userId = session.user.id;
  const limited = await applyRateLimit(limiter, `image:${userId}`);
  if (limited) return { ok: false, response: limited };

  const raw: unknown = await request.json().catch(() => undefined);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, response: imageUploadError("INVALID_INPUT") };
  }
  const authorized = await authorizeImageSubject(parsed.data, userId);
  if (!authorized.ok) return authorized;
  return { ok: true, body: parsed.data, owner: authorized.owner };
}
