import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { ORG_SECTIONS } from "@/lib/backoffice/org-detail-schemas";
import { readOrgSection } from "@/lib/backoffice/org-sections";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import { searchId } from "@/schemas/common/id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const sectionSchema = z.enum(ORG_SECTIONS);

const notFound = () =>
  NextResponse.json({ error: "Not found", code: "NOT_FOUND" }, { status: 404 });

/** GET /api/admin/organizations/[orgId]/sections/[section] — one tab of the organisation page, read when it is opened. */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string; section: string }> },
) {
  const auth = await requireBackofficeSurface("organizations.manage");
  if (auth.error) return auth.error;

  const raw = await params;
  const section = sectionSchema.safeParse(raw.section);
  const orgId = searchId(raw.orgId);
  if (!section.success || !orgId) return notFound();

  try {
    const body = await readOrgSection(orgId, section.data);
    // A row proves the organisation exists; an empty tab is checked, so an unknown id is not found.
    if (body.rows.length === 0) {
      const organization = await prisma.organization.findUnique({
        where: { id: orgId },
        select: { id: true },
      });
      if (!organization) return notFound();
    }
    return NextResponse.json(withAmountCurrency(body), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "admin",
      op: "organization.section",
      extra: { orgId, section: section.data },
    });
    return NextResponse.json(
      { error: "This section could not load." },
      { status: 500 },
    );
  }
}
