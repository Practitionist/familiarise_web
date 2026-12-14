import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireApiAuth, requireBackofficeSurface } from "@/lib/auth-helpers";
import { parseRouteParams, supportError } from "@/lib/api/support-http";
import { patchCaseAndNotify } from "@/lib/support/case-patch";
import {
  PatchSupportCaseSchema,
  readSupportCaseForViewer,
} from "@/lib/support/case-service";
import { sessionRole } from "@/lib/auth/session-role";
import { isFreshSession } from "@/lib/auth/step-up";
import { idSchema } from "@/schemas/common/id";

const CaseIdParamsSchema = z.object({ caseId: idSchema });

const PatchCaseBodySchema = PatchSupportCaseSchema.omit({
  caseId: true,
  actorId: true,
});

interface RouteParams {
  params: Promise<{ caseId: string }>;
}

export async function GET(_req: NextRequest, { params }: RouteParams) {
  const id = await parseRouteParams(CaseIdParamsSchema, params, {
    route: "support.case.detail",
  });
  if (!id.ok) return id.response;
  const { caseId } = id.data;

  try {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const { user } = auth.session;

    const view = await readSupportCaseForViewer(caseId, {
      userId: user.id,
      isStaff: hasBackofficePermission(
        sessionRole(user.role),
        "tickets.manage",
      ),
      role: sessionRole(user.role),
      canReadPayments: hasBackofficePermission(
        sessionRole(user.role),
        "payments.read",
      ),
      canReadContact: hasBackofficePermission(
        sessionRole(user.role),
        "users.read",
      ),
    });

    if (!view) {
      return NextResponse.json(
        { error: "Support case not found" },
        { status: 404 },
      );
    }

    return NextResponse.json({ data: view });
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: "support.case.detail", action: "get", caseId },
    });
  }
}

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  const id = await parseRouteParams(CaseIdParamsSchema, params, {
    route: "support.case.detail",
  });
  if (!id.ok) return id.response;
  const { caseId } = id.data;

  try {
    const auth = await requireBackofficeSurface("tickets.manage");
    if (auth.error) return auth.error;
    const actorId = auth.session.user.id;

    const parsed = PatchCaseBodySchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success) {
      return supportError({
        status: 400,
        code: "VALIDATION_FAILED",
        detail: parsed.error.flatten(),
        context: { route: "support.case.detail", action: "patch", caseId },
      });
    }

    if (
      parsed.data.legalHold !== undefined &&
      sessionRole(auth.session.user.role) !== "ADMIN"
    )
      return NextResponse.json(
        {
          error: "Only an admin can place or lift a legal hold.",
          code: "FORBIDDEN",
        },
        { status: 403 },
      );

    const result = await patchCaseAndNotify(
      { ...parsed.data, caseId, actorId },
      {
        actorRole: String(auth.session.user.role ?? "UNKNOWN"),
        freshSession: isFreshSession(auth.session.session),
      },
    );

    if (!result.ok) {
      const { ok: _ok, status, ...body } = result;
      return NextResponse.json(body, { status });
    }

    return NextResponse.json({ data: result.supportCase });
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: "support.case.detail", action: "patch", caseId },
    });
  }
}
